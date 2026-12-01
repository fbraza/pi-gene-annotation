/**
 * Annotation pipeline: Ensembl gene IDs to species-verified gene symbols with per-source evidence.
 *
 * Stages: current Ensembl release -> gene models (batched lookup) -> REST cross-references per
 * gene -> BioMart recovery for genes whose xrefs failed -> NCBI Gene -> UniProt -> symbol
 * selection and status (policy.ts) -> one CSV row per input occurrence, in input order, with the
 * original (versioned) IDs. Never substitutes orthologue names from another species.
 */

import type { Species } from '../species.ts'
import { stripVersion, uniqueGeneIds } from '../species.ts'
import { fetchRelease, fetchXrefs, lookupGenes, type GeneModel, type Xrefs } from '../sources/ensembl.ts'
import { esummaryGenes, namingRecords, type NcbiEvidence } from '../sources/ncbi.ts'
import { primaryGeneNames, searchByAccessions, type UniprotEvidence } from '../sources/uniprot.ts'
import { recoverXrefs, type MartRow, type RecoveryResult } from '../sources/biomart.ts'
import { classify, selectSymbol, type MappingStatus } from './policy.ts'
import { forEachConcurrently, runPipeline, type CacheStats, type RunOptions, type RunStopped } from './run.ts'

/** Cross-reference requests in flight at once; the shared Ensembl limiter still caps the rate at 5/s. */
const XREF_CONCURRENCY = 4

export const ANNOTATION_COLUMNS = [
	'ensembl_id',
	'mapping_status',
	'gene_symbol',
	'symbol_source',
	'symbol_review_required',
	'species',
	'assembly',
	'biotype',
	'ensembl_version',
	'ensembl_display_name',
	'ensembl_description',
	'ensembl_ncbi_xref_ids',
	'ncbi_gene_ids',
	'ncbi_gene_symbols',
	'ncbi_descriptions',
	'uniprot_accessions',
	'uniprot_gene_symbols',
	'uniprot_protein_names',
	'uniprot_review_status',
	'uniprot_inactive_accessions',
	'chromosome_or_scaffold',
	'start',
	'end',
	'strand',
	'ensembl_url',
	'ncbi_urls',
	'uniprot_urls',
	'ensembl_release',
	'xref_lookup_source',
	'xref_retrieved_utc',
	'retrieved_utc',
	'notes',
	'symbol_evidence_incomplete',
] as const

export type AnnotationRow = Record<(typeof ANNOTATION_COLUMNS)[number], string>

export interface AnnotationCompleted {
	completed: true
	rows: AnnotationRow[]
	counts: Partial<Record<MappingStatus, number>>
	reviewCount: number
	evidenceIncompleteCount: number
	ensemblRelease: string
	cacheStats: CacheStats
	biomart: { hostUsed: string | null; failed: boolean; reason?: string }
}

export type AnnotationResult = AnnotationCompleted | RunStopped

interface GeneEvidence {
	model: GeneModel | null
	/** Set when this gene's lookup batch failed */
	lookupFailure: string | null
	xrefs: Xrefs | null
	xrefsFailed: boolean
	xrefRetrievedUtc: string | null
	biomart: MartRow | null
	entrezIds: string[]
	uniprotAccs: string[]
}

const NO_BIOMART: RecoveryResult = { rows: new Map(), hostUsed: null, failed: false }

