/**
 * Orthologue mapping via Ensembl BioMart (Ensembl Compara), without R or
 * biomaRt on the plugin host. One BioMart filter query per batch of source
 * gene IDs returns one TSV row per Compara relationship, so one-to-many
 * mappings are preserved verbatim — no preferred orthologue is chosen, no
 * rows are collapsed, and no enrichment filters are applied.
 *
 * Outcome semantics (observed against the live service):
 * - a row with a non-empty target gene ID: one orthologue relationship;
 * - a row for the input ID with empty homolog columns: the gene is
 *   recognized in this release but no orthologue was returned;
 * - no row at all for the input ID in a successful query: the ID is not
 *   recognized by the source dataset filter in this release;
 * - a failed batch (after host failover and retries): query failure,
 *   reported as such, never as absence.
 *
 * Base hosts overridable via GENE_ANNOTATION_BIOMART_URL for tests (read at
 * call time so tests can set it before importing).
 */

import { fetchRelease } from './ensembl.ts'
import { preflightOutput, publishOutput } from './annotate.ts'
import { ResponseCache } from './cache.ts'
import { FetchService, RateLimiter } from './http.ts'

export interface OrthoSpecies {
	key: string
	label: string
	biomartDataset: string
	/** Anchored pattern for this species' Ensembl stable gene IDs */
	idPattern: RegExp
	example: string
}

export const ORTHO_SPECIES: Record<string, OrthoSpecies> = {
	sus_scrofa: {
		key: 'sus_scrofa',
		label: 'Sus scrofa (pig)',
		biomartDataset: 'sscrofa_gene_ensembl',
		idPattern: /^ENSSSCG\d{11}(?:\.\d+)?$/,
		example: 'ENSSSCG00000014540',
	},
	hsapiens: {
		key: 'hsapiens',
		label: 'Homo sapiens (human)',
		biomartDataset: 'hsapiens_gene_ensembl',
		idPattern: /^ENSG\d{11}(?:\.\d+)?$/,
		example: 'ENSG00000139618',
	},
}

export function resolveOrthoSpecies(name: string | undefined, role: 'source' | 'target', fallbackKey: string): OrthoSpecies {
	const key = (name ?? fallbackKey).trim().toLowerCase()
	const cfg = ORTHO_SPECIES[key]
	if (!cfg) {
		const supported = Object.keys(ORTHO_SPECIES).join(', ')
		throw new Error(`Unsupported ${role} species '${String(name)}'. Supported: ${supported}.`)
	}
	return cfg
}

/**
 * Homolog attribute prefix on the source dataset, derived from the target
 * dataset name: hsapiens_gene_ensembl -> hsapiens_homolog_*, i.e. the
 * <target>_homolog_* convention observed on the live service (symmetric in
 * both directions).
 */
export function homologPrefix(target: OrthoSpecies): string {
	return target.biomartDataset.replace(/_gene_ensembl$/, '')
}

/** Pinned releases mapped to the archive host verified to serve them. Grows with verified entries only. */
const RELEASE_ARCHIVES: Record<string, string> = {
	'116': 'https://jun2026.archive.ensembl.org',
}

const CURRENT_HOSTS = ['https://useast.ensembl.org', 'https://www.ensembl.org']

export interface ReleaseConfig {
	release: string
	hosts: string[]
	/** True only when the release was observed from Ensembl REST during this run */
	verified: boolean
	note: string
}

function biomartHostOverride(): string[] | null {
	const env = process.env.GENE_ANNOTATION_BIOMART_URL
	return env && env.length > 0 ? [env] : null
}

export async function resolveReleaseConfig(svc: FetchService, releaseParam: string | undefined): Promise<ReleaseConfig> {
	const param = (releaseParam ?? 'current').trim().toLowerCase()
	if (param === '' || param === 'current') {
		// Fresh every run: a cached release would report a stale value as
		// "observed during this run" after a release rollover.
		const release = await fetchRelease(svc, { bypassCacheRead: true })
		return {
			release,
			hosts: biomartHostOverride() ?? CURRENT_HOSTS,
			verified: true,
			note: `release ${release} observed from Ensembl REST /info/data during this run; BioMart does not report its own release per query`,
		}
	}
	const archive = RELEASE_ARCHIVES[param]
	if (!archive) {
		const supported = ['current', ...Object.keys(RELEASE_ARCHIVES)].join(', ')
		throw new Error(`Unsupported ensembl_release '${String(releaseParam)}'. Supported: ${supported}.`)
	}
	return {
		release: param,
		hosts: biomartHostOverride() ?? [archive],
		verified: false,
		note: `pinned release ${param} served from ${archive}; BioMart does not report its release per query, so the release is attributed, not independently verified`,
	}
}

