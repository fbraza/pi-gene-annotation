/** The annotation pipeline end to end, against fixture services. */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'

import { annotateGenes, type AnnotationResult } from '../src/pipeline/annotate.ts'
import type { RunOptions } from '../src/pipeline/run.ts'
import { SPECIES } from '../src/species.ts'
import {
	BIOMART_HEADER, FTH1, MALAT1, UNKNOWN,
	geneModel, json, mockFetch, pigServices, readCsvRecords, scratchDir, stall, testRun, tsv,
	type PigServices,
} from './helpers.ts'

const pig = SPECIES.sus_scrofa!

async function annotate(t: test.TestContext, services: PigServices = {}, ids = [FTH1, MALAT1, UNKNOWN], options: Partial<RunOptions> = {}) {
	const dir = await scratchDir(t)
	mockFetch(t, pigServices(services))
	const run = testRun(dir, options)
	return { result: await annotateGenes(ids, pig, run), run }
}

function completed(result: AnnotationResult) {
	assert.ok(result.completed, JSON.stringify(result))
	return result
}

const row = (result: AnnotationResult, id: string) => completed(result).rows.find((r) => r.ensembl_id === id)!

test('names genes from NCBI with UniProt context, keeps input order and versions, and publishes the pair', async (t) => {
	const { result, run } = await annotate(t, {}, [`${FTH1}.5`, MALAT1, UNKNOWN, FTH1])
	const done = completed(result)
	assert.deepEqual(done.rows.map((r) => r.ensembl_id), [`${FTH1}.5`, MALAT1, UNKNOWN, FTH1])
	assert.deepEqual(done.counts, { named_pig_gene: 2, unnamed_ensembl_gene_model: 1, unknown_id: 1 })

	const fth1 = row(result, `${FTH1}.5`)
	assert.deepEqual([fth1.gene_symbol, fth1.symbol_source, fth1.ncbi_gene_ids], ['FTH1', 'NCBI Gene', '397030'])
	// Inactive UniProt entries are recorded and excluded; UniParc checksums never count.
	assert.equal(fth1.uniprot_inactive_accessions, 'A0A4X1VGP9')
	assert.match(fth1.notes, /Inactive UniProt references excluded from symbol assignment: A0A4X1VGP9/)
	assert.doesNotMatch(fth1.uniprot_accessions, /UPI/)

	const csv = await readCsvRecords(run.outputCsv)
	assert.deepEqual(csv.map((r) => r.mapping_status), done.rows.map((r) => r.mapping_status))
	const sidecar = JSON.parse(readFileSync(`${run.outputCsv}.provenance.json`, 'utf8'))
	assert.equal(sidecar.output.rows, 4)
	assert.match(sidecar.output.sha256, /^[0-9a-f]{64}$/)
	assert.ok(sidecar.responses.length > 0)
})

test('xrefs answered with HTML are a failure, recovered from BioMart, never empty evidence', async (t) => {
	const { result } = await annotate(t, { xrefs: () => new Response('<html>Service unavailable</html>') })
	const fth1 = row(result, FTH1)
	assert.deepEqual([fth1.mapping_status, fth1.gene_symbol, fth1.ncbi_gene_ids], ['named_pig_gene', 'FTH1', '397030'])
	assert.equal(fth1.xref_lookup_source, 'Ensembl BioMart sscrofa_gene_ensembl')
})

test('when xrefs and BioMart both fail, genes are unresolved, and the BioMart error is not cached', async (t) => {
	const dir = await scratchDir(t)
	let biomartHealthy = false
	mockFetch(t, pigServices({
		xrefs: () => json({ error: 'boom' }, 500),
		biomart: () => (biomartHealthy ? tsv([BIOMART_HEADER, `${FTH1}\tFTH1\tferritin\t397030\t\t`]) : tsv(['Query ERROR: caught exception: no dataset'])),
	}))
	const first = completed(await annotateGenes([FTH1, MALAT1], pig, testRun(dir)))
	assert.deepEqual(first.counts, { unresolved_sources_failed: 2 })
	assert.match(first.rows[0]!.notes, /External reference lookup failed/)

	// A re-run must query BioMart again instead of replaying the error from cache.
	biomartHealthy = true
	const second = completed(await annotateGenes([FTH1, MALAT1], pig, testRun(dir, { overwrite: true })))
	assert.equal(second.rows[0]!.gene_symbol, 'FTH1')
})