/** `ids` are the input occurrences (versions allowed), already checked against the species pattern. */
export function annotateGenes(ids: readonly string[], species: Species, options: RunOptions): Promise<AnnotationResult> {
	const geneIds = uniqueGeneIds(ids)
	return runPipeline('annotate_gene_ids', geneIds, options, async (run) => {
		run.enter('ensembl release lookup')
		const release = await fetchRelease(run.svc)
		run.checkpoint()

		run.enter('ensembl gene lookup')
		const lookup = await lookupGenes(run.svc, geneIds, species, release)
		run.checkpoint()
		const evidence = new Map<string, GeneEvidence>(
			geneIds.map((id) => [
				id,
				{
					model: lookup.models.get(id) ?? null,
					lookupFailure: lookup.failed.get(id) ?? null,
					xrefs: null,
					xrefsFailed: false,
					xrefRetrievedUtc: null,
					biomart: null,
					entrezIds: [],
					uniprotAccs: [],
				},
			]),
		)
		if (![...evidence.values()].some((gene) => gene.model)) {
			if (lookup.failed.size > 0) {
				const [reason] = lookup.failed.values()
				throw new Error(`Ensembl gene model lookup failed for ${lookup.failed.size} of ${geneIds.length} IDs and resolved none; nothing annotated. Reason: ${reason}`)
			}
			throw new Error(`None of the ${geneIds.length} IDs resolved to a ${species.label} gene model in Ensembl release ${release}.`)
		}

		run.enter('ensembl cross-references')
		run.markDone(...geneIds.filter((id) => !evidence.get(id)!.model))
		await forEachConcurrently(geneIds.filter((id) => evidence.get(id)!.model), XREF_CONCURRENCY, async (id) => {
			const gene = evidence.get(id)!
			const xrefs = await fetchXrefs(run.svc, id, release)
			run.checkpoint()
			if (xrefs.state === 'ok') {
				gene.xrefs = xrefs.value
				gene.xrefRetrievedUtc = xrefs.retrievedUtc ?? null
			} else {
				gene.xrefsFailed = true
			}
			run.markDone(id)
		})

		// BioMart recovers references only for failed xref requests, never for successful empty ones.
		const needRecovery = geneIds.filter((id) => evidence.get(id)!.xrefsFailed)
		let biomart = NO_BIOMART
		if (needRecovery.length > 0) {
			run.enter('biomart recovery')
			biomart = await recoverXrefs(run.svc, needRecovery, species)
			run.checkpoint()
			for (const id of needRecovery) evidence.get(id)!.biomart = biomart.rows.get(id) ?? null
		}

		for (const gene of evidence.values()) {
			if (gene.xrefs) {
				gene.entrezIds = gene.xrefs.entrez
				gene.uniprotAccs = gene.xrefs.uniprot
			} else if (gene.biomart) {
				gene.entrezIds = gene.biomart.entrezIds
				gene.uniprotAccs = [...new Set([...gene.biomart.swissprot, ...gene.biomart.trembl])]
			}
		}

		const allEntrez = [...new Set([...evidence.values()].flatMap((gene) => gene.entrezIds))]
		let ncbi: NcbiEvidence = { records: new Map(), excluded: new Map(), mergedInto: new Map(), failedUids: new Set() }
		if (allEntrez.length > 0) {
			run.enter('ncbi enrichment')
			ncbi = await esummaryGenes(run.svc, allEntrez, species)
			run.checkpoint()
		}

		const allUniprot = [...new Set([...evidence.values()].flatMap((gene) => gene.uniprotAccs))]
		let uniprot: UniprotEvidence = { entries: new Map(), failedAccessions: new Set(), unmatched: new Set(), wrongTaxon: new Map() }
		if (allUniprot.length > 0) {
			run.enter('uniprot enrichment')
			uniprot = await searchByAccessions(run.svc, allUniprot, species)
			run.checkpoint()
		}

		run.enter('writing output')
		const rows = ids.map((id) => buildRow(id, evidence.get(stripVersion(id))!, species, release, ncbi, uniprot))
		const counts: Partial<Record<MappingStatus, number>> = {}
		for (const row of rows) {
			const status = row.mapping_status as MappingStatus
			counts[status] = (counts[status] ?? 0) + 1
		}
		const reviewCount = rows.filter((row) => row.symbol_review_required === 'yes').length
		const evidenceIncompleteCount = rows.filter((row) => row.symbol_evidence_incomplete === 'yes').length
		const biomartSummary = { hostUsed: biomart.hostUsed, failed: biomart.failed, reason: biomart.reason }

		await run.publish(
			ANNOTATION_COLUMNS,
			rows,
			run.provenance({
				inputOccurrences: ids.length,
				species: { key: species.key, ensemblName: species.ensemblName, ncbiTaxonId: species.ncbiTaxonId, biomartDataset: species.biomartDataset },
				ensemblRelease: release,
				counts,
				symbolReviewRequired: reviewCount,
				symbolEvidenceIncomplete: evidenceIncompleteCount,
				cache: {
					...run.cacheStats,
					policy: {
						ensembl: 'unlimited while the release matches (release is part of the cache key); the current release is re-observed every run',
						ncbi: '24h',
						uniprot: '24h',
						biomart: '24h (release not verified for BioMart)',
					},
				},
				biomart: { ...biomartSummary, release: biomart.hostUsed ? 'not verified' : null },
			}),
		)

		return {
			completed: true,
			rows,
			counts,
			reviewCount,
			evidenceIncompleteCount,
			ensemblRelease: release,
			cacheStats: run.cacheStats,
			biomart: biomartSummary,
		} satisfies AnnotationCompleted
	})
}

const join = (values: readonly string[]): string => values.join('; ')
const text = (value: number | string | null | undefined): string => (value === null || value === undefined ? '' : String(value))

