/** The pi tools: input handling, structured outputs, and use from codemode in a real pi session. */

import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
	type AgentToolResult,
} from '@earendil-works/pi-coding-agent'

import geneAnnotationExtension from '../src/index.ts'
import { annotateGeneIdsTool } from '../src/tools/annotate-tool.ts'
import { mapGeneOrthologuesTool } from '../src/tools/orthologue-tool.ts'
import { COMPARA_BODY, FTH1, MALAT1, MT2B, mockFetch, pigServices, scratchDir, stall, tsv } from './helpers.ts'

/** Annotation and Compara fixtures behind one fetch mock. */
const services = pigServices({ biomart: () => tsv(COMPARA_BODY) })

function annotateDirect(params: Record<string, unknown>, cwd: string, signal?: AbortSignal): Promise<AgentToolResult<unknown>> {
	return annotateGeneIdsTool.execute('call', { output_csv: 'out.csv', cache_dir: 'cache', ...params } as never, signal, undefined, { cwd } as never)
}

test('annotate_gene_ids reads IDs from a CSV, resolves paths from the session cwd, and returns validated data', async (t) => {
	const cwd = await scratchDir(t)
	mockFetch(t, services)
	writeFileSync(join(cwd, 'ids.csv'), `gene\n${FTH1}.5\n${MALAT1}\n`)
	const result = await annotateDirect({ csv_path: 'ids.csv', id_column: 'gene', return_rows: true }, cwd)
	const data = result.structuredContent as Record<string, any>
	assert.equal(data.completed, true)
	assert.equal(data.output_csv, join(cwd, 'out.csv'))
	assert.ok(existsSync(data.provenance_json))
	assert.deepEqual(data.counts, { named_pig_gene: 1, unnamed_ensembl_gene_model: 1 })
	assert.deepEqual(data.mappings[0], {
		ensembl_id: `${FTH1}.5`, mapping_status: 'named_pig_gene', gene_symbol: 'FTH1', symbol_source: 'NCBI Gene',
		symbol_review_required: false, symbol_evidence_incomplete: false,
	})
	const text = result.content[0]!.type === 'text' ? result.content[0]!.text : ''
	assert.match(text, /Annotated 2 rows for Sus scrofa \(pig\) \(Ensembl release 116\); input: 2 IDs from .*ids\.csv \(column 'gene'\)/)
})

test('invalid inputs fail before any request', async (t) => {
	const cwd = await scratchDir(t)
	const { requests } = mockFetch(t, services)
	const map = (params: Record<string, unknown>) =>
		mapGeneOrthologuesTool.execute('call', { output_csv: 'o.csv', ...params } as never, undefined, undefined, { cwd } as never)
	await assert.rejects(annotateDirect({}, cwd), /exactly one input mode/)
	await assert.rejects(annotateDirect({ ids: [FTH1], csv_path: 'x.csv' }, cwd), /exactly one input mode/)
	await assert.rejects(annotateDirect({ csv_path: 'ids.csv' }, cwd), /'id_column' is required/)
	await assert.rejects(annotateDirect({ ids: ['ENSG00000139618'] }, cwd), /do not match the Sus scrofa \(pig\) Ensembl gene ID pattern/)
	await assert.rejects(annotateDirect({ ids: [FTH1], species: 'hsapiens' }, cwd), /Unsupported species 'hsapiens' for annotation/)
	await assert.rejects(map({ ids: [FTH1], target_species: 'sus_scrofa' }), /both 'sus_scrofa'/)
	assert.deepEqual(requests, [])
})

test('a run stopped by its deadline returns the stopped shape, not an error', async (t) => {
	const cwd = await scratchDir(t)
	mockFetch(t, pigServices({ xrefs: (_url, init) => stall(init.signal) }))
	const result = await annotateDirect({ ids: [FTH1], deadline_minutes: 0.001 }, cwd)
	const data = result.structuredContent as Record<string, any>
	assert.deepEqual([data.completed, data.stage, data.remaining_sample], [false, 'ensembl cross-references', [FTH1]])
	assert.equal(existsSync(join(cwd, 'out.csv')), false)
})

for (const mode of ['on', 'only'] as const) {
	test(`codemode (${mode}) scripts chain both tools through their structured results`, { timeout: 30_000 }, async (t) => {
		const cwd = await scratchDir(t)
		mockFetch(t, services)
		const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, defaultTools: ['+codemode'] })
		const resourceLoader = new DefaultResourceLoader({
			cwd, agentDir: cwd, settingsManager,
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
			extensionFactories: [geneAnnotationExtension, createCodemodeExtension({ mode, models: false })],
		})
		await resourceLoader.reload()
		assert.deepEqual(resourceLoader.getExtensions().errors, [])
		const manager = SessionManager.inMemory(cwd)
		const code = `
			const genes = await describeNamespace("genes")
			const annotation = await tools.annotate_gene_ids({ ids: ["${FTH1}", "${MALAT1}"], output_csv: "out/annotation.csv", cache_dir: "cache", return_rows: true })
			const named = annotation.mappings.filter(row => row.mapping_status === "named_pig_gene").map(row => row.ensembl_id)
			const orthologues = await tools.map_gene_orthologues({ ids: ["${MT2B}"], output_csv: "out/orthologues.csv", cache_dir: "cache", return_rows: true })
			return { tools: genes.tools.length, named, targets: orthologues.mappings.map(row => row.target_gene_symbol), csv: annotation.output_csv }
		`
		// Nested calls need an issuing assistant message; seed one instead of calling a model.
		manager.appendMessage({
			role: 'assistant',
			content: [{ type: 'toolCall', id: 'script', name: 'codemode', arguments: { code } }],
			api: 'openai-completions', provider: 'test', model: 'test',
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: 'toolUse',
			timestamp: Date.now(),
		})
		const { session } = await createAgentSession({ cwd, agentDir: cwd, resourceLoader, settingsManager, sessionManager: manager })
		t.after(() => session.dispose())
		await session.bindExtensions({ mode: 'print', onError: (error) => assert.fail(String(error)) })

		const codemode = session.agent.state.tools.find((tool) => tool.name === 'codemode')!
		const result = await codemode.execute('script', { code }, undefined, () => {})
		assert.equal(result.isError, undefined, JSON.stringify(result.content))
		const output = result.content.filter((block) => block.type === 'text').map((block) => block.text).at(-1)!
		assert.deepEqual(JSON.parse(output), { tools: 2, named: [FTH1], targets: ['MT1G', 'MT2A'], csv: join(cwd, 'out', 'annotation.csv') })
	})
}
