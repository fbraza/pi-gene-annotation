/**
 * Output files: a mapping CSV plus a `.provenance.json` sidecar, published as a pair.
 *
 * Both files are staged in the destination directory and published with link(), which fails if
 * the destination exists (rename would silently replace it). The sidecar goes last, carrying the
 * CSV's sha256, and acts as the completion marker. Both files are reopened and checked afterwards.
 */

import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { parseCsv, writeCsv } from './csv.ts'

export function sidecarPath(outputCsv: string): string {
	return `${outputCsv}.provenance.json`
}

function refuse(path: string): Error {
	return new Error(`Refusing to overwrite existing file ${path}. Pass overwrite=true to replace it.`)
}

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path)
		return true
	} catch {
		return false
	}
}

/** Fail before any network work when an output exists and overwrite is off. */
export async function preflightOutput(outputCsv: string, overwrite: boolean): Promise<void> {
	await mkdir(dirname(outputCsv), { recursive: true })
	if (overwrite) return
	for (const path of [outputCsv, sidecarPath(outputCsv)]) {
		if (await exists(path)) throw refuse(path)
	}
}

/** Write `text` to a staged file, then link it into place without replacing anything. */
async function publishFile(path: string, text: string, onConflict: (err: unknown) => Error): Promise<void> {
	const staged = join(dirname(path), `.tmp-${randomUUID()}`)
	await writeFile(staged, text, 'utf8')
	try {
		await link(staged, path)
	} catch (err) {
		throw onConflict(err)
	} finally {
		await rm(staged, { force: true })
	}
}

export async function publishOutput(
	outputCsv: string,
	columns: readonly string[],
	rows: readonly Record<string, string>[],
	provenance: Record<string, unknown>,
	overwrite: boolean,
): Promise<void> {
	const sidecar = sidecarPath(outputCsv)
	const csvText = writeCsv([[...columns], ...rows.map((row) => columns.map((column) => row[column] ?? ''))])
	const sha256 = createHash('sha256').update(csvText, 'utf8').digest('hex')
	const sidecarText = JSON.stringify({ ...provenance, output: { csv: outputCsv, sha256, rows: rows.length } }, null, '\t')

	if (overwrite) {
		await rm(outputCsv, { force: true })
		await rm(sidecar, { force: true })
	}

	await publishFile(outputCsv, csvText, (err) => {
		const code = (err as NodeJS.ErrnoException).code
		return code === 'EEXIST' ? refuse(outputCsv) : new Error(`Could not publish ${outputCsv}: ${String(err)}`)
	})
	try {
		await publishFile(sidecar, sidecarText, (err) => new Error(`Could not publish ${sidecar}: ${String(err)}`))
	} catch (err) {
		// Never leave a CSV without its completion marker.
		await rm(outputCsv, { force: true })
		throw new Error(`${err instanceof Error ? err.message : String(err)}; the CSV was removed to avoid an incomplete pair.`)
	}

	const reopened = parseCsv(await readFile(outputCsv, 'utf8'))
	if (reopened.length !== rows.length + 1) {
		throw new Error(`Published CSV does not round-trip: expected ${rows.length + 1} records, reopened ${reopened.length}.`)
	}
	const marker = JSON.parse(await readFile(sidecar, 'utf8')) as { output?: { sha256?: string } }
	if (marker.output?.sha256 !== sha256) throw new Error('Published provenance sidecar does not match the CSV hash.')
}
