/**
 * NCBI Gene E-utilities client (esummary). Symbols come from the record's
 * `name` field (`nomenclaturesymbol` is frequently blank). Records are checked
 * for API-level errors even on HTTP 200, asserted against the species' taxon
 * ID, and merged identifiers (`currentid`) are followed with cycle protection.
 * Withdrawn records without a replacement are not naming evidence.
 *
 * Rate limit: NCBI allows ~3 requests/second per IP without an API key; the
 * shared limiter in index/annotate enforces this process-wide, retries included.
 *
 * Base URL overridable via GENE_ANNOTATION_NCBI_URL for tests.
 */

import type { FetchService } from './http.ts'
import type { SpeciesConfig } from './species.ts'

// The env override replaces the origin only; the eutils path is part of the contract.
const NCBI_ORIGIN = process.env.GENE_ANNOTATION_NCBI_URL ?? 'https://eutils.ncbi.nlm.nih.gov'
export const NCBI_EUTILS = `${NCBI_ORIGIN}/entrez/eutils`

const MAX_UIDS_PER_REQUEST = 100

export interface NcbiRecord {
	uid: string
	symbol: string
	description: string
	/** '' = live record; other values indicate withdrawn/deprecated status */
	status: string
	/** Non-empty when this record was merged into another UID */
	currentid: string
	taxonId: number | null
	organism: string
}

export interface NcbiEvidence {
	/** uid -> record (includes followed current-id records); only species-verified live records are naming evidence */
	records: Map<string, NcbiRecord>
	/** uid -> error reason for records that could not be verified (wrong taxon, malformed) */
	excluded: Map<string, string>
	/** original uid -> current uid for merged identifiers */
	mergedInto: Map<string, string>
	/** uids whose batch request failed after retries */
	failedUids: Set<string>
}

interface RawNcbiRecord {
	uid?: string
	name?: string
	description?: string
	status?: string | number
	currentid?: string | number
	taxid?: string | number
	organism?: string | { scientificname?: string; taxid?: string | number }
}

export async function esummaryGenes(svc: FetchService, uids: string[], species: SpeciesConfig): Promise<NcbiEvidence> {
	const all = new Map<string, NcbiRecord>()
	const excluded = new Map<string, string>()
	const mergedInto = new Map<string, string>()
	const failedUids = new Set<string>()

	// First pass over requested UIDs, then follow current-id targets (bounded depth 2).
	let frontier = [...new Set(uids)]
	const visited = new Set<string>()
	for (let depth = 0; depth < 2 && frontier.length > 0; depth++) {
		const toFetch = frontier.filter((uid) => !visited.has(uid))
		toFetch.forEach((uid) => visited.add(uid))
		frontier = []
		for (let i = 0; i < toFetch.length; i += MAX_UIDS_PER_REQUEST) {
			const batch = toFetch.slice(i, i + MAX_UIDS_PER_REQUEST)
			const ok = await fetchBatch(svc, batch, species, all, excluded)
			if (!ok) {
				batch.forEach((uid) => failedUids.add(uid))
			}
		}
		// Collect merge targets not yet seen (visited set makes cycles safe).
		for (const uid of toFetch) {
			const record = all.get(uid)
			if (record?.currentid && record.currentid !== uid && !visited.has(record.currentid) && !failedUids.has(uid)) {
				mergedInto.set(uid, record.currentid)
				frontier.push(record.currentid)
			}
		}
	}
	return { records: all, excluded, mergedInto, failedUids }
}

async function fetchBatch(
	svc: FetchService,
	uids: string[],
	species: SpeciesConfig,
	all: Map<string, NcbiRecord>,
	excluded: Map<string, string>,
): Promise<boolean> {
	const url = `${NCBI_EUTILS}/esummary.fcgi?db=gene&retmode=json&id=${uids.join(',')}`
	const outcome = await svc.fetch({ source: 'ncbi', method: 'GET', url, headers: { Accept: 'application/json' }, expect: 'json', maxAgeHours: 24 })
	if (outcome.state === 'failed') return false

	const parsed = JSON.parse(outcome.body) as { error?: string; result?: { uids?: string[] } & Record<string, unknown> }
	if (parsed.error || !parsed.result || !Array.isArray(parsed.result.uids)) {
		return false
	}
	for (const uid of parsed.result.uids) {
		const raw = parsed.result[uid] as RawNcbiRecord | undefined
		if (!raw || typeof raw !== 'object') {
			excluded.set(uid, 'malformed esummary record')
			continue
		}
		const taxonId = parseTaxonId(raw)
		const organism = parseOrganism(raw)
		if (taxonId !== null && taxonId !== species.ncbiTaxonId) {
			excluded.set(uid, `taxon ${taxonId} (${organism}) does not match ${species.ncbiTaxonId}`)
			continue
		}
		if (taxonId === null && organism && !organism.toLowerCase().includes(species.key.split('_')[0])) {
			excluded.set(uid, `organism '${organism}' does not look like ${species.label}`)
			continue
		}
		all.set(uid, {
			uid,
			symbol: typeof raw.name === 'string' ? raw.name : '',
			description: typeof raw.description === 'string' ? raw.description : '',
			status: raw.status === undefined ? '' : String(raw.status),
			currentid: raw.currentid === undefined ? '' : String(raw.currentid),
			taxonId,
			organism,
		})
	}
	return true
}

function parseTaxonId(raw: RawNcbiRecord): number | null {
	if (raw.taxid !== undefined && raw.taxid !== '') {
		const n = Number(raw.taxid)
		return Number.isFinite(n) ? n : null
	}
	if (typeof raw.organism === 'object' && raw.organism?.taxid !== undefined && raw.organism.taxid !== '') {
		const n = Number(raw.organism.taxid)
		return Number.isFinite(n) ? n : null
	}
	return null
}

function parseOrganism(raw: RawNcbiRecord): string {
	if (typeof raw.organism === 'string') return raw.organism
	if (typeof raw.organism === 'object' && raw.organism?.scientificname) return raw.organism.scientificname
	return ''
}

/** Live, species-verified records usable as naming evidence (merge targets resolved). */
export function namingRecords(evidence: NcbiEvidence, uids: string[]): NcbiRecord[] {
	const out: NcbiRecord[] = []
	for (const uid of uids) {
		if (evidence.failedUids.has(uid)) continue
		const mergedTarget = evidence.mergedInto.get(uid)
		if (mergedTarget !== undefined) {
			// Merged identifier: only the current record is naming evidence.
			const record = evidence.records.get(mergedTarget)
			if (!record || evidence.excluded.has(mergedTarget) || evidence.failedUids.has(mergedTarget)) continue
			if (record.status !== '' || !record.symbol) continue
			out.push(record)
			continue
		}
		const record = evidence.records.get(uid)
		if (!record || evidence.excluded.has(uid)) continue
		// currentid set here means merged away but the target was unreachable — not naming evidence.
		if (record.status !== '' || record.currentid !== '' || !record.symbol) continue
		out.push(record)
	}
	return out
}
