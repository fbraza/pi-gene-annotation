/**
 * Orthologue pipeline: Ensembl gene IDs across species via Ensembl Compara relationships from
 * BioMart, one output row per relationship (one-to-many preserved), in input order.
 */

import { stripVersion, uniqueGeneIds, type Species } from '../species.ts'
import { queryOrthologues, resolveMartRelease, type OrthoEvidence, type OrthoRelationship } from '../sources/compara.ts'
import { runPipeline, type CacheStats, type RunOptions, type RunStopped } from './run.ts'

export const ORTHOLOGUE_COLUMNS = [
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

export const ORTHOLOGUE_STATUSES = ['orthologue_found', 'no_orthologue_returned', 'unrecognized_id', 'query_failed'] as const
export type OrthologueStatus = (typeof ORTHOLOGUE_STATUSES)[number]

export type OrthologueRow = Record<(typeof ORTHOLOGUE_COLUMNS)[number], string>

export interface OrthologueRequest {
	/** Input occurrences (versions allowed), already checked against the source species pattern */
	ids: readonly string[]
	source: Species
	target: Species
	/** 'current' (default) or a pinned release with a verified archive host */
	release?: string
}

export interface OrthologuesCompleted {
	completed: true
	rows: OrthologueRow[]
	counts: Partial<Record<OrthologueStatus, number>>
	release: string
	biomartHost: string | null
	cacheStats: CacheStats
}

export type OrthologuesResult = OrthologuesCompleted | RunStopped

export function mapOrthologues(request: OrthologueRequest, options: RunOptions): Promise<OrthologuesResult> {
	const { ids, source, target } = request
	const geneIds = uniqueGeneIds(ids)
	return runPipeline('map_gene_orthologues', geneIds, options, async (run) => {
		run.enter('ensembl release lookup')
		const release = await resolveMartRelease(run.svc, request.release)
		run.checkpoint()

		run.enter('biomart orthologue queries')
		const result = await queryOrthologues(run.svc, release, geneIds, source, target)
		run.checkpoint()
		run.markDone(...geneIds)

		run.enter('writing output')
		const host = result.host ?? ''
		const row = (inputId: string, status: OrthologueStatus, details: Partial<OrthoRelationship>, notes = ''): OrthologueRow => ({
			input_gene_id: inputId,
			mapping_status: status,
			source_gene_id: details.sourceId || stripVersion(inputId),
			source_gene_symbol: details.sourceSymbol ?? '',
			target_gene_id: details.targetId ?? '',
			target_gene_symbol: details.targetSymbol ?? '',
			orthology_type: details.orthologyType ?? '',
			orthology_confidence: details.confidence ?? '',
			perc_id_target_identical_to_query: details.percIdTarget ?? '',
			perc_id_query_identical_to_target: details.percIdQuery ?? '',
			source_species: source.key,
			target_species: target.key,
			ensembl_release: release.release,
			biomart_host: host,
			retrieved_utc: details.retrievedUtc ?? '',
			notes,
		})
		const rowsFor = (inputId: string, gene: OrthoEvidence | undefined): OrthologueRow[] => {
			if (result.host === null) return [row(inputId, 'query_failed', {}, `BioMart query failed after retries and host failover: ${result.reason}`)]
			if (!gene?.recognized) {
				return [row(inputId, 'unrecognized_id', { retrievedUtc: gene?.retrievedUtc }, 'No row returned for this ID by the source dataset filter in this release')]
			}
			if (gene.relationships.length === 0) {
				return [row(inputId, 'no_orthologue_returned', { sourceSymbol: gene.sourceSymbol, retrievedUtc: gene.retrievedUtc })]
			}
			return gene.relationships.map((relationship) => row(inputId, 'orthologue_found', relationship))
		}
		const evidence = result.host === null ? new Map<string, OrthoEvidence>() : result.evidence
		const rows = ids.flatMap((inputId) => rowsFor(inputId, evidence.get(stripVersion(inputId))))

		const counts: Partial<Record<OrthologueStatus, number>> = {}
		for (const { mapping_status } of rows) {
			const status = mapping_status as OrthologueStatus
			counts[status] = (counts[status] ?? 0) + 1
		}

		await run.publish(
			ORTHOLOGUE_COLUMNS,
			rows,
			run.provenance({
				inputOccurrences: ids.length,
				source: { key: source.key, label: source.label, biomartDataset: source.biomartDataset },
				target: { key: target.key, label: target.label, biomartDataset: target.biomartDataset },
				ensemblRelease: release.release,
				releaseVerified: release.verified,
				releaseNote: release.note,
				counts,
				cache: {
					...run.cacheStats,
					policy: { biomart: '24h (release not verified for BioMart)', ensemblReleaseLookup: 're-observed every run' },
				},
				biomart: {
					hostUsed: result.host,
					release: release.verified ? release.release : 'not verified',
					query: 'one row per Compara relationship (uniqueRows=0); no preferred orthologue selected',
				},
			}),
		)

		return {
			completed: true,
			rows,
			counts,
			release: release.release,
			biomartHost: result.host,
			cacheStats: run.cacheStats,
		} satisfies OrthologuesCompleted
	})
}
