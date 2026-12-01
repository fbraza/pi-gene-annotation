/** Publishing the CSV + provenance pair. */

import assert from 'node:assert/strict'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { preflightOutput, publishOutput } from '../src/output.ts'
import { readCsvRecords, scratchDir } from './helpers.ts'

const columns = ['id', 'notes']
const rows = [{ id: 'A', notes: 'first line\nsecond line, with "quotes"' }]

test('outputs are never replaced without overwrite, and nothing staged is left behind', async (t) => {
	const dir = await scratchDir(t)
	const csv = join(dir, 'nested', 'out.csv')
	await preflightOutput(csv, false)
	await publishOutput(csv, columns, rows, { tool: 'test' }, false)

	await assert.rejects(preflightOutput(csv, false), /Refusing to overwrite existing file .*out\.csv/)
	// Publication itself is no-clobber too, for a file created after preflight.
	await assert.rejects(publishOutput(csv, columns, rows, {}, false), /Refusing to overwrite/)

	writeFileSync(`${csv}.provenance.json`, 'stale')
	await publishOutput(csv, columns, [{ id: 'B', notes: '' }], { tool: 'test' }, true)
	assert.deepEqual((await readCsvRecords(csv)).map((r) => r.id), ['B'])
	assert.equal(JSON.parse(readFileSync(`${csv}.provenance.json`, 'utf8')).output.rows, 1)
	assert.deepEqual(readdirSync(join(dir, 'nested')).sort(), ['out.csv', 'out.csv.provenance.json'])
})

test('fields with line breaks round-trip and pass the post-publication check', async (t) => {
	const csv = join(await scratchDir(t), 'out.csv')
	await publishOutput(csv, columns, rows, {}, false)
	assert.deepEqual(await readCsvRecords(csv), rows)
})
