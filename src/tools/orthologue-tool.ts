import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type, type Static } from 'typebox'

import { mapOrthologues, ORTHOLOGUE_STATUSES, type OrthologuesCompleted } from '../pipeline/orthologues.ts'
import { assertSpeciesIds, resolveSpecies } from '../species.ts'
import {
	CACHE_OUTPUT,
	GENE_TOOL_ANNOTATIONS,
	GENES_NAMESPACE,
	OUTPUT_FILES,
	RUN_PARAMS,
	STOPPED_OUTPUT,
	formatCounts,
	outputFiles,
	readIds,
	runOptions,
	stoppedResult,
	toolResult,
	type IdInput,
} from './common.ts'

const PARAMS = Type.Object({
	...RUN_PARAMS,
	source_species: Type.Optional(Type.String({ description: "Source species key: 'sus_scrofa' (default) or 'hsapiens'." })),
	target_species: Type.Optional(Type.String({ description: "Target species key: 'hsapiens' (default) or 'sus_scrofa'." })),
	ensembl_release: Type.Optional(Type.String({
		description: "'current' (default, observed from Ensembl during the run) or a pinned release with a verified archive host (currently '116').",
	})),
})

const STATUS = Type.Enum(ORTHOLOGUE_STATUSES)

const COMPLETED_OUTPUT = Type.Object({
	completed: Type.Literal(true),
	source_species: Type.String(),
	target_species: Type.String(),
	ensembl_release: Type.String(),
	biomart_host: Type.Union([Type.String(), Type.Null()], { description: 'Null when every host failed (all rows query_failed).' }),
	rows: Type.Integer({ minimum: 0, description: 'One per relationship; an ID with several orthologues has several rows.' }),
	counts: Type.Partial(Type.Record(STATUS, Type.Integer({ minimum: 0 })), { description: 'Rows per mapping_status.' }),
	...OUTPUT_FILES,
	cache: CACHE_OUTPUT,
	mappings: Type.Optional(Type.Array(Type.Object({
		input_gene_id: Type.String(),
		mapping_status: STATUS,
		target_gene_id: Type.String(),
		target_gene_symbol: Type.String(),
		orthology_type: Type.String(),
		orthology_confidence: Type.String(),
	}, { additionalProperties: false }), { description: 'Present when return_rows is true.' })),
}, { additionalProperties: false })

const OUTPUT = Type.Union([COMPLETED_OUTPUT, STOPPED_OUTPUT])

function completedResult(result: OrthologuesCompleted, input: IdInput, outputCsv: string, source: string, target: string, returnRows: boolean) {
	const data: Static<typeof COMPLETED_OUTPUT> = {
		completed: true,
		source_species: source,
		target_species: target,
		ensembl_release: result.release,
		biomart_host: result.biomartHost,
		rows: result.rows.length,
		counts: result.counts,
		...outputFiles(outputCsv),
		cache: { dir: result.cacheStats.dir, reused: result.cacheStats.hits, fetched: result.cacheStats.writes },
		mappings: returnRows
			? result.rows.map((row) => ({
					input_gene_id: row.input_gene_id,
					mapping_status: row.mapping_status as (typeof ORTHOLOGUE_STATUSES)[number],
					target_gene_id: row.target_gene_id,
					target_gene_symbol: row.target_gene_symbol,
					orthology_type: row.orthology_type,
					orthology_confidence: row.orthology_confidence,
				}))
			: undefined,
	}
	const lines = [
		`Mapped ${data.rows} row(s) ${source} -> ${target} (Ensembl release ${data.ensembl_release}, BioMart host ${data.biomart_host ?? 'none'}); input: ${input.description}.`,
		`Mapping statuses: ${formatCounts(result.counts)}.`,
		`Output: ${data.output_csv} (+ ${data.provenance_json}). Cache: ${data.cache.reused} reused, ${data.cache.fetched} fetched fresh.`,
	]
	const failed = result.counts.query_failed ?? 0
	if (failed > 0) lines.push(`${failed} row(s) had failed BioMart queries (query_failed); re-run to retry them.`)
	if (data.mappings) lines.push('', `mappings: ${JSON.stringify(data.mappings)}`)
	return { text: lines.join('\n'), data }
}

export const mapGeneOrthologuesTool = defineTool({
	name: 'map_gene_orthologues',
	label: 'Map gene orthologues',
	description: [
		'Map Ensembl gene IDs across species (pig <-> human) using Ensembl Compara orthologue relationships from BioMart.',
		'One row per relationship: one-to-many mappings are kept verbatim, never collapsed to a preferred orthologue; no filters are applied.',
		'Statuses: orthologue_found, no_orthologue_returned (gene recognized, none returned), unrecognized_id (no row for the ID), query_failed (service failure, never absence).',
		'Writes a mapping CSV plus a .provenance.json sidecar and returns status counts (return_rows adds a compact projection). Existing outputs are kept unless overwrite=true; a run stopped by its deadline writes nothing and resumes from cache.',
	].join(' '),
	parameters: PARAMS,
	outputSchema: OUTPUT,
	namespace: GENES_NAMESPACE,
	annotations: GENE_TOOL_ANNOTATIONS,
	async execute(_toolCallId, params, signal, onUpdate, ctx) {
		const input = await readIds(params, ctx.cwd)
		const source = resolveSpecies(params.source_species, 'orthologues', 'sus_scrofa', 'source_species')
		const target = resolveSpecies(params.target_species, 'orthologues', 'hsapiens', 'target_species')
		if (source.key === target.key) throw new Error(`Source and target species are both '${source.key}'; orthologue mapping needs two different species.`)
		assertSpeciesIds(input.ids, source)
		const options = runOptions(params, ctx.cwd, signal, onUpdate, 'Mapping gene orthologues')
		const result = await mapOrthologues({ ids: input.ids, source, target, release: params.ensembl_release }, options)
		const { text, data } = result.completed
			? completedResult(result, input, options.outputCsv, source.key, target.key, params.return_rows === true)
			: stoppedResult(result, options.cacheDir, input, options.outputCsv)
		return toolResult(OUTPUT, text, data)
	},
})
