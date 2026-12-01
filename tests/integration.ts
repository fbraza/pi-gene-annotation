/**
 * Failure-injection integration test. Run as a child of runner.ts (it sets
 * GENE_ANNOTATION_TEST_DIR). Points all four service base URLs at a local mock
 * server and exercises: happy path, HTML-instead-of-JSON xrefs with BioMart
 * recovery, total failure (unresolved_sources_failed), truncated NCBI JSON
 * (tentative symbol + evidence_incomplete), deadline abort (nothing written),
 * and overwrite protection.
 */

import { rm } from 'node:fs/promises'
import http from 'node:http'
import { join } from 'node:path'

const scenario = process.argv[2] ?? 'happy'
const port = 18742 + Math.floor(Math.random() * 500)
const base = `http://127.0.0.1:${port}`
const testDir = process.env.GENE_ANNOTATION_TEST_DIR
if (!testDir) throw new Error('GENE_ANNOTATION_TEST_DIR must be set by the runner')

process.env.GENE_ANNOTATION_ENSEMBL_URL = base
process.env.GENE_ANNOTATION_NCBI_URL = base
process.env.GENE_ANNOTATION_UNIPROT_URL = base
process.env.GENE_ANNOTATION_BIOMART_URL = base
process.env.GENE_ANNOTATION_BACKOFF_BASE_MS = '10'
process.env.GENE_ANNOTATION_ATTEMPTS = '3'

const FTH1 = 'ENSSSCG00000014540'
const MALAT1 = 'ENSSSCG00000048856'
const UNKNOWN = 'ENSSSCG99999999999'

function geneModel(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id,
		object_type: 'Gene',
		species: 'sus_scrofa',
		assembly_name: 'Sscrofa11.1',
		biotype: 'protein_coding',
		version: 5,
		seq_region_name: '2',
		start: 100,
		end: 200,
		strand: 1,
		description: 'ferritin heavy chain 1 [Source:NCBI gene;Acc:397030]',
		...over,
	}
}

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
			// Both observed shapes: {"release":N} and {"releases":[N]}.
			return send(200, scenario === 'release-list-only' ? JSON.stringify({ releases: [999] }) : JSON.stringify({ release: 999 }))
		}
		if (url.pathname === '/lookup/id') {
			const requested = (JSON.parse(body).ids ?? []) as string[]
			const out: Record<string, unknown> = {}
			for (const id of requested) {
				if (id === FTH1) out[id] = geneModel(id, scenario === 'ncbi-bad' ? { display_name: 'FTH1X' } : {})
				else if (id === MALAT1) out[id] = geneModel(id, { biotype: 'lncRNA', description: null })
				else out[id] = null
			}
			return send(200, JSON.stringify(out))
		}
		if (url.pathname.startsWith('/xrefs/id/')) {
			const id = url.pathname.split('/').pop() ?? ''
			const withRefs = ['happy', 'overwrite', 'ncbi-bad', 'release-list-only']
			if (withRefs.includes(scenario)) {
				if (id === FTH1) {
					return send(200, JSON.stringify([
						{ dbname: 'EntrezGene', primary_id: '397030', display_id: 'FTH1', id: null },
						{ dbname: 'Uniprot_gn', primary_id: 'A0A287AL10', display_id: 'FTH1', id: null },
						{ dbname: 'Uniprot/SPTREMBL', primary_id: 'A0A4X1VGP9', display_id: 'FTH1', id: null },
						{ dbname: 'UniParc', primary_id: 'UPI00025DF490', display_id: 'UPI00025DF490', id: null },
					]))
				}
				return send(200, JSON.stringify([]))
			}
			if (scenario === 'biomart-recovery') return send(200, '<html><body>Service unavailable</body></html>', 'text/html')
			if (scenario === 'all-fail') return send(500, 'boom')
			if (scenario === 'deadline') {
				// Slower than the scenario's deadline: the first xref fetch is in
				// flight when the abort fires.
				setTimeout(() => send(200, JSON.stringify([{ id: '397030', dbname: 'EntrezGene' }])), 5000)
				return
			}
			return send(200, JSON.stringify([]))
		}
		if (url.pathname === '/entrez/eutils/esummary.fcgi') {
			if (scenario === 'ncbi-bad') return send(200, '{"header":{"type":"esummary"},"result":{"uids":["397"],"3')
			if (scenario === 'all-fail') return send(200, JSON.stringify({ error: 'backend error' }))
			return send(200, JSON.stringify({
				header: { type: 'esummary' },
				result: { uids: ['397030'], '397030': { uid: '397030', name: 'FTH1', description: 'ferritin heavy chain 1', status: '', currentid: '', organism: { scientificname: 'Sus scrofa', taxid: 9823 } } },
			}))
		}
		if (url.pathname === '/uniprotkb/search') {
			return send(200, JSON.stringify({
				results: [
					{
						primaryAccession: 'A0A287AL10',
						entryType: 'UniProtKB unreviewed (TrEMBL)',
						genes: [{ geneName: { value: 'FTH1' } }],
						organism: { scientificName: 'Sus scrofa', taxonId: 9823 },
						proteinDescription: { recommendedName: { fullName: { value: 'Ferritin' } } },
					},
					{ primaryAccession: 'A0A4X1VGP9', entryType: 'Inactive', inactiveReason: { inactiveReasonType: 'DELETED' } },
				],
			}))
		}
		if (url.pathname === '/biomart/martservice') {
			if (scenario === 'all-fail') return send(200, 'Query ERROR: caught exception: no dataset', 'text/plain')
			return send(200, [
				'Gene stable ID\tGene name\tGene description\tNCBI gene ID\tUniProtKB/Swiss-Prot\tUniProtKB/TrEMBL',
				`${FTH1}\tFTH1\tferritin heavy chain 1\t397030\t\tA0A287AL10`,
			].join('\n'), 'text/plain')
		}
		send(404, `no route for ${url.pathname}`)
	})
})

