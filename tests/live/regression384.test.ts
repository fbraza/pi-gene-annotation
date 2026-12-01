/**
 * Live regression against the validated baseline: 384 pig consensus-HVG Ensembl IDs annotated by the
 * prototype workflow (Ensembl release 116). Needs network: `npm run test:live`. A cold run takes
 * minutes; warm runs take seconds through the default response cache.
 *
 * Legitimate database drift (for example a new Ensembl release renaming a gene) fails this test:
 * investigate the reported differences, then re-baseline the fixture with newly validated results.
 *
 * Re-baselined 2026-12-01 (UniProt drift, review flags only; the Amp implementation gives the same
 * result on the same responses): ENSSSCG00000017164 (TIMP2) and ENSSSCG00000003090 (NECTIN2) no
 * longer need review because the UniProt entries listing a second alias are now inactive;
 * ENSSSCG00000012101 needs review because UniProt now names it ANOS1 while NCBI says LOC100154011.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { parseCsv } from '../../src/csv.ts'
import { annotateGenes } from '../../src/pipeline/annotate.ts'
import { SPECIES } from '../../src/species.ts'
import { defaultCacheDir } from '../../src/tools/common.ts'

const BASELINE_RELEASE = '116'
/**
 * The prototype's run had failed REST xrefs and no BioMart row for this gene
 * (reference_without_gene_symbol); successful live xrefs show no EntrezGene/UniProt references, so
 * unnamed_ensembl_gene_model is the evidence-based status. Either is acceptable.
 */
const STATUS_EXCEPTIONS = new Set(['ENSSSCG00000034087'])
const COMPARED = ['gene_symbol', 'symbol_source', 'symbol_review_required', 'mapping_status'] as const

test('the 384-gene baseline reproduces gene symbols, sources, review flags, and statuses', { timeout: 30 * 60_000 }, async (t) => {
	const [header = [], ...records] = parseCsv(await readFile(new URL('../fixtures/regression384_release116.csv', import.meta.url), 'utf8'))
	const expected = records.map((record) => Object.fromEntries(header.map((column, i) => [column, record[i] ?? ''])))
	const dir = await mkdtemp(join(tmpdir(), 'pi-gene-annotation-live-'))
	t.after(() => rm(dir, { recursive: true, force: true }))

	const result = await annotateGenes(expected.map((row) => row.ensembl_id!), SPECIES.sus_scrofa!, {
		outputCsv: join(dir, 'regression.csv'),
		overwrite: false,
		cacheDir: defaultCacheDir(),
		deadlineMinutes: 30,
		cwd: dir,
	})
	assert.ok(result.completed, `stopped at '${result.completed ? '' : result.stage}'; re-run to resume from cache`)
	if (result.ensemblRelease !== BASELINE_RELEASE) {
		t.diagnostic(`Ensembl release ${result.ensemblRelease} differs from the baseline ${BASELINE_RELEASE}: differences may be legitimate drift`)
	}
	assert.deepEqual(result.rows.map((row) => row.ensembl_id), expected.map((row) => row.ensembl_id), 'row count and input order')

	const differences: string[] = []
	result.rows.forEach((row, i) => {
		for (const column of COMPARED) {
			if (column === 'mapping_status' && STATUS_EXCEPTIONS.has(row.ensembl_id)) continue
			if (row[column] !== expected[i]![column]) differences.push(`${row.ensembl_id} ${column}: '${expected[i]![column]}' -> '${row[column]}'`)
		}
	})
	assert.deepEqual(differences, [])
})
