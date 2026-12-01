/**
 * Plumbing shared by the gene tools: the ID input modes, output and run parameters, path
 * resolution, progress updates, the stopped-run output, and the `genes` namespace.
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { AgentToolResult, AgentToolUpdateCallback, ToolAnnotations, ToolNamespace } from '@earendil-works/pi-coding-agent'
import { Type, type Static, type TSchema } from 'typebox'
import { Value } from 'typebox/value'

import { extractColumn } from '../csv.ts'
import type { RunOptions, RunStopped } from '../pipeline/run.ts'
import { sidecarPath } from '../output.ts'

export const MAX_IDS = 5_000
export const DEFAULT_DEADLINE_MINUTES = 30

export function defaultCacheDir(): string {
	return join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'pi-gene-annotation')
}

export const GENES_NAMESPACE: ToolNamespace = {
	name: 'genes',
	description: 'Ensembl gene annotation and orthologue mapping, with per-source provenance.',
	instructions: [
		'annotate_gene_ids maps Ensembl gene IDs to species-verified symbols (NCBI Gene > Ensembl > UniProt); map_gene_orthologues maps IDs across species via Ensembl Compara. Annotation never substitutes orthologue names.',
		'Both write a mapping CSV plus a .provenance.json sidecar to output_csv and return a summary object; check result.completed. completed: false means the deadline expired, nothing was written, and re-running the same call resumes from the response cache.',
		'Pass return_rows: true to get a compact per-row projection in result.mappings for chaining (for example, map orthologues of genes with mapping_status "named_pig_gene"). The full evidence stays in the CSV.',
		'A blank gene_symbol is evidence, not a gap to fill: read mapping_status and the review flags. Never treat lookup_failed, unresolved_sources_failed or query_failed as absence.',
		'Requests are rate-limited per service across all calls in this process, so parallel calls do not run faster; prefer one call with all IDs over many small calls.',
	].join('\n'),
}

/** Network access, and output files that overwrite=true may replace. */
export const GENE_TOOL_ANNOTATIONS: ToolAnnotations = {
	readOnlyHint: false,
	destructiveHint: true,
	idempotentHint: false,
	openWorldHint: true,
}

export const RUN_PARAMS = {
	ids: Type.Optional(Type.Array(Type.String(), {
		description: 'Ensembl gene IDs, e.g. ["ENSSSCG00000014540"]. Version suffixes are tolerated and kept in output. Alternative to csv_path.',
	})),
	csv_path: Type.Optional(Type.String({ description: 'CSV file holding the IDs (relative to the working directory). Alternative to ids.' })),
	id_column: Type.Optional(Type.String({ description: 'Column of csv_path holding the IDs. Required with csv_path.' })),
	output_csv: Type.String({ description: 'Destination of the mapping CSV; a .provenance.json sidecar is written next to it.' }),
	overwrite: Type.Optional(Type.Boolean({ description: 'Replace an existing output CSV and sidecar. Default false.' })),
	return_rows: Type.Optional(Type.Boolean({ description: 'Also return a compact per-row projection as mappings. Default false; the CSV always has the full evidence.' })),
	cache_dir: Type.Optional(Type.String({ description: 'Response cache directory. Default ~/.cache/pi-gene-annotation.' })),
	deadline_minutes: Type.Optional(Type.Number({
		exclusiveMinimum: 0,
		description: `Wall-clock budget. On expiry nothing is written and a re-run resumes from cache. Default ${DEFAULT_DEADLINE_MINUTES}.`,
	})),
}

const RUN_PARAMS_SCHEMA = Type.Object(RUN_PARAMS)
/** The run parameters; each tool's own parameters extend them. */
type RunParams = Static<typeof RUN_PARAMS_SCHEMA>

/** Models sometimes prefix paths with @, as in file mentions. */
export function resolvePath(cwd: string, path: string): string {
	const clean = path.startsWith('@') ? path.slice(1) : path
	return isAbsolute(clean) ? clean : resolve(cwd, clean)
}

export interface IdInput {
	ids: string[]
	/** For summaries, e.g. "384 IDs from /data/ids.csv (column 'ensembl_id')" */
	description: string
}

/** Exactly one input mode: `ids`, or `csv_path` with `id_column`. */
export async function readIds(params: RunParams, cwd: string): Promise<IdInput> {
	const hasIds = (params.ids?.length ?? 0) > 0
	const hasCsv = Boolean(params.csv_path)
	if (hasIds === hasCsv) throw new Error("Provide exactly one input mode: 'ids' (array of Ensembl gene IDs) or 'csv_path' + 'id_column'.")

	let input: IdInput
	if (hasIds) {
		const ids = params.ids!.map((id) => id.trim()).filter(Boolean)
		input = { ids, description: `${ids.length} IDs passed directly` }
	} else {
		if (!params.id_column) throw new Error("'id_column' is required when 'csv_path' is used.")
		const path = resolvePath(cwd, params.csv_path!)
		let text: string
		try {
			text = await readFile(path, 'utf8')
		} catch (err) {
			throw new Error(`Cannot read csv_path ${path}: ${err instanceof Error ? err.message : String(err)}`)
		}
		const { values } = extractColumn(text, params.id_column)
		input = { ids: values, description: `${values.length} IDs from ${path} (column '${params.id_column}')` }
	}
	if (input.ids.length === 0) throw new Error('No IDs given.')
	if (input.ids.length > MAX_IDS) throw new Error(`${input.ids.length} IDs exceeds the maximum of ${MAX_IDS} per call.`)
	return input
}

