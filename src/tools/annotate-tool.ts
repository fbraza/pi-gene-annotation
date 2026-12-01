import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type, type Static } from 'typebox'

import { annotateGenes, type AnnotationCompleted } from '../pipeline/annotate.ts'
import { MAPPING_STATUSES } from '../pipeline/policy.ts'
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
	species: Type.Optional(Type.String({ description: "Species key; currently 'sus_scrofa' (default)." })),
})

const STATUS = Type.Enum(MAPPING_STATUSES)

const COMPLETED_OUTPUT = Type.Object({
	completed: Type.Literal(true),
	species: Type.String(),
	ensembl_release: Type.String(),
	rows: Type.Integer({ minimum: 0, description: 'One per input occurrence, in input order.' }),
	counts: Type.Partial(Type.Record(STATUS, Type.Integer({ minimum: 0 })), { description: 'Rows per mapping_status.' }),
	symbol_review_required: Type.Integer({ minimum: 0 }),
	symbol_evidence_incomplete: Type.Integer({ minimum: 0 }),
	...OUTPUT_FILES,
	cache: CACHE_OUTPUT,
	mappings: Type.Optional(Type.Array(Type.Object({
		ensembl_id: Type.String(),
		mapping_status: STATUS,
		gene_symbol: Type.String({ description: 'Blank when no single symbol is supported; see mapping_status.' }),
		symbol_source: Type.String(),
		symbol_review_required: Type.Boolean(),
		symbol_evidence_incomplete: Type.Boolean(),
	}, { additionalProperties: false }), { description: 'Present when return_rows is true.' })),
}, { additionalProperties: false })

const OUTPUT = Type.Union([COMPLETED_OUTPUT, STOPPED_OUTPUT])

function completedResult(result: AnnotationCompleted, input: IdInput, outputCsv: string, speciesLabel: string, returnRows: boolean) {
	const data: Static<typeof COMPLETED_OUTPUT> = {
		completed: true,
		species: speciesLabel,
		ensembl_release: result.ensemblRelease,
		rows: result.rows.length,
		counts: result.counts,
		symbol_review_required: result.reviewCount,
		symbol_evidence_incomplete: result.evidenceIncompleteCount,
		...outputFiles(outputCsv),
		cache: { dir: result.cacheStats.dir, reused: result.cacheStats.hits, fetched: result.cacheStats.writes },
		mappings: returnRows
			? result.rows.map((row) => ({
					ensembl_id: row.ensembl_id,
					mapping_status: row.mapping_status as (typeof MAPPING_STATUSES)[number],
					gene_symbol: row.gene_symbol,
					symbol_source: row.symbol_source,
					symbol_review_required: row.symbol_review_required === 'yes',
					symbol_evidence_incomplete: row.symbol_evidence_incomplete === 'yes',
				}))
			: undefined,
	}
	const lines = [
		`Annotated ${data.rows} rows for ${speciesLabel} (Ensembl release ${data.ensembl_release}); input: ${input.description}.`,
		`Mapping statuses: ${formatCounts(result.counts)}.`,
		`symbol_review_required: ${data.symbol_review_required} row(s). symbol_evidence_incomplete: ${data.symbol_evidence_incomplete} row(s).`,
		`Output: ${data.output_csv} (+ ${data.provenance_json}). Cache: ${data.cache.reused} reused, ${data.cache.fetched} fetched fresh.`,
	]
	const failed = result.counts.lookup_failed ?? 0
	if (failed > 0) lines.push(`${failed} row(s) had failed gene-model lookups (lookup_failed); re-run to retry them.`)
	if (data.mappings) lines.push('', `mappings: ${JSON.stringify(data.mappings)}`)
	return { text: lines.join('\n'), data }
}

export const annotateGeneIdsTool = defineTool({
	name: 'annotate_gene_ids',
	label: 'Annotate gene IDs',
	description: [
		'Map Ensembl gene IDs to species-verified gene symbols with supporting evidence (currently Sus scrofa / pig).',
		'Queries Ensembl REST, NCBI Gene and UniProt (BioMart when Ensembl cross-references fail), asserts the species of every reference, and never substitutes orthologue names.',
		'Symbol chain NCBI Gene > Ensembl > UniProt; conflicting candidates leave the symbol blank with multiple_symbols_review, and a symbol taken after a higher source failed is flagged symbol_evidence_incomplete.',
		'Writes a mapping CSV (one row per input ID, input order and versions preserved) plus a .provenance.json sidecar, and returns status counts, not the mapping (return_rows adds a compact projection).',
		'Existing outputs are kept unless overwrite=true. Responses are cached, so a run stopped by its deadline (nothing written) resumes when re-run.',
	].join(' '),
	parameters: PARAMS,
	outputSchema: OUTPUT,
	namespace: GENES_NAMESPACE,
	annotations: GENE_TOOL_ANNOTATIONS,
	async execute(_toolCallId, params, signal, onUpdate, ctx) {
		const input = await readIds(params, ctx.cwd)
		const species = resolveSpecies(params.species, 'annotation', 'sus_scrofa')
		assertSpeciesIds(input.ids, species)
		const options = runOptions(params, ctx.cwd, signal, onUpdate, 'Annotating gene IDs')
		const result = await annotateGenes(input.ids, species, options)
		const { text, data } = result.completed
			? completedResult(result, input, options.outputCsv, species.label, params.return_rows === true)
			: stoppedResult(result, options.cacheDir, input, options.outputCsv)
		return toolResult(OUTPUT, text, data)
	},
})
