/**
 * Parent runner for the failure-injection scenarios. Each scenario runs in a
 * fresh child process (env overrides are read at module load) against a
 * per-run temp directory. Run from the plugin directory: node tests/runner.ts
 */

import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const testDir = await mkdtemp(join(tmpdir(), 'gene-annotation-tests-'))
const integration = join(import.meta.dirname, 'integration.ts')

const checks: Array<{ name: string; fn: () => Promise<void> | void }> = []
function check(name: string, fn: () => Promise<void> | void): void {
	checks.push({ name, fn })
}

function run(scenario: string, ...extra: string[]): any {
	const res = spawnSync('node', [integration, scenario, ...extra], {
		encoding: 'utf8',
		timeout: 45_000,
		env: { ...process.env, GENE_ANNOTATION_TEST_DIR: testDir },
	})
	const lastLine = (res.stdout ?? '').trim().split('\n').pop() ?? ''
	try {
		return JSON.parse(lastLine)
	} catch {
		throw new Error(`scenario ${scenario} produced no result envelope (status ${res.status}): ${((res.stderr || res.stdout) || '').slice(-800)}`)
	}
}

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path)
		return true
	} catch {
		return false
	}
}

// --- happy path -------------------------------------------------------------
const happy: any = run('happy')
check('happy: completes with expected statuses', () => {
	assert.equal(happy.completed, true)
	assert.deepEqual(happy.counts, { named_pig_gene: 1, unnamed_ensembl_gene_model: 1, unknown_id: 1 })
})
check('happy: FTH1 named from NCBI, inactive UniProt recorded and excluded, UniParc ignored', () => {
	const row = happy.rows.find((r: any) => r.id === 'ENSSSCG00000014540')
	assert.equal(row.symbol, 'FTH1')
	assert.equal(row.source, 'NCBI Gene')
	assert.equal(row.inactive, 'A0A4X1VGP9')
	assert.doesNotMatch(row.notes, /UPI/)
	assert.match(row.notes, /Inactive UniProt references excluded from symbol assignment: A0A4X1VGP9/)
})
check('happy: MALAT1-like unnamed model, unknown ID recognized', () => {
	assert.equal(happy.rows.find((r: any) => r.id === 'ENSSSCG00000048856').status, 'unnamed_ensembl_gene_model')
	assert.equal(happy.rows.find((r: any) => r.id === 'ENSSSCG99999999999').status, 'unknown_id')
})
check('happy: CSV + sidecar published and valid', async () => {
	const csv = await readFile(happy.outputCsv, 'utf8')
	assert.equal(csv.trimEnd().split('\n').length, 4)
	const sidecar = JSON.parse(await readFile(`${happy.outputCsv}.provenance.json`, 'utf8'))
	assert.equal(sidecar.completed, true)
	assert.equal(sidecar.output.rows, 3)
	assert.match(sidecar.output.sha256, /^[0-9a-f]{64}$/)
	assert.ok(Array.isArray(sidecar.responses) && sidecar.responses.length > 0)
})

// --- release reported as releases[] only ------------------------------------
const relList: any = run('release-list-only')
check('release-list-only: {"releases":[N]} without "release" still yields the current release', () => {
	assert.equal(relList.completed, true)
	const row = relList.rows.find((r: any) => r.id === 'ENSSSCG00000014540')
	assert.equal(row.status, 'named_pig_gene')
})

// --- BioMart recovery when REST xrefs return HTML ---------------------------
const recovery: any = run('biomart-recovery')
check('biomart-recovery: HTML xrefs do not become empty evidence; BioMart supplies refs', () => {
	assert.equal(recovery.completed, true)
	const row = recovery.rows.find((r: any) => r.id === 'ENSSSCG00000014540')
	assert.equal(row.status, 'named_pig_gene')
	assert.equal(row.symbol, 'FTH1')
	assert.equal(row.xrefSource, 'Ensembl BioMart sscrofa_gene_ensembl')
	assert.equal(row.ncbiIds, '397030')
})

// --- everything fails --------------------------------------------------------
const allFail: any = run('all-fail')
check('all-fail: unresolved_sources_failed instead of false unnamed statuses', () => {
	assert.equal(allFail.completed, true)
	for (const row of allFail.rows) {
		if (row.status === 'unknown_id') continue
		assert.equal(row.status, 'unresolved_sources_failed')
	}
	assert.match(allFail.rows.find((r: any) => r.id === 'ENSSSCG00000014540').notes, /External reference lookup failed/)
})

// --- NCBI returns truncated JSON ---------------------------------------------
const ncbiBad: any = run('ncbi-bad')
check('ncbi-bad: malformed esummary -> tentative Ensembl symbol flagged evidence_incomplete', () => {
	assert.equal(ncbiBad.completed, true)
	const row = ncbiBad.rows.find((r: any) => r.id === 'ENSSSCG00000014540')
	assert.equal(row.status, 'named_pig_gene')
	assert.equal(row.symbol, 'FTH1X')
	assert.equal(row.source, 'Ensembl')
	assert.equal(row.incomplete, 'yes')
	assert.match(row.notes, /NCBI Gene lookup failed/)
})

// --- deadline: nothing written ------------------------------------------------
const deadline: any = run('deadline')
check('deadline: partial result, no output files', async () => {
	assert.equal(deadline.completed, false)
	assert.equal(deadline.stage, 'ensembl cross-references')
	assert.equal(await exists(deadline.outputCsv), false)
	assert.equal(await exists(`${deadline.outputCsv}.provenance.json`), false)
})

// --- overwrite protection ------------------------------------------------------
check('overwrite: first write succeeds', () => {
	assert.equal(run('overwrite').completed, true)
})
check('overwrite: second run without overwrite refuses', () => {
	assert.match(run('overwrite').error, /Refusing to overwrite/)
})
check('overwrite: explicit overwrite replaces cleanly', () => {
	assert.equal(run('overwrite', '--overwrite').completed, true)
})

// -------------------------------------------------------------------------------
let failed = 0
for (const { name, fn } of checks) {
	try {
		await fn()
		console.log(`ok   ${name}`)
	} catch (err) {
		failed++
		console.log(`FAIL ${name}: ${err instanceof Error ? err.message : String(err)}`)
	}
}
await rm(testDir, { recursive: true, force: true })
console.log(failed === 0 ? '\nALL INTEGRATION CHECKS PASSED' : `\n${failed} CHECK(S) FAILED`)
process.exit(failed === 0 ? 0 : 1)