function buildRow(
	originalId: string,
	gene: GeneEvidence,
	species: Species,
	release: string,
	ncbi: NcbiEvidence,
	uniprot: UniprotEvidence,
): AnnotationRow {
	const id = stripVersion(originalId)
	const notes: string[] = []
	const { entrezIds, uniprotAccs, model } = gene

	// NCBI: failed when any of the gene's UIDs (or their merge targets) failed.
	const ncbiFailed = entrezIds.some((uid) => ncbi.failedUids.has(uid) || ncbi.failedUids.has(ncbi.mergedInto.get(uid) ?? uid))
	const ncbiRecords = namingRecords(ncbi, entrezIds)
	const ncbiSymbols = [...new Set(ncbiRecords.map((r) => r.symbol).filter(Boolean))]
	const ncbiDescriptions = [...new Set(ncbiRecords.map((r) => r.description).filter(Boolean))]
	for (const [uid, reason] of ncbi.excluded) if (entrezIds.includes(uid)) notes.push(`NCBI Gene ${uid} excluded: ${reason}`)
	for (const [from, to] of ncbi.mergedInto) if (entrezIds.includes(from)) notes.push(`NCBI Gene ${from} merged into ${to}`)
	const ncbiGeneIds = [...new Set([...entrezIds, ...entrezIds.map((uid) => ncbi.mergedInto.get(uid) ?? '').filter(Boolean)])]

	// UniProt: inactive entries are recorded but never name a gene; wrong-taxon entries are excluded.
	const uniprotFailed = uniprotAccs.some((acc) => uniprot.failedAccessions.has(acc))
	const uniprotSymbols = primaryGeneNames(uniprot, uniprotAccs)
	const active = uniprotAccs.map((acc) => uniprot.entries.get(acc)).filter((entry) => entry?.active === true)
	const inactive = uniprotAccs.filter((acc) => uniprot.entries.get(acc)?.active === false)
	for (const acc of uniprotAccs) {
		const reason = uniprot.wrongTaxon.get(acc)
		if (reason) notes.push(`UniProt ${acc} excluded: ${reason}`)
	}
	if (inactive.length > 0) notes.push(`Inactive UniProt references excluded from symbol assignment: ${join(inactive)}`)

	// Ensembl candidates: REST display_name plus BioMart external_gene_name.
	const ensemblCandidates = [...new Set([model?.displayName ?? '', ...(gene.biomart?.externalGeneNames ?? [])].filter(Boolean))]

	const selection = selectSymbol({
		ncbiState: ncbiFailed ? 'failed' : 'ok',
		ncbiCandidates: ncbiSymbols,
		ensemblCandidates,
		uniprotState: uniprotFailed ? 'failed' : 'ok',
		uniprotCandidates: uniprotSymbols,
	})
	const status = classify({
		lookupFailed: gene.lookupFailure !== null,
		unknownInRelease: gene.lookupFailure === null && model === null,
		symbol: selection.symbol,
		multiple: selection.multiple,
		entrezIds,
		uniprotAccs,
		refsStateKnown: gene.xrefs !== null || gene.biomart !== null,
	})

	if (gene.lookupFailure) notes.push(`Ensembl gene lookup failed: ${gene.lookupFailure}`)
	if (gene.xrefsFailed && !gene.biomart) notes.push('External reference lookup failed (Ensembl REST xrefs and BioMart recovery)')
	if (ncbiFailed) notes.push('NCBI Gene lookup failed after retries; symbol evidence incomplete')
	if (uniprotFailed) notes.push('UniProt lookup failed after retries')

	return {
		ensembl_id: originalId,
		mapping_status: status,
		gene_symbol: selection.symbol,
		symbol_source: selection.source,
		symbol_review_required: selection.review ? 'yes' : 'no',
		species: model?.species ?? species.ensemblName,
		assembly: text(model?.assemblyName),
		biotype: text(model?.biotype),
		ensembl_version: text(model?.version),
		ensembl_display_name: text(model?.displayName),
		ensembl_description: text(model?.description),
		ensembl_ncbi_xref_ids: gene.xrefs ? join(gene.xrefs.entrez) : '',
		ncbi_gene_ids: join(ncbiGeneIds),
		ncbi_gene_symbols: join(ncbiSymbols),
		ncbi_descriptions: join(ncbiDescriptions),
		uniprot_accessions: join(uniprotAccs),
		uniprot_gene_symbols: join(uniprotSymbols),
		uniprot_protein_names: join([...new Set(active.flatMap((entry) => entry!.proteinNames).filter(Boolean))]),
		uniprot_review_status: join([...new Set(active.map((entry) => entry!.entryType).filter(Boolean))]),
		uniprot_inactive_accessions: join([...new Set(inactive)]),
		chromosome_or_scaffold: text(model?.seqRegionName),
		start: text(model?.start),
		end: text(model?.end),
		strand: text(model?.strand),
		ensembl_url: model ? `https://www.ensembl.org/${species.urlSpecies}/Gene/Summary?g=${id}` : '',
		ncbi_urls: join(ncbiGeneIds.map((uid) => `https://www.ncbi.nlm.nih.gov/gene/${uid}`)),
		uniprot_urls: join(uniprotAccs.map((acc) => `https://www.uniprot.org/uniprotkb/${acc}`)),
		ensembl_release: release,
		xref_lookup_source: gene.xrefs
			? 'Ensembl REST gene/transcript/protein cross-references'
			: gene.biomart
				? `Ensembl BioMart ${species.biomartDataset}`
				: '',
		xref_retrieved_utc: gene.xrefs ? text(gene.xrefRetrievedUtc) : text(gene.biomart?.retrievedUtc),
		retrieved_utc: text(model?.retrievedUtc),
		notes: join(notes),
		symbol_evidence_incomplete: selection.evidenceIncomplete ? 'yes' : '',
	}
}