// ---------------------------------------------------------------------------
// Query construction and response parsing (pure, tested without network)
// ---------------------------------------------------------------------------

const MAX_IDS_PER_QUERY = 96

export function buildOrthoQuery(source: OrthoSpecies, target: OrthoSpecies, ids: string[]): string {
	const prefix = homologPrefix(target)
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE Query>',
		// uniqueRows="0": every Compara relationship row is returned verbatim.
		// completionStamp="1": the service appends a terminal "[success]" line,
		// so a truncated response is detectable instead of silently complete.
		`<Query virtualSchemaName="default" formatter="TSV" header="1" uniqueRows="0" datasetConfigVersion="0.6" completionStamp="1">`,
		`  <Dataset name="${source.biomartDataset}">`,
		'    <Attribute name="ensembl_gene_id"/>',
		'    <Attribute name="external_gene_name"/>',
		`    <Attribute name="${prefix}_homolog_ensembl_gene"/>`,
		`    <Attribute name="${prefix}_homolog_associated_gene_name"/>`,
		`    <Attribute name="${prefix}_homolog_orthology_type"/>`,
		`    <Attribute name="${prefix}_homolog_orthology_confidence"/>`,
		`    <Attribute name="${prefix}_homolog_perc_id"/>`,
		`    <Attribute name="${prefix}_homolog_perc_id_r1"/>`,
		`    <Filter name="ensembl_gene_id" value="${ids.join(',')}"/>`,
		'  </Dataset>',
		'</Query>',
	].join('\n')
}

export interface OrthoRelationship {
	sourceId: string
	sourceSymbol: string
	targetId: string
	targetSymbol: string
	orthologyType: string
	confidence: string
	/** %id target gene identical to query gene */
	percIdTarget: string
	/** %id query gene identical to target gene */
	percIdQuery: string
	retrievedUtc: string
}

export interface ParsedOrthoQuery {
	relationships: OrthoRelationship[]
	/** Normalized source IDs with ≥1 row but no orthologue (recognized, none returned) */
	recognizedEmpty: Set<string>
	/** Normalized source ID -> first non-empty external_gene_name seen */
	sourceSymbols: Map<string, string>
}

export class OrthoQueryError extends Error {}

/**
 * Strict validation of one BioMart orthologue TSV body, usable both as the
 * fetch-layer validator (before caching/retry) and as the first stage of
 * parsing. Throws OrthoQueryError on anything that is not a complete,
 * well-formed response: Query ERROR bodies, empty bodies, a missing
 * "[success]" completion stamp (truncation), a wrong-width header, wrong-
 * width or sourceless data rows, rows whose target fields are only partly
 * empty (ambiguous between "no orthologue" and corruption), or target IDs
 * that do not match the target species' gene pattern.
 */
export function validateOrthoTsv(text: string, target: OrthoSpecies): string | null {
	try {
		checkOrthoTsv(text, target)
		return null
	} catch (err) {
		return err instanceof Error ? err.message : String(err)
	}
}

function checkOrthoTsv(text: string, target: OrthoSpecies): { lines: string[] } {
	if (text.includes('Query ERROR')) {
		const detail = text.split('\n').find((l) => l.includes('Query ERROR')) ?? 'Query ERROR'
		throw new OrthoQueryError(`BioMart query error: ${detail.slice(0, 200)}`)
	}
	const lines = text.split('\n').filter((l) => l.length > 0)
	if (lines.length === 0) throw new OrthoQueryError('BioMart returned an empty body')
	const last = lines[lines.length - 1].trim()
	if (last !== '[success]') {
		throw new OrthoQueryError('BioMart response is incomplete: missing terminal [success] stamp (possible truncation)')
	}
	const data = lines.slice(0, -1)
	if (data.length === 0) throw new OrthoQueryError('BioMart returned no header row')
	if (data[0].split('\t').length !== 8) {
		throw new OrthoQueryError(`BioMart TSV header has ${data[0].split('\t').length} columns, expected 8`)
	}
	// Target IDs come back without version suffixes; the anchored species
	// pattern (which tolerates versions) applies directly.
	for (const line of data.slice(1)) {
		const cols = line.split('\t')
		if (cols.length !== 8) throw new OrthoQueryError(`BioMart TSV data row has ${cols.length} columns, expected 8: ${line.slice(0, 120)}`)
		const [sourceId, , targetId, targetSymbol, orthologyType, confidence, percIdTarget, percIdQuery] = cols
		if (!sourceId) throw new OrthoQueryError('BioMart TSV data row has an empty source gene ID')
		if (!targetId) {
			const rest = [targetSymbol, orthologyType, confidence, percIdTarget, percIdQuery]
			if (rest.some((v) => v !== '')) {
				throw new OrthoQueryError(`BioMart TSV row for ${sourceId} has an empty target ID with non-empty homolog fields (ambiguous, not treated as absence)`)
			}
			continue
		}
		if (!target.idPattern.test(targetId)) {
			throw new OrthoQueryError(`BioMart TSV row for ${sourceId} has a target ID outside the ${target.label} pattern: ${targetId.slice(0, 60)}`)
		}
	}
	return { lines: data }
}

