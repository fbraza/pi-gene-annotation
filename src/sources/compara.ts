/**
 * Orthologue relationships from Ensembl BioMart (Ensembl Compara), without R or biomaRt.
 *
 * One query per batch of source gene IDs returns one TSV row per Compara relationship
 * (uniqueRows=0), so one-to-many mappings are preserved verbatim: no preferred orthologue, no
 * collapsing, no enrichment filters. Outcomes observed against the live service:
 * - a row with a target gene ID: one orthologue relationship;
 * - a row for the ID with empty homolog columns: recognized in this release, no orthologue;
 * - no row for the ID in a successful query: not recognized by the source dataset filter.
 * A failed batch (after retries and host failover) is a query failure, never absence.
 */

import type { FetchService } from '../http.ts'
import type { Species } from '../species.ts'
import { fetchRelease } from './ensembl.ts'
import { martQueryError, queryMart, withHostFailover } from './biomart.ts'

const COLUMNS = 8
const COMPLETION_STAMP = '[success]'

export interface MartRelease {
	release: string
	hosts: readonly string[]
	/** True only when the release was observed from Ensembl REST during this run */
	verified: boolean
	note: string
}

/** 'current' (observed live) or a pinned release with a verified archive host. */
export async function resolveMartRelease(svc: FetchService, requested: string | undefined): Promise<MartRelease> {
	const param = (requested ?? 'current').trim().toLowerCase()
	if (param === '' || param === 'current') {
		const release = await fetchRelease(svc)
		return {
			release,
			hosts: svc.endpoints.biomartHosts,
			verified: true,
			note: `release ${release} observed from Ensembl REST /info/data during this run; BioMart does not report its own release per query`,
		}
	}
	const archive = svc.endpoints.biomartArchives[param]
	if (!archive) {
		const supported = ['current', ...Object.keys(svc.endpoints.biomartArchives)].join(', ')
		throw new Error(`Unsupported ensembl_release '${String(requested)}'. Supported: ${supported}.`)
	}
	return {
		release: param,
		hosts: [archive],
		verified: false,
		note: `pinned release ${param} served from ${archive}; BioMart does not report its release per query, so the release is attributed, not independently verified`,
	}
}

/** Homolog attribute prefix on the source dataset: hsapiens_gene_ensembl -> hsapiens (<target>_homolog_*). */
export function homologPrefix(target: Species): string {
	return target.biomartDataset.replace(/_gene_ensembl$/, '')
}

export function buildOrthoQuery(source: Species, target: Species, ids: readonly string[]): string {
	const prefix = homologPrefix(target)
	const homolog = ['ensembl_gene', 'associated_gene_name', 'orthology_type', 'orthology_confidence', 'perc_id', 'perc_id_r1']
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE Query>',
		// uniqueRows="0": every Compara relationship row verbatim. completionStamp="1": the service
		// appends a terminal "[success]" line, so truncation is detectable.
		'<Query virtualSchemaName="default" formatter="TSV" header="1" uniqueRows="0" datasetConfigVersion="0.6" completionStamp="1">',
		`  <Dataset name="${source.biomartDataset}">`,
		'    <Attribute name="ensembl_gene_id"/>',
		'    <Attribute name="external_gene_name"/>',
		...homolog.map((field) => `    <Attribute name="${prefix}_homolog_${field}"/>`),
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
	/** %id of the target gene identical to the query gene */
	percIdTarget: string
	/** %id of the query gene identical to the target gene */
	percIdQuery: string
	retrievedUtc: string
}

/** What one successful query says about one source gene. */
export interface OrthoEvidence {
	relationships: OrthoRelationship[]
	/** The query returned at least one row for this gene */
	recognized: boolean
	sourceSymbol: string
	retrievedUtc: string
}

