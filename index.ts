/**
 * gene-annotation — Amp plugin exposing `annotate_gene_ids` and
 * `map_gene_orthologues`.
 *
 * annotate_gene_ids maps Ensembl gene IDs to species-verified gene symbols
 * (Sus scrofa first) with per-source provenance, conflict review flags, a
 * persistent response cache, and a mapping CSV + provenance sidecar.
 * map_gene_orthologues maps Ensembl gene IDs across species via Ensembl
 * BioMart (Compara) one-to-many orthologue relationships. Neither tool
 * substitutes orthologue names into same-species annotation. See README.md in
 * this directory for the full contracts, policies, and limitations.
 */

import type { PluginAPI } from '@ampcode/plugin'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { annotate, type AnnotatePartial, type AnnotateCompleted } from './lib/annotate.ts'
import { extractColumn } from './lib/csv.ts'
import { resolveSpecies } from './lib/species.ts'
import {
	mapOrthologues,
	resolveOrthoSpecies,
	type MapOrthoCompleted,
	type MapOrthoPartial,
} from './lib/orthologues.ts'

export const description =
	'Annotate gene IDs: maps Ensembl gene IDs to species-verified gene symbols (Sus scrofa/pig first) using Ensembl, NCBI Gene, and UniProt; map orthologues across species (pig/human) via Ensembl BioMart Compara, with per-source provenance, mapping CSVs plus provenance sidecars.'

const MAX_IDS = 5000
const DEFAULT_CACHE_DIR = join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'amp', 'plugins', 'gene-annotation')

interface ToolInput {
	ids?: unknown
	csv_path?: unknown
	id_column?: unknown
	species?: unknown
	output_csv?: unknown
	overwrite?: unknown
	cache_dir?: unknown
	deadline_minutes?: unknown
}

