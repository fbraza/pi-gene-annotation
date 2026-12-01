/**
 * Parent runner for the map_gene_orthologues failure-injection scenarios.
 * Each scenario runs in a fresh child process (env overrides are read at
 * module load) against a per-run temp directory.
 * Run from the plugin directory: node tests/ortho-runner.ts
 */

import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ResponseCache } from '../lib/cache.ts'
import { buildOrthoQuery, ORTHO_SPECIES } from '../lib/orthologues.ts'

const testDir = await mkdtemp(join(tmpdir(), 'gene-orthologues-tests-'))
const integration = join(import.meta.dirname, 'ortho-integration.ts')

const checks: Array<{ name: string; fn: () => Promise<void> | void }> = []
function check(name: string, fn: () => Promise<void> | void): void {
	checks.push({ name, fn })
}

function run(scenario: string, ...extra: string[]): any {
	return runWithEnv(scenario, {}, ...extra)
}

function runWithEnv(scenario: string, extraEnv: Record<string, string>, ...extra: string[]): any {
	const res = spawnSync('node', [integration, scenario, ...extra], {
		encoding: 'utf8',
		timeout: 45_000,
		env: { ...process.env, GENE_ANNOTATION_TEST_DIR: testDir, ...extraEnv },
	})
	const lastLine = (res.stdout ?? '').trim().split('\n').pop() ?? ''
	try {
		return JSON.parse(lastLine)
	} catch {
		throw new Error(`scenario ${scenario} produced no result envelope (status ${res.status}): ${((res.stderr || res.stdout) || '').slice(-800)}`)
	}
}

/** Write a cache entry file directly, simulating state left by an older run. */
async function seedCacheEntry(cacheDir: string, source: string, entry: Record<string, unknown>): Promise<void> {
	await mkdir(join(cacheDir, source), { recursive: true })
	await writeFile(join(cacheDir, source, `${entry.key}.json`), JSON.stringify(entry), 'utf8')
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
check('happy: one-to-many preserved, empty recognized, unknown distinguished', () => {
	assert.equal(happy.completed, true)
	assert.deepEqual(happy.counts, { orthologue_found: 2, no_orthologue_returned: 1, unrecognized_id: 1 })
	assert.equal(happy.release, '116')
})
check('happy: both MT2B rows carry type, confidence, identity', () => {
	const mt2b = happy.rows.filter((r: any) => r.input === 'ENSSSCG00000030300')
	assert.equal(mt2b.length, 2)
	assert.ok(mt2b.every((r: any) => r.status === 'orthologue_found'))
	const mt2a = mt2b.find((r: any) => r.target === 'ENSG00000125148')
	assert.equal(mt2a.targetSymbol, 'MT2A')
	assert.equal(mt2a.type, 'ortholog_one2many')
	assert.equal(mt2a.confidence, '1')
})
check('happy: published CSV reopens with all rows + header, sidecar matches inputs', async () => {
	const csv = await readFile(happy.outputCsv, 'utf8')
	const lines = csv.trimEnd().split('\n')
	assert.equal(lines.length, 5) // header + 4 rows
	assert.match(lines[0], /^input_gene_id,mapping_status,source_gene_id/)
	const sidecar = JSON.parse(await readFile(`${happy.outputCsv}.provenance.json`, 'utf8')) as any
	assert.equal(sidecar.tool, 'map_gene_orthologues')
	assert.equal(sidecar.ensemblRelease, '116')
	assert.equal(sidecar.target.biomartDataset, 'hsapiens_gene_ensembl')
	assert.deepEqual(sidecar.counts, happy.counts)
})

// --- poisoned cache: a stale Query ERROR entry must not replay ------------
check('poison-recovery: seeded Query ERROR cache entry is treated as a miss, fresh fetch wins', async () => {
	const port = 19911
	const base = `http://127.0.0.1:${port}`
	const cacheDir = join(testDir, 'ortho-cache-poison-recovery')
	const xml = buildOrthoQuery(ORTHO_SPECIES.sus_scrofa, ORTHO_SPECIES.hsapiens, ['ENSSSCG00000030300', 'ENSSSCG00000000104', 'ENSSSCG99999999999'])
	const url = `${base}/biomart/martservice`
	const body = `query=${encodeURIComponent(xml)}`
	const key = ResponseCache.keyOf({ source: 'biomart', method: 'POST', url, body, release: '116' })
	await seedCacheEntry(cacheDir, 'biomart', {
		key, source: 'biomart', method: 'POST', url, body,
		status: 200, contentType: 'text/plain', retrievedUtc: new Date().toISOString(),
		release: '116', linkNext: null, responseBody: 'Query ERROR: caught exception: stale poison',
	})
	const res: any = runWithEnv('poison-recovery', { GENE_ANNOTATION_TEST_PORT: String(port), GENE_ANNOTATION_KEEP_CACHE: '1' })
	assert.equal(res.completed, true)
	assert.deepEqual(res.counts, { orthologue_found: 2, no_orthologue_returned: 1, unrecognized_id: 1 })
	// The poisoned entry was overwritten by the fresh valid response.
	const refreshed = JSON.parse(await readFile(join(cacheDir, 'biomart', `${key}.json`), 'utf8')) as { responseBody: string }
	assert.match(refreshed.responseBody, /\[success\]/)
})

// --- release rollover: stale /info/data cache must not pin 'current' -------
check('release-rollover: cached 116 does not shadow live 117 for current-release runs', async () => {
	const port = 19912
	const base = `http://127.0.0.1:${port}`
	const cacheDir = join(testDir, 'ortho-cache-release-rollover')
	const url = `${base}/info/data?content-type=application/json`
	const key = ResponseCache.keyOf({ source: 'ensembl', method: 'GET', url, release: null })
	await seedCacheEntry(cacheDir, 'ensembl', {
		key, source: 'ensembl', method: 'GET', url,
		status: 200, contentType: 'application/json', retrievedUtc: new Date().toISOString(),
		release: null, linkNext: null, responseBody: JSON.stringify({ release: 116 }),
	})
	const res: any = runWithEnv('release-rollover', { GENE_ANNOTATION_TEST_PORT: String(port), GENE_ANNOTATION_KEEP_CACHE: '1' })
	assert.equal(res.completed, true)
	assert.equal(res.release, '117')
})

// --- query error ------------------------------------------------------------
const queryError: any = run('query-error')
check('query-error: every row is query_failed, nothing invented', () => {
	assert.equal(queryError.completed, true)
	assert.deepEqual(queryError.counts, { query_failed: 3 })
	assert.ok(queryError.rows.every((r: any) => r.target === ''))
})

// --- overwrite --------------------------------------------------------------
check('overwrite: first write succeeds', () => {
	assert.equal(run('overwrite').completed, true)
})
check('overwrite: second run without overwrite refuses', async () => {
	assert.match(run('overwrite').error, /Refusing to overwrite/)
	assert.ok(await exists(join(testDir, 'ortho-overwrite.csv')))
})
check('overwrite: explicit overwrite replaces cleanly', () => {
	assert.equal(run('overwrite', '--overwrite').completed, true)
})

let failures = 0
for (const { name, fn } of checks) {
	try {
		await fn()
		console.log(`ok   ${name}`)
	} catch (err) {
		failures++
		console.log(`FAIL ${name}: ${err instanceof Error ? err.message : String(err)}`)
	}
}
if (failures > 0) {
	console.log(`${failures} failure(s)`)
	process.exit(1)
}
console.log('all ortho integration scenarios passed')
