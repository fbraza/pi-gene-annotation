/**
 * Ensembl REST client: release discovery, batch gene-model lookup (documented
 * maximum 1,000 IDs per POST), and per-gene cross-references. Every gene model
 * is asserted to be the requested species and object_type "Gene" before use.
 *
 * Base URL overridable via GENE_ANNOTATION_ENSEMBL_URL for tests.
 */

import type { FetchOutcome, FetchService } from './http.ts'
import type { SourceResult } from './types.ts'
import type { SpeciesConfig } from './species.ts'

export const ENSEMBL_REST = process.env.GENE_ANNOTATION_ENSEMBL_URL ?? 'https://rest.ensembl.org'

const MAX_LOOKUP_BATCH = 1000

export interface GeneModel {
	id: string
	version: number | null
	species: string
	assemblyName: string | null
	biotype: string
	objectType: string
	seqRegionName: string | null
	start: number | null
	end: number | null
	strand: number | null
	description: string | null
	/** Ensembl REST lookup uses display_name; frequently absent even for named genes */
	displayName: string | null
	/** When this gene model response was retrieved (original time even when replayed from cache) */
	retrievedUtc: string
}

/** Species/assembly violations are fatal: they mean the ID is not what the run claims. */
export class SpeciesViolationError extends Error {}

export async function fetchRelease(svc: FetchService, opts: { bypassCacheRead?: boolean } = {}): Promise<string> {
	const outcome = await svc.fetch({
		source: 'ensembl',
		method: 'GET',
		url: `${ENSEMBL_REST}/info/data?content-type=application/json`,
		headers: { Accept: 'application/json' },
		expect: 'json',
		// Release discovery must be re-observed every run: a cached release
		// would pin 'current' to a stale release indefinitely after rollover.
		bypassCacheRead: opts.bypassCacheRead ?? false,
	})
	if (outcome.state === 'failed') throw new Error(`Ensembl /info/data failed: ${outcome.reason}`)
	const data = JSON.parse(outcome.body) as { release?: number; releases?: number[] }
	// Ensembl intermittently returns only {"releases":[116]} without the "release" field;
	// the last element of releases is the current release.
	const release = data.release ?? (Array.isArray(data.releases) && data.releases.length > 0 ? data.releases[data.releases.length - 1] : undefined)
	if (release === undefined) throw new Error(`Ensembl /info/data returned no release: ${outcome.body.slice(0, 200)}`)
	return String(release)
}

export type LookupOutcome = SourceResult<Map<string, GeneModel | null>>

/**
 * Batch lookup. The returned map has an entry for every requested ID:
 * a GeneModel, or null when the ID is unknown in this release.
 * A failed batch yields { state: 'failed' } — absence is never inferred.
 */
export async function lookupGenes(svc: FetchService, ids: string[], species: SpeciesConfig, release: string): Promise<LookupOutcome> {
	const merged = new Map<string, GeneModel | null>()
	for (let i = 0; i < ids.length; i += MAX_LOOKUP_BATCH) {
		const batch = ids.slice(i, i + MAX_LOOKUP_BATCH)
		const outcome: FetchOutcome = await svc.fetch({
			source: 'ensembl',
			method: 'POST',
			url: `${ENSEMBL_REST}/lookup/id?content-type=application/json`,
			headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
			body: JSON.stringify({ ids: batch, species: species.ensemblName }),
			expect: 'json',
			release,
		})
		if (outcome.state === 'failed') return { state: 'failed', reason: outcome.reason }
		const parsed = JSON.parse(outcome.body) as Record<string, unknown>
		for (const id of batch) {
			const raw = parsed[id]
			if (!raw || typeof raw !== 'object') {
				merged.set(id, null)
				continue
			}
			const g = raw as Record<string, unknown>
			if (g.object_type !== 'Gene') {
				throw new SpeciesViolationError(`Ensembl lookup for ${id} returned object_type ${String(g.object_type)}, expected Gene`)
			}
			if (g.species !== species.ensemblName) {
				throw new SpeciesViolationError(
					`Ensembl lookup for ${id} returned species ${String(g.species)}, expected ${species.ensemblName}`,
				)
			}
			merged.set(id, {
				id: String(g.id ?? id),
				version: typeof g.version === 'number' ? g.version : null,
				species: String(g.species),
				assemblyName: typeof g.assembly_name === 'string' ? g.assembly_name : null,
				biotype: String(g.biotype ?? ''),
				objectType: String(g.object_type),
				seqRegionName: typeof g.seq_region_name === 'string' ? g.seq_region_name : null,
				start: typeof g.start === 'number' ? g.start : null,
				end: typeof g.end === 'number' ? g.end : null,
				strand: typeof g.strand === 'number' ? g.strand : null,
				description: typeof g.description === 'string' ? g.description : null,
				displayName: typeof g.display_name === 'string' && g.display_name.length > 0 ? g.display_name : null,
				retrievedUtc: outcome.retrievedUtc,
			})
		}
	}
	return { state: 'ok', value: merged }
}

export interface Xrefs {
	entrez: string[]
	uniprot: string[]
}

const ENTREZ_DBNAMES = new Set(['EntrezGene', 'EntrezGene_master'])
const UNIPROT_DBNAME = /^Uniprot\/(SWISSPROT|SPTREMBL|TrEMBL)$/i
const UNIPROT_GENE_NAME_DBNAME = 'Uniprot_gn'

/**
 * Cross-references for one gene (all_levels=1 includes transcript/translation
 * references; aggregated and deduplicated, never assumed one-per-gene).
 * The identifier is `primary_id` (the `id` field is null in real responses).
 * Only an allowlist of databases contributes identifiers — including
 * Uniprot_gn (UniProtKB Gene Name, whose primary_id is the accession) and
 * excluding UniParc checksums; xref display labels are never treated as gene
 * symbols.
 */
export async function fetchXrefs(
	svc: FetchService,
	id: string,
	species: SpeciesConfig,
	release: string,
): Promise<SourceResult<Xrefs> & { retrievedUtc?: string }> {
	const outcome = await svc.fetch({
		source: 'ensembl',
		method: 'GET',
		url: `${ENSEMBL_REST}/xrefs/id/${id}?all_levels=1;content-type=application/json`,
		headers: { Accept: 'application/json' },
		expect: 'json',
		release,
	})
	if (outcome.state === 'failed') return { state: 'failed', reason: outcome.reason }
	const parsed = JSON.parse(outcome.body) as Array<{ id?: unknown; primary_id?: unknown; display_id?: unknown; dbname?: unknown }>
	const entrez: string[] = []
	const uniprot: string[] = []
	for (const x of Array.isArray(parsed) ? parsed : []) {
		const dbname = typeof x.dbname === 'string' ? x.dbname : ''
		let xid = ''
		for (const v of [x.primary_id, x.id, x.display_id]) {
			if (typeof v === 'string' && v.length > 0) {
				xid = v
				break
			}
		}
		if (!xid) continue
		if (ENTREZ_DBNAMES.has(dbname)) {
			if (!entrez.includes(xid)) entrez.push(xid)
		} else if (UNIPROT_DBNAME.test(dbname) || dbname === UNIPROT_GENE_NAME_DBNAME) {
			if (!uniprot.includes(xid)) uniprot.push(xid)
		}
	}
	return { state: 'ok', value: { entrez, uniprot }, retrievedUtc: outcome.retrievedUtc }
}