export function runOptions(
	params: RunParams,
	cwd: string,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<unknown> | undefined,
	label: string,
): RunOptions {
	return {
		outputCsv: resolvePath(cwd, params.output_csv),
		overwrite: params.overwrite === true,
		cacheDir: params.cache_dir ? resolvePath(cwd, params.cache_dir) : defaultCacheDir(),
		deadlineMinutes: params.deadline_minutes ?? DEFAULT_DEADLINE_MINUTES,
		cwd,
		signal,
		onProgress: onUpdate
			? ({ stage, processed, total }) => {
					const count = processed > 0 ? ` (${processed}/${total} genes)` : ''
					onUpdate({ content: [{ type: 'text', text: `${label}: ${stage}${count}` }], details: undefined })
				}
			: undefined,
	}
}

export const OUTPUT_FILES = {
	output_csv: Type.String({ description: 'Absolute path of the mapping CSV.' }),
	provenance_json: Type.String({ description: 'Absolute path of the provenance sidecar (completion marker).' }),
}

const OUTPUT_FILES_SCHEMA = Type.Object(OUTPUT_FILES)

export function outputFiles(outputCsv: string): Static<typeof OUTPUT_FILES_SCHEMA> {
	return { output_csv: outputCsv, provenance_json: sidecarPath(outputCsv) }
}

export const CACHE_OUTPUT = Type.Object({
	dir: Type.String(),
	reused: Type.Integer({ minimum: 0, description: 'Responses replayed from cache.' }),
	fetched: Type.Integer({ minimum: 0, description: 'Responses fetched fresh.' }),
}, { additionalProperties: false })

export const STOPPED_OUTPUT = Type.Object({
	completed: Type.Literal(false),
	stage: Type.String({ description: 'Stage running when the deadline expired.' }),
	processed_ids: Type.Integer({ minimum: 0 }),
	total_ids: Type.Integer({ minimum: 0 }),
	remaining_sample: Type.Array(Type.String(), { description: 'Up to 20 unprocessed gene IDs.' }),
	deadline_minutes: Type.Number(),
	cache_dir: Type.String({ description: 'Re-running the same call reuses the responses cached here.' }),
}, { additionalProperties: false, description: 'The deadline expired: nothing was written.' })

export function stoppedResult(stopped: RunStopped, cacheDir: string, input: IdInput, outputCsv: string) {
	const data: Static<typeof STOPPED_OUTPUT> = {
		completed: false,
		stage: stopped.stage,
		processed_ids: stopped.processedIds,
		total_ids: stopped.totalIds,
		remaining_sample: stopped.remainingSample,
		deadline_minutes: stopped.deadlineMinutes,
		cache_dir: cacheDir,
	}
	const text = [
		`PARTIAL: the deadline (${stopped.deadlineMinutes} min) expired during '${stopped.stage}'; nothing was written to ${outputCsv}.`,
		`Evidence completed for ${stopped.processedIds}/${stopped.totalIds} genes; input was ${input.description}.`,
		`Not yet processed (first ${stopped.remainingSample.length}): ${stopped.remainingSample.join(', ') || '(none listed)'}.`,
		`Re-run the same request to resume: cached responses in ${cacheDir} are reused automatically.`,
	].join('\n')
	return { text, data }
}

export function formatCounts(counts: Record<string, number | undefined>): string {
	return Object.entries(counts)
		.filter((entry): entry is [string, number] => entry[1] !== undefined)
		.sort((a, b) => b[1] - a[1])
		.map(([status, count]) => `${status} ${count}`)
		.join(', ')
}

/** Model-facing text plus validated structured content (scripts receive the latter). */
export function toolResult<T extends TSchema>(schema: T, text: string, data: Static<T>): AgentToolResult<unknown> {
	// JSON round-trip drops undefined optionals so the value matches the strict schema.
	const structuredContent = JSON.parse(JSON.stringify(data)) as AgentToolResult<unknown>['structuredContent']
	if (!Value.Check(schema, structuredContent)) {
		const [first] = Value.Errors(schema, structuredContent)
		throw new Error(`Tool output does not match its schema: ${first ? `${first.instancePath} ${first.message}` : 'unknown error'}`)
	}
	return { content: [{ type: 'text' as const, text }], details: undefined, structuredContent }
}
