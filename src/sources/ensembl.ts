/**
 * Ensembl REST client: release discovery, batch gene-model lookup (documented maximum 1,000 IDs per
 * POST), and per-gene cross-references. Every gene model is asserted to be the requested species
 * and object_type "Gene" before use.
 */

import type { FetchService, SourceResult } from '../http.ts'
import type { Species } from '../species.ts'

const MAX_LOOKUP_BATCH = 1_000

export interface GeneModel {
	id: string
	version: number | null
	species: string
	assemblyName: string | null
	biotype: string
	seqRegionName: string | null
	start: number | null
	end: number | null
	strand: number | null
	description: string | null
	/** Frequently absent even for named genes */
	displayName: string | null
	/** Original retrieval time, also when replayed from cache */
	retrievedUtc: string
}

/** Species or object-type violations are fatal: the ID is not what the run claims. */
export class SpeciesViolationError extends Error {}

/**
 * The current Ensembl release. Never read from cache: a cached value would pin "current" to a
 * stale release after a rollover, labelling new data with the old release.
 */
export async function fetchRelease(svc: FetchService): Promise<string> {
	const outcome = await svc.fetch({
		source: 'ensembl',
		method: 'GET',
		url: `${svc.endpoints.ensembl}/info/data?content-type=application/json`,
		headers: { Accept: 'application/json' },
		expect: 'json',
		bypassCacheRead: true,
	})
	if (outcome.state === 'failed') throw new Error(`Ensembl /info/data failed: ${outcome.reason}`)
	const data = JSON.parse(outcome.body) as { release?: number; releases?: number[] }
	// Ensembl intermittently returns only {"releases":[N]}; the last element is the current release.
	const release = data.release ?? data.releases?.at(-1)
	if (release === undefined) throw new Error(`Ensembl /info/data returned no release: ${outcome.body.slice(0, 200)}`)
	return String(release)
}

export interface LookupResult {
	/** Every ID of a successful batch: its model, or null when unknown in this release */
	models: Map<string, GeneModel | null>
	/** IDs whose batch failed after retries, with the reason. Absence is never inferred for them. */
	failed: Map<string, string>
}

export async function lookupGenes(svc: FetchService, ids: readonly string[], species: Species, release: string): Promise<LookupResult> {
	const result: LookupResult = { models: new Map(), failed: new Map() }
	for (let i = 0; i < ids.length; i += MAX_LOOKUP_BATCH) {
		const batch = ids.slice(i, i + MAX_LOOKUP_BATCH)
		const outcome = await svc.fetch({
			source: 'ensembl',
			method: 'POST',
			url: `${svc.endpoints.ensembl}/lookup/id?content-type=application/json`,
			headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
			body: JSON.stringify({ ids: batch, species: species.ensemblName }),
			expect: 'json',
			release,
		})
		if (outcome.state === 'failed') {
			for (const id of batch) result.failed.set(id, outcome.reason)
			continue
		}
		const parsed = JSON.parse(outcome.body) as Record<string, unknown>
		for (const id of batch) result.models.set(id, parseGeneModel(id, parsed[id], species, outcome.retrievedUtc))
	}
	return result
}

function parseGeneModel(id: string, raw: unknown, species: Species, retrievedUtc: string): GeneModel | null {
	if (!raw || typeof raw !== 'object') return null
	const g = raw as Record<string, unknown>
	if (g.object_type !== 'Gene') {
		throw new SpeciesViolationError(`Ensembl lookup for ${id} returned object_type ${String(g.object_type)}, expected Gene`)
	}
	if (g.species !== species.ensemblName) {
		throw new SpeciesViolationError(`Ensembl lookup for ${id} returned species ${String(g.species)}, expected ${species.ensemblName}`)
	}
	const num = (v: unknown): number | null => (typeof v === 'number' ? v : null)
	const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)
	return {
		id: String(g.id ?? id),
		version: num(g.version),
		species: String(g.species),
		assemblyName: str(g.assembly_name),
		biotype: String(g.biotype ?? ''),
		seqRegionName: str(g.seq_region_name),
		start: num(g.start),
		end: num(g.end),
		strand: num(g.strand),
		description: str(g.description),
		displayName: str(g.display_name),
		retrievedUtc,
	}
}

export interface Xrefs {
	entrez: string[]
	uniprot: string[]
}

const ENTREZ_DBNAMES = new Set(['EntrezGene', 'EntrezGene_master'])
/** UniProtKB entries, plus Uniprot_gn (UniProtKB Gene Name, whose primary_id is the accession) */
const UNIPROT_DBNAME = /^(?:Uniprot\/(?:SWISSPROT|SPTREMBL|TrEMBL)|Uniprot_gn)$/i

/**
 * Cross-references for one gene, all levels (gene, transcript, translation), deduplicated. The
 * identifier is `primary_id` (`id` is null in real responses). Only allowlisted databases count:
 * UniParc checksums are excluded, and display labels are never treated as gene symbols.
 */
export async function fetchXrefs(
	svc: FetchService,
	id: string,
	release: string,
): Promise<SourceResult<Xrefs> & { retrievedUtc?: string }> {
	const outcome = await svc.fetch({
		source: 'ensembl',
		method: 'GET',
		url: `${svc.endpoints.ensembl}/xrefs/id/${id}?all_levels=1;content-type=application/json`,
		headers: { Accept: 'application/json' },
		expect: 'json',
		release,
	})
	if (outcome.state === 'failed') return { state: 'failed', reason: outcome.reason }
	const parsed = JSON.parse(outcome.body) as unknown
	const entrez = new Set<string>()
	const uniprot = new Set<string>()
	for (const x of Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : []) {
		const dbname = typeof x.dbname === 'string' ? x.dbname : ''
		const xid = [x.primary_id, x.id, x.display_id].find((v): v is string => typeof v === 'string' && v.length > 0)
		if (!xid) continue
		if (ENTREZ_DBNAMES.has(dbname)) entrez.add(xid)
		else if (UNIPROT_DBNAME.test(dbname)) uniprot.add(xid)
	}
	return { state: 'ok', value: { entrez: [...entrez], uniprot: [...uniprot] }, retrievedUtc: outcome.retrievedUtc }
}