export function parseOrthoTsv(text: string, target: OrthoSpecies, retrievedUtc: string): ParsedOrthoQuery {
	const { lines } = checkOrthoTsv(text, target)
	const parsed: ParsedOrthoQuery = { relationships: [], recognizedEmpty: new Set(), sourceSymbols: new Map() }
	for (const line of lines.slice(1)) {
		const cols = line.split('\t')
		const [sourceId, sourceSymbol, targetId, targetSymbol, orthologyType, confidence, percIdTarget, percIdQuery] = cols
		if (sourceSymbol && !parsed.sourceSymbols.has(sourceId)) parsed.sourceSymbols.set(sourceId, sourceSymbol)
		if (!targetId) {
			parsed.recognizedEmpty.add(sourceId)
			continue
		}
		parsed.relationships.push({
			sourceId,
			sourceSymbol,
			targetId,
			targetSymbol,
			orthologyType,
			confidence,
			percIdTarget,
			percIdQuery,
			retrievedUtc,
		})
	}
	return parsed
}

export type OrthoStatus = 'orthologue_found' | 'no_orthologue_returned' | 'unrecognized_id' | 'query_failed'

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export const ORTHO_COLUMNS = [
	'input_gene_id',
	'mapping_status',
	'source_gene_id',
	'source_gene_symbol',
	'target_gene_id',
	'target_gene_symbol',
	'orthology_type',
	'orthology_confidence',
	'perc_id_target_identical_to_query',
	'perc_id_query_identical_to_target',
	'source_species',
	'target_species',
	'ensembl_release',
	'biomart_host',
	'retrieved_utc',
	'notes',
] as const

export interface MapOrthoParams {
	/** Original ID occurrences in input order (versions preserved) */
	ids: string[]
	source: OrthoSpecies
	target: OrthoSpecies
	releaseParam: string | undefined
	outputCsv: string
	overwrite: boolean
	cacheDir: string
	deadlineMinutes: number
}

export interface MapOrthoCompleted {
	completed: true
	rows: Record<string, string>[]
	counts: Record<string, number>
	release: string
	biomartHost: string | null
	cacheStats: { dir: string; hits: number; misses: number; writes: number }
	provenance: Record<string, unknown>
}

export interface MapOrthoPartial {
	completed: false
	stage: string
	processedIds: number
	totalIds: number
	remainingSample: string[]
	deadlineMinutes: number
}

export type MapOrthoResult = MapOrthoCompleted | MapOrthoPartial

interface OrthoEvidence {
	rels: OrthoRelationship[]
	recognized: boolean
	sourceSymbol: string
	/** Retrieved time of the successful batch covering this ID (negative rows too) */
	batchRetrievedUtc: string
	failed: boolean
	reason: string
}

