/** The orthologue pipeline end to end, against fixture services. */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { mapOrthologues } from '../src/pipeline/orthologues.ts'
import { SPECIES } from '../src/species.ts'
import { COMPARA_BODY, DDX17, MT2B, UNKNOWN, comparaServices, mockFetch, readCsvRecords, scratchDir, testRun, tsv } from './helpers.ts'

const request = { ids: [`${MT2B}.3`, DDX17, UNKNOWN], source: SPECIES.sus_scrofa!, target: SPECIES.hsapiens! }

test('one-to-many relationships are kept verbatim, and recognized and unrecognized genes stay distinct', async (t) => {
	const dir = await scratchDir(t)
	mockFetch(t, comparaServices())
	const run = testRun(dir)
	const result = await mapOrthologues(request, run)
	assert.ok(result.completed)
	assert.deepEqual(result.counts, { orthologue_found: 2, no_orthologue_returned: 1, unrecognized_id: 1 })
	assert.deepEqual(result.rows.map((r) => [r.input_gene_id, r.mapping_status, r.target_gene_symbol, r.orthology_confidence]), [
		[`${MT2B}.3`, 'orthologue_found', 'MT1G', '0'],
		[`${MT2B}.3`, 'orthologue_found', 'MT2A', '1'],
		[DDX17, 'no_orthologue_returned', '', ''],
		[UNKNOWN, 'unrecognized_id', '', ''],
	])
	assert.equal(result.rows[2]!.source_gene_symbol, 'DDX17')
	assert.equal(result.biomartHost, 'https://useast.ensembl.org')

	assert.equal((await readCsvRecords(run.outputCsv)).length, 4)
	const sidecar = JSON.parse(readFileSync(`${run.outputCsv}.provenance.json`, 'utf8'))
	assert.deepEqual([sidecar.ensemblRelease, sidecar.releaseVerified, sidecar.source.key, sidecar.target.key], ['116', true, 'sus_scrofa', 'hsapiens'])
})

test('a failing BioMart host fails over to the next, and results never mix hosts', async (t) => {
	mockFetch(t, comparaServices((url) => (url.hostname === 'useast.ensembl.org' ? new Response('down', { status: 503 }) : tsv(COMPARA_BODY))))
	const result = await mapOrthologues(request, testRun(await scratchDir(t)))
	assert.ok(result.completed)
	assert.equal(result.biomartHost, 'https://www.ensembl.org')
	assert.ok(result.rows.every((r) => r.biomart_host === 'https://www.ensembl.org'))
})

test('when every host fails, every row is query_failed, never absence', async (t) => {
	mockFetch(t, comparaServices(() => tsv(['Query ERROR: caught exception: no dataset'])))
	const result = await mapOrthologues(request, testRun(await scratchDir(t)))
	assert.ok(result.completed)
	assert.deepEqual(result.counts, { query_failed: 3 })
	assert.equal(result.biomartHost, null)
	assert.match(result.rows[0]!.notes, /BioMart query failed after retries and host failover: BioMart query error/)
})

test('a pinned release is served from its verified archive host and attributed, not verified', async (t) => {
	const { requests } = mockFetch(t, comparaServices())
	const result = await mapOrthologues({ ...request, release: '116' }, testRun(await scratchDir(t)))
	assert.ok(result.completed)
	assert.equal(result.biomartHost, 'https://jun2026.archive.ensembl.org')
	assert.ok(requests.every((url) => url.pathname !== '/info/data'), 'a pinned release needs no live release lookup')
	await assert.rejects(mapOrthologues({ ...request, release: '99' }, testRun(await scratchDir(t))), /Unsupported ensembl_release '99'. Supported: current, 116/)
})
