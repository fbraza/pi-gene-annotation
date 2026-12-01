/**
 * Live 384-gene regression against the validated baseline.
 *
 * Runs the full annotation pipeline (real Ensembl/NCBI/UniProt/BioMart, via
 * the default response cache — a cold run takes a few minutes, a warm run
 * seconds) on the bundled consensus-HVG fixture and compares every row with
 * the validated prototype mapping (Ensembl release 116).
 *
 * Hard assertions: row count, input order, gene symbols, symbol sources,
 * review flags, and statuses (except the documented evidence-dependent
 * exception). Legitimate database drift (e.g. a new Ensembl release renaming a
 * gene) will fail this test: investigate the printed diffs, then re-baseline
 * the fixture with the new validated results.
 *
 * Run from the plugin directory: node tests/regression384.ts   (network required)
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const here = import.meta.dirname
const { annotate } = await import('../lib/annotate.ts')
const { resolveSpecies } = await import('../lib/species.ts')
const { extractColumn } = await import('../lib/csv.ts')

const baseline = JSON.parse(await readFile(join(here, 'fixtures/expected_384_release116.json'), 'utf8')) as {
	ensemblRelease: string
	statusExceptions: Record<string, string>
	rows: Array<{ id: string; symbol: string; source: string; status: string; review: string }>
}
const expectedByid = new Map(baseline.rows.map((r) => [r.id, r]))

const idsText = await readFile(join(here, 'fixtures/consensus_hvg_ensembl_ids_384.csv'), 'utf8')
const ids = extractColumn(idsText, 'ensembl_id').values

const outputCsv = join(here, '..', '.regression384.tmp.csv')
const cacheDir = join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'amp', 'plugins', 'gene-annotation')

console.log(`Annotating ${ids.length} IDs (Sus scrofa; baseline release ${baseline.ensemblRelease}; cache ${cacheDir}) ...`)
const result = await annotate({
	ids,
	species: resolveSpecies('sus_scrofa'),
	outputCsv,
	overwrite: true,
	cacheDir,
	deadlineMinutes: 30,
})
if (!result.completed) {
	console.error(`PARTIAL at stage '${result.stage}' (${result.processedIds}/${result.totalIds}); nothing written. Re-run to resume.`)
	process.exit(1)
}
console.log(`Completed against Ensembl release ${result.ensemblRelease}: ${Object.entries(result.counts).map(([k, v]) => `${k} ${v}`).join(', ')}`)

let failed = 0
const report = (name: string, ok: boolean, detail: string): void => {
	if (ok) console.log(`ok   ${name}`)
	else {
		failed++
		console.log(`FAIL ${name}: ${detail}`)
	}
}

report('row count and input order', result.rows.length === 384 && result.rows.every((r, i) => r.ensembl_id === ids[i]), `got ${result.rows.length} rows`)

const symbolDiffs: string[] = []
const sourceDiffs: string[] = []
const reviewDiffs: string[] = []
const statusDiffs: string[] = []
for (const row of result.rows) {
	const expected = expectedByid.get(row.ensembl_id)
	assert(expected, `unexpected id ${row.ensembl_id}`)
	if (row.gene_symbol !== expected.symbol) symbolDiffs.push(`${row.ensembl_id}: '${expected.symbol}' -> '${row.gene_symbol}'`)
	if (row.symbol_source !== expected.source) sourceDiffs.push(`${row.ensembl_id}: '${expected.source}' -> '${row.symbol_source}'`)
	if (row.symbol_review_required !== expected.review) reviewDiffs.push(`${row.ensembl_id}: ${expected.review} -> ${row.symbol_review_required}`)
	if (row.mapping_status !== expected.status && !(row.ensembl_id in baseline.statusExceptions)) {
		statusDiffs.push(`${row.ensembl_id}: ${expected.status} -> ${row.mapping_status}`)
	}
}

report(`gene symbols identical (384/384)`, symbolDiffs.length === 0, symbolDiffs.slice(0, 10).join('; '))
report(`symbol sources identical`, sourceDiffs.length === 0, sourceDiffs.slice(0, 10).join('; '))
report(`review flags identical`, reviewDiffs.length === 0, reviewDiffs.slice(0, 10).join('; '))
report(`statuses identical (except documented exceptions: ${Object.keys(baseline.statusExceptions).join(', ')})`, statusDiffs.length === 0, statusDiffs.slice(0, 10).join('; '))

if (result.ensemblRelease !== baseline.ensemblRelease) {
	console.log(`note: current Ensembl release ${result.ensemblRelease} differs from baseline ${baseline.ensemblRelease}; diffs above may be legitimate database drift — re-baseline after investigating`)
}

const { rm } = await import('node:fs/promises')
await rm(outputCsv, { force: true })
await rm(`${outputCsv}.provenance.json`, { force: true })

console.log(failed === 0 ? '\nREGRESSION PASSED' : `\n${failed} REGRESSION CHECK(S) FAILED`)
process.exit(failed === 0 ? 0 : 1)
