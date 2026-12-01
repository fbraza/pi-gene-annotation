/**
 * UniProt REST client. Positive accession searches can return inactive
 * (deleted/merged/demerged) entries; those are branched on before any organism
 * or gene field is required — inactive entries are recorded but never used for
 * symbol assignment. Active entries are asserted against the species' taxon
 * ID. Results are mapped by accession, never by response position; accessions
 * the query does not resolve remain unmatched rather than "nonexistent".
 *
 * Base URL overridable via GENE_ANNOTATION_UNIPROT_URL for tests.
 */

import type { FetchService } from './http.ts'
import type { SpeciesConfig } from './species.ts'

export const UNIPROT_REST = process.env.GENE_ANNOTATION_UNIPROT_URL ?? 'https://rest.uniprot.org'

const MAX_ACC_PER_QUERY = 50
const PAGE_SIZE = 500
const MAX_PAGES = 5

export interface UniprotEntry {
	accession: string
	/** Primary gene name first; synonyms after */
	geneNames: string[]
	proteinNames: string[]
	taxonId: number | null
	scientificName: string
	/** entryType, e.g. 'UniProtKB reviewed (Swiss-Prot)', 'UniProtKB unreviewed (TrEMBL)' */
	entryType: string
	active: boolean
	reviewed: boolean
}

export interface UniprotEvidence {
	/** primaryAccession -> entry */
	entries: Map<string, UniprotEntry>
	/** accessions whose batch request failed after retries */
	failedAccessions: Set<string>
	/** accessions the search did not resolve (kept as unmatched, not declared nonexistent) */
	unmatched: Set<string>
	/** active entries excluded from naming because their taxon did not match */
	wrongTaxon: Map<string, string>
}

export async function searchByAccessions(svc: FetchService, accessions: string[], species: SpeciesConfig): Promise<UniprotEvidence> {
	const entries = new Map<string, UniprotEntry>()
	const failedAccessions = new Set<string>()
	const unmatched = new Set<string>()
	const wrongTaxon = new Map<string, string>()
	const unique = [...new Set(accessions)]

	for (let i = 0; i < unique.length; i += MAX_ACC_PER_QUERY) {
		const batch = unique.slice(i, i + MAX_ACC_PER_QUERY)
		const query = `accession:(${batch.join(' OR ')})`
		const baseUrl = `${UNIPROT_REST}/uniprotkb/search?query=${encodeURIComponent(query)}&format=json&size=${PAGE_SIZE}`
		const parsed: unknown[] = []
		let failed = false
		let url: string | null = baseUrl
		let pages = 0
		while (url && pages < MAX_PAGES) {
			const outcome = await svc.fetch({
				source: 'uniprot',
				method: 'GET',
				url,
				headers: { Accept: 'application/json' },
				expect: 'json',
				maxAgeHours: 24,
			})
			if (outcome.state === 'failed') {
				failed = true
				break
			}
			const body = JSON.parse(outcome.body) as { results?: unknown[] }
			if (Array.isArray(body.results)) parsed.push(...body.results)
			url = outcome.linkNext
			pages++
		}
		if (failed) {
			batch.forEach((acc) => failedAccessions.add(acc))
			continue
		}
		for (const rawEntry of parsed) {
			const entry = parseEntry(rawEntry)
			if (!entry) continue
			if (entries.has(entry.accession)) continue
			if (entry.active) {
				if (entry.taxonId !== null && entry.taxonId !== species.ncbiTaxonId) {
					wrongTaxon.set(entry.accession, `taxon ${entry.taxonId} (${entry.scientificName}) does not match ${species.ncbiTaxonId}`)
					continue
				}
				entries.set(entry.accession, entry)
			} else {
				// Recorded (inactive) but excluded from naming.
				entries.set(entry.accession, entry)
			}
		}
		for (const acc of batch) {
			if (!entries.has(acc) && !wrongTaxon.has(acc)) unmatched.add(acc)
		}
	}
	return { entries, failedAccessions, unmatched, wrongTaxon }
}

interface RawUniprotEntry {
	primaryAccession?: string
	entryType?: string
	genes?: Array<{ geneName?: { value?: string }; synonyms?: Array<{ value?: string }> }>
	organism?: { scientificName?: string; taxonId?: number | string }
	proteinDescription?: {
		recommendedName?: { fullName?: { value?: string } }
		submissionNames?: Array<{ fullName?: { value?: string } }>
	}
}

function parseEntry(raw: unknown): UniprotEntry | null {
	if (!raw || typeof raw !== 'object') return null
	const e = raw as RawUniprotEntry
	const accession = typeof e.primaryAccession === 'string' ? e.primaryAccession : ''
	if (!accession) return null
	const entryType = typeof e.entryType === 'string' ? e.entryType : ''
	const active = entryType !== 'Inactive'
	const geneNames: string[] = []
	for (const g of Array.isArray(e.genes) ? e.genes : []) {
		const primary = g.geneName?.value
		if (primary) geneNames.push(primary)
		for (const syn of Array.isArray(g.synonyms) ? g.synonyms : []) {
			if (syn.value && syn.value !== primary) geneNames.push(syn.value)
		}
	}
	const proteinNames: string[] = []
	const recommended = e.proteinDescription?.recommendedName?.fullName?.value
	if (recommended) proteinNames.push(recommended)
	for (const sub of Array.isArray(e.proteinDescription?.submissionNames) ? e.proteinDescription.submissionNames : []) {
		const name = sub.fullName?.value
		if (name && !proteinNames.includes(name)) proteinNames.push(name)
	}
	const taxonIdRaw = e.organism?.taxonId
	const taxonId = taxonIdRaw !== undefined && taxonIdRaw !== '' ? Number(taxonIdRaw) : null
	return {
		accession,
		geneNames,
		proteinNames,
		taxonId: Number.isFinite(taxonId as number) ? (taxonId as number) : null,
		scientificName: e.organism?.scientificName ?? '',
		entryType,
		active,
		reviewed: entryType.includes('Swiss-Prot'),
	}
}

/** Primary gene names of active, species-verified entries (synonyms never used as symbols). */
export function primaryGeneNames(evidence: UniprotEvidence, accessions: string[]): string[] {
	const names: string[] = []
	for (const acc of accessions) {
		if (evidence.failedAccessions.has(acc)) continue
		const entry = evidence.entries.get(acc)
		if (!entry || !entry.active) continue
		const primary = entry.geneNames[0]
		if (primary && !names.includes(primary)) names.push(primary)
	}
	return names
}
