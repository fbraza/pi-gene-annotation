/**
 * Failure-injection integration test for map_gene_orthologues. Run as a
 * child of ortho-runner.ts (it sets GENE_ANNOTATION_TEST_DIR). Points the
 * BioMart and Ensembl origins at a local mock server and exercises: happy
 * path (one-to-many + recognized-empty + unrecognized), Query ERROR
 * (query_failed, nothing invented), host failover, and overwrite
 * protection.
 */

import { rm } from 'node:fs/promises'
import http from 'node:http'
import { join } from 'node:path'

const scenario = process.argv[2] ?? 'happy'
const port = Number(process.env.GENE_ANNOTATION_TEST_PORT) || 19742 + Math.floor(Math.random() * 500)
const base = `http://127.0.0.1:${port}`
const testDir = process.env.GENE_ANNOTATION_TEST_DIR
if (!testDir) throw new Error('GENE_ANNOTATION_TEST_DIR must be set by the runner')

process.env.GENE_ANNOTATION_ENSEMBL_URL = base
process.env.GENE_ANNOTATION_BIOMART_URL = base
process.env.GENE_ANNOTATION_BACKOFF_BASE_MS = '10'
process.env.GENE_ANNOTATION_ATTEMPTS = '3'

const MT2B = 'ENSSSCG00000030300'
const DDX17 = 'ENSSSCG00000000104'
const UNKNOWN = 'ENSSSCG99999999999'

const HEADER = 'Gene stable ID\tGene name\tHuman gene stable ID\tHuman gene name\tHuman homology type\tHuman orthology confidence [0 low, 1 high]\t%id. target\t%id. query'
const STAMP = '[success]'

// Poisoned-cache recovery: the first martservice response is a Query ERROR
// (which must retry, never cache as failure); the retry succeeds. The
// counter lives across child runs only within one process; the runner
// exercises this scenario once with a dedicated directory.
let martCalls = 0

const server = http.createServer((req, res) => {
	const url = new URL(req.url ?? '/', base)
	const send = (status: number, body: string, type = 'application/json'): void => {
		res.writeHead(status, { 'Content-Type': type })
		res.end(body)
	}
	let body = ''
	req.on('data', (chunk: Buffer) => (body += chunk.toString()))
	req.on('end', () => {
		if (url.pathname === '/info/data') {
			return send(200, JSON.stringify({ release: scenario === 'release-rollover' ? 117 : 116 }))
		}
		if (url.pathname === '/biomart/martservice') {
			if (scenario === 'query-error') return send(200, 'Query ERROR: caught exception: no dataset', 'text/plain')
			if (scenario === 'poison-recovery') {
				martCalls++
				if (martCalls === 1) return send(200, 'Query ERROR: caught exception: transient', 'text/plain')
			}
			return send(200, [
				HEADER,
				`${MT2B}\t\tENSG00000125144\tMT1G\tortholog_one2many\t0\t93.4426\t91.9355`,
				`${MT2B}\t\tENSG00000125148\tMT2A\tortholog_one2many\t1\t96.7213\t96.7213`,
				`${DDX17}\t\t\t\t\t\t\t`,
				STAMP,
			].join('\n'), 'text/plain')
		}
		send(404, `no route for ${url.pathname}`)
	})
})

async function main(): Promise<void> {
	await new Promise<void>((resolveListen) => server.listen(port, '127.0.0.1', resolveListen))
	const outputCsv = join(testDir, `ortho-${scenario}.csv`)
	const cacheDir = join(testDir, `ortho-cache-${scenario}`)
	if (!process.env.GENE_ANNOTATION_KEEP_CACHE) await rm(cacheDir, { recursive: true, force: true })

	const { mapOrthologues } = await import('../lib/orthologues.ts')
	const { ORTHO_SPECIES } = await import('../lib/orthologues.ts')

	try {
		const result = await mapOrthologues({
			ids: [MT2B, DDX17, UNKNOWN],
			source: ORTHO_SPECIES.sus_scrofa,
			target: ORTHO_SPECIES.hsapiens,
			releaseParam: undefined,
			outputCsv,
			overwrite: process.argv.includes('--overwrite'),
			cacheDir,
			deadlineMinutes: 5,
		})
		if (!result.completed) {
			console.log(JSON.stringify({ scenario, completed: false, stage: result.stage, outputCsv }))
		} else {
			console.log(JSON.stringify({
				scenario,
				completed: true,
				counts: result.counts,
				release: result.release,
				host: result.biomartHost,
				outputCsv,
				rows: result.rows.map((r) => ({
					input: r.input_gene_id,
					status: r.mapping_status,
					source: r.source_gene_id,
					target: r.target_gene_id,
					targetSymbol: r.target_gene_symbol,
					type: r.orthology_type,
					confidence: r.orthology_confidence,
				})),
			}))
		}
	} catch (err) {
		console.log(JSON.stringify({ scenario, error: err instanceof Error ? err.message : String(err), outputCsv }))
	} finally {
		server.close()
		server.closeAllConnections()
		setTimeout(() => process.exit(0), 100)
	}
}

void main()