test('a failed NCBI lookup yields a tentative Ensembl symbol flagged symbol_evidence_incomplete', async (t) => {
	const { result } = await annotate(t, {
		lookup: (_url, init) => json(Object.fromEntries((JSON.parse(init.body).ids as string[]).map((id) => [id, id === FTH1 ? geneModel(id, { display_name: 'FTH1X' }) : null]))),
		ncbi: () => new Response('{"header":{"type":"esummary"},"result":{"uids":["397"],"3'),
	})
	const fth1 = row(result, FTH1)
	assert.deepEqual([fth1.gene_symbol, fth1.symbol_source, fth1.symbol_evidence_incomplete], ['FTH1X', 'Ensembl', 'yes'])
	assert.match(fth1.notes, /NCBI Gene lookup failed/)
})

test('the current release is re-observed every run, never replayed from cache', async (t) => {
	const dir = await scratchDir(t)
	let release = 116
	mockFetch(t, pigServices({ release: () => json({ releases: [release] }) }))
	assert.equal(completed(await annotateGenes([FTH1], pig, testRun(dir))).ensemblRelease, '116')
	release = 117
	const next = completed(await annotateGenes([FTH1], pig, testRun(dir, { overwrite: true })))
	assert.equal(next.ensemblRelease, '117')
	assert.equal(next.rows[0]!.ensembl_release, '117')
})

test('a failed lookup batch marks only its own genes lookup_failed', async (t) => {
	// 1,001 IDs make two lookup batches; the second (MALAT1 alone) fails.
	const filler = Array.from({ length: 999 }, (_, i) => `ENSSSCG${String(90_000_000_000 + i).padStart(11, '0')}`)
	const { result } = await annotate(t, {
		lookup: (url, init) => {
			const ids = JSON.parse(init.body).ids as string[]
			if (ids.includes(MALAT1)) return json({ error: 'overloaded' }, 503)
			return pigServices()(url, init)!
		},
	}, [FTH1, ...filler, MALAT1])
	const done = completed(result)
	assert.deepEqual(done.counts, { named_pig_gene: 1, unknown_id: 999, lookup_failed: 1 })
	assert.match(row(result, MALAT1).notes, /Ensembl gene lookup failed: HTTP 503/)
})

test('a run that reaches its deadline writes nothing and reports where it stopped', async (t) => {
	const { result, run } = await annotate(t, { xrefs: (_url, init) => stall(init.signal) }, [FTH1, MALAT1], { deadlineMinutes: 0 })
	assert.equal(result.completed, false)
	assert.deepEqual(result.completed ? null : [result.stage, result.processedIds, result.totalIds], ['ensembl cross-references', 0, 2])
	assert.equal(existsSync(run.outputCsv), false)
	assert.equal(existsSync(`${run.outputCsv}.provenance.json`), false)
})

test('a cancelled run rejects promptly and writes nothing', async (t) => {
	const controller = new AbortController()
	const dir = await scratchDir(t)
	mockFetch(t, pigServices({
		xrefs: (_url, init) => {
			setImmediate(() => controller.abort())
			return stall(init.signal)
		},
	}))
	const run = testRun(dir, { signal: controller.signal })
	await assert.rejects(annotateGenes([FTH1], pig, run), /Request aborted/)
	assert.equal(existsSync(run.outputCsv), false)
})

test('progress reports each stage and per-gene counts', async (t) => {
	const stages: string[] = []
	await annotate(t, {}, [FTH1, MALAT1], { onProgress: ({ stage, processed, total }) => stages.push(`${stage} ${processed}/${total}`) })
	assert.deepEqual(stages, [
		'ensembl release lookup 0/2',
		'ensembl gene lookup 0/2',
		'ensembl cross-references 0/2',
		'ensembl cross-references 2/2',
		'ncbi enrichment 2/2',
		'uniprot enrichment 2/2',
		'writing output 2/2',
	])
})