export async function mapOrthologues(params: MapOrthoParams): Promise<MapOrthoResult> {
	const { ids, source, target, releaseParam, outputCsv, overwrite, cacheDir, deadlineMinutes } = params
	const startedUtc = new Date().toISOString()
	const controller = new AbortController()
	const budgetMs = Math.max(1_000, deadlineMinutes * 60_000)
	const timer = setTimeout(() => controller.abort(), budgetMs)
	const aborted = (): boolean => controller.signal.aborted
	const partial = (stage: string, processedIds: number, totalIds: number): MapOrthoPartial => ({
		completed: false,
		stage,
		processedIds,
		totalIds,
		remainingSample: ids.slice(processedIds, processedIds + 20).map((v) => v.replace(/\.\d+$/, '')),
		deadlineMinutes,
	})

	await preflightOutput(outputCsv, overwrite)

	const cache = new ResponseCache(cacheDir)
	const limiters = {
		ensembl: new RateLimiter(200),
		ncbi: new RateLimiter(400),
		uniprot: new RateLimiter(500),
		biomart: new RateLimiter(1000),
	}
	const svc = new FetchService(cache, limiters, { signal: controller.signal })

	try {
		const uniqueIds: string[] = []
		const seen = new Set<string>()
		for (const raw of ids) {
			const norm = raw.replace(/\.\d+$/, '')
			if (!seen.has(norm)) {
				seen.add(norm)
				uniqueIds.push(norm)
			}
		}

		const releaseCfg = await resolveReleaseConfig(svc, releaseParam)
		if (aborted()) return partial('ensembl release lookup', 0, uniqueIds.length)

		const evidence = new Map<string, OrthoEvidence>()
		for (const id of uniqueIds) evidence.set(id, { rels: [], recognized: false, sourceSymbol: '', batchRetrievedUtc: '', failed: false, reason: '' })

		// Host failover: first host whose batches all succeed wins; a failed
		// batch abandons that host. Only successful parses contribute rows.
		let hostUsed: string | null = null
		let lastReason = 'not attempted'
		for (const host of releaseCfg.hosts) {
			if (aborted()) return partial('biomart orthologue queries', 0, uniqueIds.length)
			const attempt = await queryAllBatches(svc, host, uniqueIds, source, target, releaseCfg.release)
			if (aborted()) return partial('biomart orthologue queries', 0, uniqueIds.length)
			if (!attempt.failed) {
				hostUsed = host
				mergeAttempt(evidence, attempt, host)
				lastReason = ''
				break
			}
			lastReason = attempt.reason
		}
		if (!hostUsed) {
			for (const id of uniqueIds) {
				const ev = evidence.get(id)!
				ev.failed = true
				ev.reason = lastReason
			}
		}

		const rows: Record<string, string>[] = []
		for (const originalId of ids) {
			const normId = originalId.replace(/\.\d+$/, '')
			const ev = evidence.get(normId)!
			if (ev.rels.length > 0) {
				for (const rel of ev.rels) rows.push(buildOrthoRow(originalId, 'orthologue_found', rel, source, target, releaseCfg.release, hostUsed ?? '', ''))
			} else if (ev.failed) {
				rows.push(buildOrthoRow(originalId, 'query_failed', null, source, target, releaseCfg.release, hostUsed ?? '', `BioMart query failed after retries and host failover: ${ev.reason}`))
			} else if (ev.recognized) {
				rows.push(buildOrthoRow(originalId, 'no_orthologue_returned', { sourceSymbol: ev.sourceSymbol, retrievedUtc: ev.batchRetrievedUtc } as Partial<OrthoRelationship>, source, target, releaseCfg.release, hostUsed ?? '', ''))
			} else {
				rows.push(buildOrthoRow(originalId, 'unrecognized_id', ev.batchRetrievedUtc ? ({ retrievedUtc: ev.batchRetrievedUtc } as Partial<OrthoRelationship>) : null, source, target, releaseCfg.release, hostUsed ?? '', 'No row returned for this ID by the source dataset filter in this release'))
			}
		}

		const counts: Record<string, number> = {}
		for (const row of rows) counts[row.mapping_status] = (counts[row.mapping_status] ?? 0) + 1

		const finishedUtc = new Date().toISOString()
		const provenance = {
			tool: 'map_gene_orthologues',
			plugin: 'gene-annotation',
			completed: true,
			startedUtc,
			finishedUtc,
			cwd: process.cwd(),
			input: { totalOccurrences: ids.length, uniqueGeneIds: uniqueIds.length },
			source: { key: source.key, label: source.label, biomartDataset: source.biomartDataset },
			target: { key: target.key, label: target.label, biomartDataset: target.biomartDataset },
			ensemblRelease: releaseCfg.release,
			releaseVerified: releaseCfg.verified,
			releaseNote: releaseCfg.note,
			counts,
			cache: {
				dir: cacheDir,
				hits: cache.stats.hits,
				misses: cache.stats.misses,
				writes: cache.stats.writes,
				policy: { biomart: '24h (release not verified for BioMart)', ensemblReleaseLookup: 'unlimited while release matches (release is part of the cache key)' },
			},
			biomart: { hostUsed, release: releaseCfg.verified ? releaseCfg.release : 'not verified', query: 'one row per Compara relationship (uniqueRows=0); no preferred orthologue selected' },
			responses: svc.manifest,
		}

		await publishOutput(outputCsv, ORTHO_COLUMNS as unknown as string[], rows, provenance, overwrite)

		return {
			completed: true,
			rows,
			counts,
			release: releaseCfg.release,
			biomartHost: hostUsed,
			cacheStats: { dir: cacheDir, ...cache.stats },
			provenance,
		}
	} finally {
		clearTimeout(timer)
	}
}