export default async function (amp: PluginAPI): Promise<void> {
	await amp.registerTool({
		name: 'annotate_gene_ids',
		title: 'Annotate gene IDs',
		transcriptGroup: { active: 'Annotating gene IDs', complete: 'Annotated gene IDs' },
		description: [
			'Map Ensembl gene IDs to species-verified gene symbols and supporting annotations for one species (currently Sus scrofa / pig, taxon 9823).',
			'Use when feature names are Ensembl IDs (e.g. ENSSSCG00000014540) and official symbols with evidence are needed.',
			'Queries Ensembl REST (gene models, cross-references), Ensembl BioMart (recovery when REST xrefs fail), NCBI Gene, and UniProt; asserts species/taxonomy before using any external reference; never substitutes orthologues from another species; never modifies source data files.',
			'Returns a mapping CSV (one row per input ID, input order and original IDs preserved) plus a .provenance.json sidecar with a per-response manifest; reports status counts, not the full mapping.',
			'Symbol chain: NCBI Gene > Ensembl display name > UniProt; blank symbol with multiple_symbols_review when candidates conflict; a failed higher-priority source yields a tentative lower-source symbol flagged symbol_evidence_incomplete.',
			'Existing output files are not overwritten unless overwrite=true. Responses are cached persistently (Ensembl keyed by release; NCBI/UniProt 24h) so interrupted runs resume; on deadline expiry (default 30 min) nothing is written.',
		].join(' '),
		inputSchema: {
			type: 'object',
			properties: {
				ids: {
					type: 'array',
					items: { type: 'string' },
					description: 'Ensembl gene IDs to annotate, e.g. ["ENSSSCG00000014540"]. Version suffixes (".5") are tolerated and preserved in output. Alternative to csv_path.',
				},
				csv_path: {
					type: 'string',
					description: 'Path to a CSV file containing the IDs (absolute path recommended; relative paths resolve against the Amp workspace directory). Alternative to ids.',
				},
				id_column: { type: 'string', description: 'Name of the column in csv_path that holds the IDs. Required with csv_path.' },
				species: { type: 'string', description: "Species key; currently 'sus_scrofa' (default). Unsupported keys are rejected." },
				output_csv: { type: 'string', description: 'Destination path for the mapping CSV (required). A .provenance.json sidecar is written next to it.' },
				overwrite: { type: 'boolean', description: 'Allow replacing an existing output CSV/sidecar. Default false.' },
				cache_dir: { type: 'string', description: `Override the response cache directory (default ${DEFAULT_CACHE_DIR}).` },
				deadline_minutes: { type: 'number', description: 'Internal wall-clock budget in minutes. On expiry nothing is written and a re-run resumes from cache. Default 30.' },
			},
			required: ['output_csv'],
		},
		execute: async (input: Record<string, unknown>) => {
			const p = input as ToolInput

			// Exactly one input mode.
			const hasIds = Array.isArray(p.ids) && p.ids.length > 0
			const hasCsv = typeof p.csv_path === 'string' && p.csv_path.length > 0
			if (hasIds === hasCsv) {
				throw new Error("Provide exactly one input mode: 'ids' (array of Ensembl gene IDs) or 'csv_path' + 'id_column'.")
			}

			let ids: string[]
			let inputDescription: string
			if (hasIds) {
				ids = (p.ids as unknown[]).map((v) => String(v).trim()).filter((v) => v.length > 0)
				inputDescription = `${ids.length} IDs passed directly`
			} else {
				const idColumn = typeof p.id_column === 'string' ? p.id_column : ''
				if (!idColumn) throw new Error("'id_column' is required when 'csv_path' is used.")
				const csvPath = resolvePath(String(p.csv_path))
				let text: string
				try {
					text = await readFile(csvPath, 'utf8')
				} catch (err) {
					throw new Error(`Cannot read csv_path ${csvPath}: ${err instanceof Error ? err.message : String(err)}`)
				}
				ids = extractColumn(text, idColumn).values
				inputDescription = `${ids.length} IDs from ${csvPath} (column '${idColumn}')`
			}
			if (ids.length === 0) throw new Error('No IDs to annotate.')
			if (ids.length > MAX_IDS) throw new Error(`${ids.length} IDs exceeds the maximum of ${MAX_IDS} per call.`)

			const species = resolveSpecies(typeof p.species === 'string' ? p.species : undefined)
			const invalid = ids.filter((id) => !species.idPattern.test(id))
			if (invalid.length > 0) {
				throw new Error(
					`${invalid.length} of ${ids.length} IDs do not match the ${species.label} Ensembl gene ID pattern (e.g. ENSSSCG00000014540): ${invalid.slice(0, 5).join(', ')}${invalid.length > 5 ? ', ...' : ''}`,
				)
			}

			if (typeof p.output_csv !== 'string' || p.output_csv.length === 0) throw new Error('output_csv is required.')
			const outputCsv = resolvePath(p.output_csv)
			const overwrite = p.overwrite === true
			const cacheDir = typeof p.cache_dir === 'string' && p.cache_dir.length > 0 ? resolvePath(p.cache_dir) : DEFAULT_CACHE_DIR
			const deadlineMinutes = typeof p.deadline_minutes === 'number' && p.deadline_minutes > 0 ? p.deadline_minutes : 30

			const result = await annotate({ ids, species, outputCsv, overwrite, cacheDir, deadlineMinutes })

			if (!result.completed) return formatPartial(result, inputDescription, outputCsv, cacheDir)
			return formatSummary(result, inputDescription, outputCsv, species.label)
		},
	})

	await amp.registerTool({
		name: 'map_gene_orthologues',
		title: 'Map gene orthologues',
		transcriptGroup: { active: 'Mapping gene orthologues', complete: 'Mapped gene orthologues' },
		description: [
			'Map Ensembl gene IDs across species via Ensembl BioMart (Ensembl Compara orthologue relationships), e.g. pig (Sus scrofa) to human.',
			'Use when human orthologues of non-human Ensembl IDs are needed. Queries BioMart directly over HTTPS; no R or biomaRt required on the plugin host. annotate_gene_ids never substitutes orthologues; this separate tool maps them explicitly.',
			'One output row per Compara relationship: one-to-many mappings are preserved verbatim, never collapsed to a preferred orthologue; no enrichment filters are applied; input order and original IDs are preserved. Returns original input IDs, source and target Ensembl IDs/symbols, orthology type, confidence, and sequence identity where available.',
			'Statuses distinguish orthologue_found, no_orthologue_returned (recognized gene, no orthologue returned), unrecognized_id (no row returned for the ID), and query_failed (service failure — never misread as absence).',
			'Existing output files are not overwritten unless overwrite=true. Responses are cached persistently (24h, release-keyed) so interrupted runs resume; on deadline expiry (default 30 min) nothing is written.',
		].join(' '),
		inputSchema: {
			type: 'object',
			properties: {
				ids: {
					type: 'array',
					items: { type: 'string' },
					description: 'Ensembl gene IDs to map, e.g. ["ENSSSCG00000030300"]. Version suffixes (".5") are tolerated and preserved in output. Alternative to csv_path.',
				},
				csv_path: {
					type: 'string',
					description: 'Path to a CSV file containing the IDs (absolute path recommended; relative paths resolve against the Amp workspace directory). Alternative to ids.',
				},
				id_column: { type: 'string', description: 'Name of the column in csv_path that holds the IDs. Required with csv_path.' },
				source_species: { type: 'string', description: "Source species key; currently 'sus_scrofa' (default) or 'hsapiens'. Unsupported keys are rejected." },
				target_species: { type: 'string', description: "Target species key; currently 'hsapiens' (default) or 'sus_scrofa'. Unsupported keys are rejected." },
				ensembl_release: { type: 'string', description: "Ensembl release: 'current' (default, observed from Ensembl REST during the run) or a pinned release with a verified archive host (currently '116')." },
				output_csv: { type: 'string', description: 'Destination path for the mapping CSV (required). A .provenance.json sidecar is written next to it.' },
				overwrite: { type: 'boolean', description: 'Allow replacing an existing output CSV/sidecar. Default false.' },
				cache_dir: { type: 'string', description: `Override the response cache directory (default ${DEFAULT_CACHE_DIR}).` },
				deadline_minutes: { type: 'number', description: 'Internal wall-clock budget in minutes. On expiry nothing is written and a re-run resumes from cache. Default 30.' },
			},
			required: ['output_csv'],
		},
		execute: async (input: Record<string, unknown>) => {
			const p = input as ToolInput & { source_species?: unknown; target_species?: unknown; ensembl_release?: unknown }

			// Exactly one input mode.
			const hasIds = Array.isArray(p.ids) && p.ids.length > 0
			const hasCsv = typeof p.csv_path === 'string' && p.csv_path.length > 0
			if (hasIds === hasCsv) {
				throw new Error("Provide exactly one input mode: 'ids' (array of Ensembl gene IDs) or 'csv_path' + 'id_column'.")
			}

			let ids: string[]
			let inputDescription: string
			if (hasIds) {
				ids = (p.ids as unknown[]).map((v) => String(v).trim()).filter((v) => v.length > 0)
				inputDescription = `${ids.length} IDs passed directly`
			} else {
				const idColumn = typeof p.id_column === 'string' ? p.id_column : ''
				if (!idColumn) throw new Error("'id_column' is required when 'csv_path' is used.")
				const csvPath = resolvePath(String(p.csv_path))
				let text: string
				try {
					text = await readFile(csvPath, 'utf8')
				} catch (err) {
					throw new Error(`Cannot read csv_path ${csvPath}: ${err instanceof Error ? err.message : String(err)}`)
				}
				ids = extractColumn(text, idColumn).values
				inputDescription = `${ids.length} IDs from ${csvPath} (column '${idColumn}')`
			}
			if (ids.length === 0) throw new Error('No IDs to map.')
			if (ids.length > MAX_IDS) throw new Error(`${ids.length} IDs exceeds the maximum of ${MAX_IDS} per call.`)

			const source = resolveOrthoSpecies(typeof p.source_species === 'string' ? p.source_species : undefined, 'source', 'sus_scrofa')
			const target = resolveOrthoSpecies(typeof p.target_species === 'string' ? p.target_species : undefined, 'target', 'hsapiens')
			if (source.key === target.key) throw new Error(`Source and target species are both '${source.key}'; orthologue mapping needs two different species.`)
			const invalid = ids.filter((id) => !source.idPattern.test(id))
			if (invalid.length > 0) {
				throw new Error(
					`${invalid.length} of ${ids.length} IDs do not match the ${source.label} Ensembl gene ID pattern (e.g. ${source.example}): ${invalid.slice(0, 5).join(', ')}${invalid.length > 5 ? ', ...' : ''}`,
				)
			}

			if (typeof p.output_csv !== 'string' || p.output_csv.length === 0) throw new Error('output_csv is required.')
			const outputCsv = resolvePath(p.output_csv)
			const overwrite = p.overwrite === true
			const cacheDir = typeof p.cache_dir === 'string' && p.cache_dir.length > 0 ? resolvePath(p.cache_dir) : DEFAULT_CACHE_DIR
			const deadlineMinutes = typeof p.deadline_minutes === 'number' && p.deadline_minutes > 0 ? p.deadline_minutes : 30
			const releaseParam = typeof p.ensembl_release === 'string' ? p.ensembl_release : undefined

			const result = await mapOrthologues({ ids, source, target, releaseParam, outputCsv, overwrite, cacheDir, deadlineMinutes })

			if (!result.completed) return formatPartial(result, inputDescription, outputCsv, cacheDir)
			return formatOrthoSummary(result, inputDescription, outputCsv)
		},
	})
}