async function main(): Promise<void> {
	await new Promise<void>((resolveListen) => server.listen(port, '127.0.0.1', resolveListen))
	const outputCsv = join(testDir, `out-${scenario}.csv`)
	const cacheDir = join(testDir, `cache-${scenario}`)
	await rm(cacheDir, { recursive: true, force: true })

	const { annotate } = await import('../lib/annotate.ts')
	const { resolveSpecies } = await import('../lib/species.ts')

	try {
		const result = await annotate({
			ids: [FTH1, MALAT1, UNKNOWN],
			species: resolveSpecies('sus_scrofa'),
			outputCsv,
			overwrite: process.argv.includes('--overwrite'),
			cacheDir,
			deadlineMinutes: scenario === 'deadline' ? 0.03 : 5,
		})
		if (!result.completed) {
			console.log(JSON.stringify({ scenario, completed: false, stage: result.stage, processed: result.processedIds, total: result.totalIds, outputCsv }))
		} else {
			console.log(JSON.stringify({
				scenario,
				completed: true,
				counts: result.counts,
				review: result.reviewCount,
				incomplete: result.evidenceIncompleteCount,
				outputCsv,
				rows: result.rows.map((r) => ({
					id: r.ensembl_id,
					status: r.mapping_status,
					symbol: r.gene_symbol,
					source: r.symbol_source,
					review: r.symbol_review_required,
					incomplete: r.symbol_evidence_incomplete,
					xrefSource: r.xref_lookup_source,
					ncbiIds: r.ncbi_gene_ids,
					inactive: r.uniprot_inactive_accessions,
					notes: r.notes,
				})),
			}))
		}
	} catch (err) {
		console.log(JSON.stringify({ scenario, error: err instanceof Error ? err.message : String(err), outputCsv }))
	} finally {
		server.close()
		server.closeAllConnections()
		// Force exit: undici's keep-alive client sockets can outlive the server.
		setTimeout(() => process.exit(0), 100)
	}
}

void main()
