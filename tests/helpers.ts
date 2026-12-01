/** Test helpers: a routed fetch mock, service fixtures, and fast run options. */

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'

import { parseCsv } from '../src/csv.ts'
import { RateLimiter, type Limiters } from '../src/http.ts'
import type { RunOptions } from '../src/pipeline/run.ts'

export const FTH1 = 'ENSSSCG00000014540'
export const MALAT1 = 'ENSSSCG00000048856'
export const UNKNOWN = 'ENSSSCG99999999999'
export const MT2B = 'ENSSSCG00000030300'
export const DDX17 = 'ENSSSCG00000000104'

export type Route = (url: URL, init: { method: string; body: string; signal?: AbortSignal }) => Response | Promise<Response> | undefined

/** Replace global fetch for one test; unrouted requests fail the call loudly. */
export function mockFetch(t: TestContext, route: Route): { requests: URL[] } {
	const original = globalThis.fetch
	const requests: URL[] = []
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input))
		requests.push(url)
		const response = await route(url, { method: init?.method ?? 'GET', body: String(init?.body ?? ''), signal: init?.signal ?? undefined })
		if (!response) throw new Error(`Unexpected request: ${url}`)
		return response
	}) as typeof fetch
	t.after(() => {
		globalThis.fetch = original
	})
	return { requests }
}

export const json = (body: unknown, status = 200): Response => Response.json(body, { status })
export const tsv = (lines: string[]): Response => new Response(lines.join('\n'), { headers: { 'content-type': 'text/plain' } })

/** A response that never arrives; rejects when the request is aborted, like fetch. */
export function stall(signal?: AbortSignal): Promise<Response> {
	return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
}

export async function scratchDir(t: TestContext): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), 'pi-gene-annotation-'))
	t.after(() => rm(dir, { recursive: true, force: true }))
	return dir
}

export function unthrottled(): Limiters {
	return { ensembl: new RateLimiter(0), ncbi: new RateLimiter(0), uniprot: new RateLimiter(0), biomart: new RateLimiter(0) }
}

/** Run options with fast retries, no pacing, and outputs under `dir`. */
export function testRun(dir: string, overrides: Partial<RunOptions> = {}): RunOptions {
	return {
		outputCsv: join(dir, 'out.csv'),
		overwrite: false,
		cacheDir: join(dir, 'cache'),
		deadlineMinutes: 1,
		cwd: dir,
		http: { retry: { attempts: 2, backoffBaseMs: 1, timeoutMs: 2_000 }, limiters: unthrottled() },
		...overrides,
	}
}

export async function readCsvRecords(path: string): Promise<Record<string, string>[]> {
	const [header = [], ...rows] = parseCsv(await readFile(path, 'utf8'))
	return rows.map((row) => Object.fromEntries(header.map((column, i) => [column, row[i] ?? ''])))
}

// ---------------------------------------------------------------------------
// Annotation services (Ensembl REST, NCBI, UniProt, BioMart)
// ---------------------------------------------------------------------------

export function geneModel(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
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
		...extra,
	}
}

export const FTH1_XREFS = [
	{ dbname: 'EntrezGene', primary_id: '397030', display_id: 'FTH1', id: null },
	{ dbname: 'Uniprot_gn', primary_id: 'A0A287AL10', display_id: 'FTH1', id: null },
	{ dbname: 'Uniprot/SPTREMBL', primary_id: 'A0A4X1VGP9', display_id: 'FTH1', id: null },
	{ dbname: 'UniParc', primary_id: 'UPI00025DF490', display_id: 'UPI00025DF490', id: null },
]

export const BIOMART_HEADER = 'Gene stable ID\tGene name\tGene description\tNCBI gene ID\tUniProtKB/Swiss-Prot\tUniProtKB/TrEMBL'

type Handler = (url: URL, init: Parameters<Route>[1]) => Response | Promise<Response>

export interface PigServices {
	release?: () => Response
	lookup?: Handler
	xrefs?: Handler
	ncbi?: Handler
	uniprot?: Handler
	biomart?: Handler
}

/**
 * The pig fixture: FTH1 is named by NCBI (with one active and one inactive UniProt entry and a
 * UniParc xref), MALAT1 is an unnamed lncRNA model without references, anything else is unknown.
 */
export function pigServices(overrides: PigServices = {}): Route {
	const handlers: Required<PigServices> = {
		release: () => json({ release: 116 }),
		lookup: (_url, init) => {
			const ids = (JSON.parse(init.body) as { ids: string[] }).ids
			const models: Record<string, unknown> = {}
			for (const id of ids) {
				models[id] = id === FTH1 ? geneModel(id) : id === MALAT1 ? geneModel(id, { biotype: 'lncRNA', description: null }) : null
			}
			return json(models)
		},
		xrefs: (url) => json(url.pathname.endsWith(FTH1) ? FTH1_XREFS : []),
		ncbi: () =>
			json({
				header: { type: 'esummary' },
				result: {
					uids: ['397030'],
					'397030': { uid: '397030', name: 'FTH1', description: 'ferritin heavy chain 1', status: '', currentid: '', organism: { scientificname: 'Sus scrofa', taxid: 9823 } },
				},
			}),
		uniprot: () =>
			json({
				results: [
					{
						primaryAccession: 'A0A287AL10',
						entryType: 'UniProtKB unreviewed (TrEMBL)',
						genes: [{ geneName: { value: 'FTH1' } }],
						organism: { scientificName: 'Sus scrofa', taxonId: 9823 },
						proteinDescription: { recommendedName: { fullName: { value: 'Ferritin' } } },
					},
					{ primaryAccession: 'A0A4X1VGP9', entryType: 'Inactive' },
				],
			}),
		biomart: () => tsv([BIOMART_HEADER, `${FTH1}\tFTH1\tferritin heavy chain 1\t397030\t\tA0A287AL10`]),
		...overrides,
	}
	return (url, init) => {
		const path = url.pathname
		if (path === '/info/data') return handlers.release()
		if (path === '/lookup/id') return handlers.lookup(url, init)
		if (path.startsWith('/xrefs/id/')) return handlers.xrefs(url, init)
		if (path === '/entrez/eutils/esummary.fcgi') return handlers.ncbi(url, init)
		if (path === '/uniprotkb/search') return handlers.uniprot(url, init)
		if (path === '/biomart/martservice') return handlers.biomart(url, init)
		return undefined
	}
}

// ---------------------------------------------------------------------------
// Orthologue services (Ensembl release + BioMart Compara)
// ---------------------------------------------------------------------------

export const COMPARA_HEADER =
	'Gene stable ID\tGene name\tHuman gene stable ID\tHuman gene name\tHuman homology type\tHuman orthology confidence [0 low, 1 high]\t%id. target\t%id. query'

/** MT-2B has two human orthologues, DDX17 is recognized without one, anything else is unrecognized. */
export const COMPARA_BODY = [
	COMPARA_HEADER,
	`${MT2B}\tMT-2B\tENSG00000125144\tMT1G\tortholog_one2many\t0\t93.4426\t91.9355`,
	`${MT2B}\tMT-2B\tENSG00000125148\tMT2A\tortholog_one2many\t1\t96.7213\t96.7213`,
	`${DDX17}\tDDX17\t\t\t\t\t\t`,
	'[success]',
]

export function comparaServices(biomart: Handler = () => tsv(COMPARA_BODY), release = 116): Route {
	return (url, init) => {
		if (url.pathname === '/info/data') return json({ release })
		if (url.pathname === '/biomart/martservice') return biomart(url, init)
		return undefined
	}
}
