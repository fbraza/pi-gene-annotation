/**
 * Ensembl BioMart (martservice): the shared query transport with host failover, and the
 * cross-reference recovery query used when Ensembl REST xrefs fail.
 *
 * Recovery is consulted only for genes whose xref request failed, never when xrefs succeeded, so a
 * successful empty xref response stands. BioMart is one-to-many: rows per gene are aggregated.
 * Bodies are validated inside the retry boundary: HTML, `Query ERROR` (both possible with HTTP 200),
 * empty, or wrong-width responses retry and are never cached. BioMart cannot report its release per
 * query, so responses use a 24-hour cache window and provenance records the release as unverified.
 */

import type { FetchService, SourceResult } from '../http.ts'
import type { Species } from '../species.ts'

export const MART_BATCH_SIZE = 96

export interface MartQuery {
	xml: string
	/** Returns a reason when the body is not a complete, well-formed answer */
	validate: (body: string) => string | null
	/** Cache-key release (pinned orthologue queries) */
	release?: string
}

/** POST one XML query to a host's martservice. */
export async function queryMart(svc: FetchService, host: string, query: MartQuery): Promise<SourceResult<{ body: string; retrievedUtc: string }>> {
	const outcome = await svc.fetch({
		source: 'biomart',
		method: 'POST',
		url: `${host}/biomart/martservice`,
		body: `query=${encodeURIComponent(query.xml)}`,
		headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/plain' },
		expect: 'tsv',
		release: query.release,
		maxAgeHours: 24,
		validate: query.validate,
	})
	if (outcome.state === 'failed') return { state: 'failed', reason: outcome.reason }
	return { state: 'ok', value: { body: outcome.body, retrievedUtc: outcome.retrievedUtc } }
}

export type FailoverResult<T> = { host: string; batches: T[] } | { host: null; reason: string }

/**
 * Run every batch against each host in turn; the first host whose batches all succeed wins. Results
 * never mix hosts, so each output is attributable to one host.
 */
export async function withHostFailover<T>(
	hosts: readonly string[],
	ids: readonly string[],
	queryBatch: (host: string, batch: string[]) => Promise<SourceResult<T>>,
): Promise<FailoverResult<T>> {
	let reason = 'no BioMart host configured'
	hosts: for (const host of hosts) {
		const batches: T[] = []
		for (let i = 0; i < ids.length; i += MART_BATCH_SIZE) {
			const result = await queryBatch(host, ids.slice(i, i + MART_BATCH_SIZE))
			if (result.state === 'failed') {
				reason = result.reason
				continue hosts
			}
			batches.push(result.value)
		}
		return { host, batches }
	}
	return { host: null, reason }
}

/** The `Query ERROR` line BioMart returns with HTTP 200, if any. */
export function martQueryError(text: string): string | null {
	if (!text.includes('Query ERROR')) return null
	const line = text.split('\n').find((l) => l.includes('Query ERROR')) ?? 'Query ERROR'
	return `BioMart query error: ${line.slice(0, 200)}`
}

// ---------------------------------------------------------------------------
// Cross-reference recovery
// ---------------------------------------------------------------------------

const RECOVERY_COLUMNS = 6

export interface MartRow {
	ensemblGeneId: string
	externalGeneNames: string[]
	descriptions: string[]
	entrezIds: string[]
	swissprot: string[]
	trembl: string[]
	/** When the response that produced this row was retrieved */
	retrievedUtc: string
}

export interface RecoveryResult {
	/** Gene ID -> aggregated row; genes without a row are simply absent */
	rows: Map<string, MartRow>
	/** Host that produced every response, or null when all hosts failed */
	hostUsed: string | null
	failed: boolean
	reason?: string
}

function recoveryQuery(ids: readonly string[], dataset: string): string {
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE Query>',
		'<Query virtualSchemaName="default" formatter="TSV" header="1" uniqueRows="1" datasetConfigVersion="0.6">',
		`  <Dataset name="${dataset}">`,
		...['ensembl_gene_id', 'external_gene_name', 'description', 'entrezgene_id', 'uniprotswissprot', 'uniprotsptrembl'].map(
			(name) => `    <Attribute name="${name}"/>`,
		),
		`    <Filter name="ensembl_gene_id" value="${ids.join(',')}"/>`,
		'  </Dataset>',
		'</Query>',
	].join('\n')
}

export function validateRecoveryTsv(text: string): string | null {
	const error = martQueryError(text)
	if (error) return error
	const header = text.split('\n').find((l) => l.length > 0)
	if (!header) return 'BioMart returned an empty body'
	const width = header.split('\t').length
	return width === RECOVERY_COLUMNS ? null : `BioMart TSV header has ${width} columns, expected ${RECOVERY_COLUMNS}`
}

function parseRecoveryTsv(text: string, retrievedUtc: string): MartRow[] {
	const list = (v: string | undefined): string[] => (v ? v.split(/[,;\s]+/).filter(Boolean) : [])
	const rows: MartRow[] = []
	for (const line of text.split('\n').filter((l) => l.length > 0).slice(1)) {
		const cols = line.split('\t')
		if (cols.length !== RECOVERY_COLUMNS || !cols[0]) continue
		const [ensemblGeneId, name, description, entrez, swissprot, trembl] = cols as [string, ...string[]]
		rows.push({
			ensemblGeneId,
			externalGeneNames: name ? [name] : [],
			descriptions: description ? [description] : [],
			entrezIds: list(entrez),
			swissprot: list(swissprot),
			trembl: list(trembl),
			retrievedUtc,
		})
	}
	return rows
}

/** Union of a gene's rows, keeping first-seen order. */
function mergeRows(into: Map<string, MartRow>, rows: MartRow[]): void {
	for (const row of rows) {
		const existing = into.get(row.ensemblGeneId)
		if (!existing) {
			into.set(row.ensemblGeneId, row)
			continue
		}
		for (const field of ['externalGeneNames', 'descriptions', 'entrezIds', 'swissprot', 'trembl'] as const) {
			existing[field] = [...new Set([...existing[field], ...row[field]])]
		}
	}
}

export async function recoverXrefs(svc: FetchService, ids: readonly string[], species: Species): Promise<RecoveryResult> {
	const result = await withHostFailover(svc.endpoints.biomartHosts, ids, async (host, batch) => {
		const response = await queryMart(svc, host, { xml: recoveryQuery(batch, species.biomartDataset), validate: validateRecoveryTsv })
		if (response.state === 'failed') return response
		return { state: 'ok', value: parseRecoveryTsv(response.value.body, response.value.retrievedUtc) }
	})
	if (result.host === null) return { rows: new Map(), hostUsed: null, failed: true, reason: result.reason }
	const rows = new Map<string, MartRow>()
	for (const batch of result.batches) mergeRows(rows, batch)
	return { rows, hostUsed: result.host, failed: false }
}