// ---------------------------------------------------------------------------
// Row construction
// ---------------------------------------------------------------------------

interface BatchAttempt {
	failed: boolean
	reason: string
	parsed: Array<{ query: ParsedOrthoQuery; retrievedUtc: string; batch: string[] }>
	hosts: string[]
}

async function queryAllBatches(
	svc: FetchService,
	host: string,
	uniqueIds: string[],
	source: OrthoSpecies,
	target: OrthoSpecies,
	release: string,
): Promise<BatchAttempt> {
	const parsed: BatchAttempt['parsed'] = []
	for (let i = 0; i < uniqueIds.length; i += MAX_IDS_PER_QUERY) {
		const batch = uniqueIds.slice(i, i + MAX_IDS_PER_QUERY)
		const url = `${host}/biomart/martservice`
		const body = `query=${encodeURIComponent(buildOrthoQuery(source, target, batch))}`
		const outcome = await svc.fetch({
			source: 'biomart',
			method: 'POST',
			url,
			body,
			headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/plain' },
			expect: 'tsv',
			release,
			maxAgeHours: 24,
			// Semantic validation inside the fetch/retry boundary: Query
			// ERROR, empty, truncated (missing [success] stamp), or
			// malformed bodies retry and are never cached as failures.
			validate: (text) => validateOrthoTsv(text, target),
		})
		if (outcome.state === 'failed') return { failed: true, reason: outcome.reason, parsed: [], hosts: [host] }
		// Double-checked post-fetch: the validator already passed (fresh or
		// cached), so this throw is unreachable except under races.
		parsed.push({ query: parseOrthoTsv(outcome.body, target, outcome.retrievedUtc), retrievedUtc: outcome.retrievedUtc, batch })
	}
	return { failed: false, reason: '', parsed, hosts: [host] }
}

function mergeAttempt(evidence: Map<string, OrthoEvidence>, attempt: BatchAttempt, host: string): void {
	void host
	for (const { query, retrievedUtc, batch } of attempt.parsed) {
		for (const id of batch) {
			const ev = evidence.get(id)
			if (ev && !ev.batchRetrievedUtc) ev.batchRetrievedUtc = retrievedUtc
		}
		for (const rel of query.relationships) {
			const ev = evidence.get(rel.sourceId)
			if (ev) {
				ev.rels.push(rel)
				if (rel.sourceSymbol && !ev.sourceSymbol) ev.sourceSymbol = rel.sourceSymbol
			}
		}
		for (const id of query.recognizedEmpty) {
			const ev = evidence.get(id)
			if (ev) {
				ev.recognized = true
				const symbol = query.sourceSymbols.get(id)
				if (symbol && !ev.sourceSymbol) ev.sourceSymbol = symbol
			}
		}
	}
}

function buildOrthoRow(
	originalId: string,
	status: OrthoStatus,
	rel: Partial<OrthoRelationship> | null,
	source: OrthoSpecies,
	target: OrthoSpecies,
	release: string,
	host: string,
	notes: string,
): Record<string, string> {
	const sourceId = rel && 'sourceId' in rel && rel.sourceId ? (rel.sourceId as string) : originalId.replace(/\.\d+$/, '')
	return {
		input_gene_id: originalId,
		mapping_status: status,
		source_gene_id: sourceId,
		source_gene_symbol: rel?.sourceSymbol ?? '',
		target_gene_id: rel?.targetId ?? '',
		target_gene_symbol: rel?.targetSymbol ?? '',
		orthology_type: rel?.orthologyType ?? '',
		orthology_confidence: rel?.confidence ?? '',
		perc_id_target_identical_to_query: rel?.percIdTarget ?? '',
		perc_id_query_identical_to_target: rel?.percIdQuery ?? '',
		source_species: source.key,
		target_species: target.key,
		ensembl_release: release,
		biomart_host: host,
		retrieved_utc: (rel as OrthoRelationship | null)?.retrievedUtc ?? '',
		notes,
	}
}
