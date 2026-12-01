/**
 * Ensembl BioMart client — recovery source when Ensembl REST xrefs fail (never
 * consulted when xrefs succeeded, so a successful empty xref response stands).
 * BioMart is one-to-many: multiple TSV rows per gene are aggregated, never
 * overwritten. HTML bodies and `Query ERROR` bodies (both possible with HTTP
 * 200) are treated as failures; mirrors are tried in order on transport
 * failure. BioMart's release is not verifiable per query, so responses are
 * cached under a 24-hour window and provenance records "not verified".
 *
 * Base URL overridable via GENE_ANNOTATION_BIOMART_URL for tests.
 */

import type { FetchService } from './http.ts'
import type { SpeciesConfig } from './species.ts'

const DEFAULT_HOSTS = ['https://useast.ensembl.org', 'https://www.ensembl.org']
const MAX_IDS_PER_QUERY = 96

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

export interface BiomartOutcome {
	/** gene id -> aggregated row; absent ids simply have no BioMart row */
	rows: Map<string, MartRow>
	/** host that produced the responses (recorded in provenance) */
	hostUsed: string | null
	failed: boolean
	reason?: string
}

export async function fetchBiomart(svc: FetchService, ids: string[], species: SpeciesConfig): Promise<BiomartOutcome> {
	const hosts = process.env.GENE_ANNOTATION_BIOMART_URL ? [process.env.GENE_ANNOTATION_BIOMART_URL] : DEFAULT_HOSTS
	let lastReason = 'not attempted'
	for (const host of hosts) {
		const rows = new Map<string, MartRow>()
		let failed = false
		for (let i = 0; i < ids.length && !failed; i += MAX_IDS_PER_QUERY) {
			const batch = ids.slice(i, i + MAX_IDS_PER_QUERY)
			const outcome = await queryHost(svc, host, batch, species)
			if (outcome.state === 'failed') {
				failed = true
				lastReason = outcome.reason
				continue
			}
			mergeRows(rows, outcome.value)
		}
		if (!failed) return { rows, hostUsed: host, failed: false }
	}
	return { rows: new Map(), hostUsed: null, failed: true, reason: lastReason }
}

function martQueryXml(ids: string[], dataset: string): string {
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE Query>',
		`<Query virtualSchemaName="default" formatter="TSV" header="1" uniqueRows="1" datasetConfigVersion="0.6">`,
		`  <Dataset name="${dataset}">`,
		'    <Attribute name="ensembl_gene_id"/>',
		'    <Attribute name="external_gene_name"/>',
		'    <Attribute name="description"/>',
		'    <Attribute name="entrezgene_id"/>',
		'    <Attribute name="uniprotswissprot"/>',
		'    <Attribute name="uniprotsptrembl"/>',
		`    <Filter name="ensembl_gene_id" value="${ids.join(',')}"/>`,
		'  </Dataset>',
		'</Query>',
	].join('\n')
}

type QueryOutcome = { state: 'ok'; value: MartRow[] } | { state: 'failed'; reason: string }

async function queryHost(svc: FetchService, host: string, ids: string[], species: SpeciesConfig): Promise<QueryOutcome> {
	const url = `${host}/biomart/martservice`
	const body = `query=${encodeURIComponent(martQueryXml(ids, species.biomartDataset))}`
	const outcome = await svc.fetch({
		source: 'biomart',
		method: 'POST',
		url,
		body,
		headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/plain' },
		expect: 'tsv',
		maxAgeHours: 24,
	})
	if (outcome.state === 'failed') return { state: 'failed', reason: outcome.reason }

	const text = outcome.body
	if (text.includes('Query ERROR')) {
		const detail = text.split('\n').find((l) => l.includes('Query ERROR')) ?? 'Query ERROR'
		return { state: 'failed', reason: `BioMart query error: ${detail.slice(0, 200)}` }
	}
	const lines = text.split('\n').filter((l) => l.length > 0)
	if (lines.length === 0) return { state: 'failed', reason: 'BioMart returned an empty body' }
	const header = lines[0].split('\t')
	if (header.length !== 6) {
		return { state: 'failed', reason: `BioMart TSV header has ${header.length} columns, expected 6` }
	}
	const rows: MartRow[] = []
	for (const line of lines.slice(1)) {
		const cols = line.split('\t')
		if (cols.length !== 6) continue
		const [ensemblId, geneName, description, entrez, swissprot, trembl] = cols
		if (!ensemblId) continue
		rows.push({
			ensemblGeneId: ensemblId,
			externalGeneNames: geneName ? [geneName] : [],
			descriptions: description ? [description] : [],
			entrezIds: entrez ? entrez.split(/[,;\s]+/).filter(Boolean) : [],
			swissprot: swissprot ? swissprot.split(/[,;\s]+/).filter(Boolean) : [],
			trembl: trembl ? trembl.split(/[,;\s]+/).filter(Boolean) : [],
			retrievedUtc: outcome.retrievedUtc,
		})
	}
	return { state: 'ok', value: rows }
}

function mergeRows(into: Map<string, MartRow>, rows: MartRow[]): void {
	for (const row of rows) {
		const existing = into.get(row.ensemblGeneId)
		if (!existing) {
			into.set(row.ensemblGeneId, row)
			continue
		}
		for (const name of row.externalGeneNames) if (!existing.externalGeneNames.includes(name)) existing.externalGeneNames.push(name)
		for (const d of row.descriptions) if (!existing.descriptions.includes(d)) existing.descriptions.push(d)
		for (const id of row.entrezIds) if (!existing.entrezIds.includes(id)) existing.entrezIds.push(id)
		for (const id of row.swissprot) if (!existing.swissprot.includes(id)) existing.swissprot.push(id)
		for (const id of row.trembl) if (!existing.trembl.includes(id)) existing.trembl.push(id)
	}
}