function resolvePath(path: string): string {
	return isAbsolute(path) ? path : join(process.cwd(), path)
}

function formatSummary(result: AnnotateCompleted, inputDescription: string, outputCsv: string, speciesLabel: string): string {
	const statuses = Object.entries(result.counts)
		.sort((a, b) => b[1] - a[1])
		.map(([status, count]) => `${status} ${count}`)
		.join(', ')
	const cache = `cache: ${result.cacheStats.hits} reused, ${result.cacheStats.writes} fetched fresh`
	const failed = result.counts['lookup_failed'] ?? 0
	const lines = [
		`Annotated ${result.rows.length} rows for ${speciesLabel} (Ensembl release ${result.ensemblRelease}); input: ${inputDescription}.`,
		`Mapping statuses: ${statuses}.`,
		`symbol_review_required: ${result.reviewCount} row(s). symbol_evidence_incomplete: ${result.evidenceIncompleteCount} row(s).`,
		`Output: ${outputCsv} (+ ${outputCsv}.provenance.json). ${cache}.`,
	]
	if (failed > 0) lines.push(`${failed} row(s) had failed gene-model lookups (mapping_status lookup_failed) — re-run to retry them.`)
	return lines.join('\n')
}

function formatOrthoSummary(result: MapOrthoCompleted, inputDescription: string, outputCsv: string): string {
	const statuses = Object.entries(result.counts)
		.sort((a, b) => b[1] - a[1])
		.map(([status, count]) => `${status} ${count}`)
		.join(', ')
	const cache = `cache: ${result.cacheStats.hits} reused, ${result.cacheStats.writes} fetched fresh`
	const lines = [
		`Mapped ${result.rows.length} row(s) (Ensembl release ${result.release}, BioMart host ${result.biomartHost ?? 'none'}); input: ${inputDescription}.`,
		`Mapping statuses: ${statuses}.`,
		`Output: ${outputCsv} (+ ${outputCsv}.provenance.json). ${cache}.`,
	]
	const failed = result.counts['query_failed'] ?? 0
	if (failed > 0) lines.push(`${failed} row(s) had failed BioMart queries (mapping_status query_failed) — re-run to retry them.`)
	return lines.join('\n')
}

function formatPartial(result: AnnotatePartial | MapOrthoPartial, inputDescription: string, outputCsv: string, cacheDir: string): string {
	return [
		`PARTIAL — deadline (${result.deadlineMinutes} min) reached during '${result.stage}'; nothing was written to ${outputCsv}.`,
		`Evidence completed for ${result.processedIds}/${result.totalIds} genes; input was ${inputDescription}.`,
		`Not yet processed (first ${result.remainingSample.length}): ${result.remainingSample.join(', ') || '(none listed)'}.`,
		`Re-run the same request to resume: cached responses in ${cacheDir} are reused automatically.`,
	].join('\n')
}