/**
 * Data rows of a complete, well-formed response, or a reason it is not one: Query ERROR, empty,
 * missing completion stamp (truncation), wrong-width header or rows, a sourceless row, an empty
 * target ID with other homolog fields set (ambiguous, not absence), or a target ID outside the
 * target species' pattern.
 */
function checkOrthoTsv(text: string, target: Species): { rows: string[][] } | { error: string } {
	const queryError = martQueryError(text)
	if (queryError) return { error: queryError }
	const lines = text.split('\n').filter((l) => l.length > 0)
	if (lines.length === 0) return { error: 'BioMart returned an empty body' }
	if (lines.at(-1)!.trim() !== COMPLETION_STAMP) {
		return { error: 'BioMart response is incomplete: missing terminal [success] stamp (possible truncation)' }
	}
	const [header, ...data] = lines.slice(0, -1)
	if (header === undefined) return { error: 'BioMart returned no header row' }
	if (header.split('\t').length !== COLUMNS) {
		return { error: `BioMart TSV header has ${header.split('\t').length} columns, expected ${COLUMNS}` }
	}
	const rows: string[][] = []
	for (const line of data) {
		const cols = line.split('\t')
		if (cols.length !== COLUMNS) return { error: `BioMart TSV data row has ${cols.length} columns, expected ${COLUMNS}: ${line.slice(0, 120)}` }
		const [sourceId, , targetId, ...homolog] = cols
		if (!sourceId) return { error: 'BioMart TSV data row has an empty source gene ID' }
		if (!targetId && homolog.some((v) => v !== '')) {
			return { error: `BioMart TSV row for ${sourceId} has an empty target ID with non-empty homolog fields (ambiguous, not treated as absence)` }
		}
		if (targetId && !target.idPattern.test(targetId)) {
			return { error: `BioMart TSV row for ${sourceId} has a target ID outside the ${target.label} pattern: ${targetId.slice(0, 60)}` }
		}
		rows.push(cols)
	}
	return { rows }
}

export function validateOrthoTsv(text: string, target: Species): string | null {
	const checked = checkOrthoTsv(text, target)
	return 'error' in checked ? checked.error : null
}

/** Evidence for every ID of one batch, from a response that passed validation. */
export function parseOrthoTsv(text: string, target: Species, batch: readonly string[], retrievedUtc: string): Map<string, OrthoEvidence> {
	const checked = checkOrthoTsv(text, target)
	if ('error' in checked) throw new Error(checked.error)
	const evidence = new Map<string, OrthoEvidence>(
		batch.map((id) => [id, { relationships: [], recognized: false, sourceSymbol: '', retrievedUtc }]),
	)
	for (const [sourceId, sourceSymbol, targetId, targetSymbol, orthologyType, confidence, percIdTarget, percIdQuery] of checked.rows) {
		const gene = evidence.get(sourceId)
		if (!gene) continue
		gene.recognized = true
		gene.sourceSymbol ||= sourceSymbol
		if (targetId) {
			gene.relationships.push({ sourceId, sourceSymbol, targetId, targetSymbol, orthologyType, confidence, percIdTarget, percIdQuery, retrievedUtc })
		}
	}
	return evidence
}

export type OrthologueQueryResult = { host: string; evidence: Map<string, OrthoEvidence> } | { host: null; reason: string }

export async function queryOrthologues(
	svc: FetchService,
	release: MartRelease,
	ids: readonly string[],
	source: Species,
	target: Species,
): Promise<OrthologueQueryResult> {
	const result = await withHostFailover(release.hosts, ids, async (host, batch) => {
		const response = await queryMart(svc, host, {
			xml: buildOrthoQuery(source, target, batch),
			validate: (body) => validateOrthoTsv(body, target),
			release: release.release,
		})
		if (response.state === 'failed') return response
		return { state: 'ok', value: parseOrthoTsv(response.value.body, target, batch, response.value.retrievedUtc) }
	})
	if (result.host === null) return result
	return { host: result.host, evidence: new Map(result.batches.flatMap((batch) => [...batch])) }
}
