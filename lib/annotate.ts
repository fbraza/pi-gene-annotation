/**
 * Orchestration: input resolution, staged evidence collection with deadline
 * checks, symbol selection and status classification (pure functions, exported
 * for tests), CSV row construction preserving input order and original IDs, and
 * staged no-clobber publication of the CSV + provenance sidecar pair.
 *
 * Policies implemented here (user-approved):
 * - Symbol chain NCBI Gene > Ensembl display name > UniProt. A source that
 *   FAILED is skipped and the row flagged symbol_evidence_incomplete; a source
 *   that answered with zero candidates falls through without a flag. Multiple
 *   candidates at the chosen level leave gene_symbol blank with
 *   multiple_symbols_review.
 * - On deadline expiry nothing is written; the run reports progress and the
 *   persistent cache lets a re-run resume.
 */

import { createHash } from 'node:crypto'
import { link, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { ResponseCache } from './cache.ts'
import { FetchService, RateLimiter } from './http.ts'
import { fetchRelease, fetchXrefs, lookupGenes, type GeneModel, type Xrefs } from './ensembl.ts'
import { esummaryGenes, namingRecords, type NcbiEvidence } from './ncbi.ts'
import { primaryGeneNames, searchByAccessions, type UniprotEvidence } from './uniprot.ts'
import { fetchBiomart, type MartRow } from './biomart.ts'
import type { SpeciesConfig } from './species.ts'
import { writeCsv } from './csv.ts'

export const COLUMNS = [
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

export interface AnnotateParams {
	/** Original ID occurrences in input order (versions preserved) */
	ids: string[]
	species: SpeciesConfig
	outputCsv: string
	overwrite: boolean
	cacheDir: string
	deadlineMinutes: number
}

export interface AnnotateCompleted {
	completed: true
	rows: Record<string, string>[]
	counts: Record<string, number>
	reviewCount: number
	evidenceIncompleteCount: number
	ensemblRelease: string
	cacheStats: { dir: string; hits: number; misses: number; writes: number }
	biomart: { hostUsed: string | null; failed: boolean; reason?: string }
	provenance: Record<string, unknown>
}

export interface AnnotatePartial {
	completed: false
	stage: string
	processedIds: number
	totalIds: number
	remainingSample: string[]
	deadlineMinutes: number
}

export type AnnotateResult = AnnotateCompleted | AnnotatePartial

interface GeneEvidence {
	originalId: string
	normId: string
	model: GeneModel | null
	lookupFailed: boolean
	lookupReason: string
	xrefs: Xrefs | null
	xrefsFailed: boolean
	xrefRetrievedUtc: string | null
	biomart: MartRow | null
	entrezIds: string[]
	uniprotAccs: string[]
}

// ---------------------------------------------------------------------------
// Pure selection and classification (exported for tests)
// ---------------------------------------------------------------------------

export interface SelectionInput {
	ncbiState: 'ok' | 'failed'
	ncbiCandidates: string[]
	ensemblCandidates: string[]
	uniprotState: 'ok' | 'failed'
	uniprotCandidates: string[]
}

export interface Selection {
	symbol: string
	source: string
	review: boolean
	evidenceIncomplete: boolean
	multiple: boolean
}

export function selectSymbol(input: SelectionInput): Selection {
	const chain = [
		{ state: input.ncbiState, candidates: input.ncbiCandidates, source: 'NCBI Gene' },
		{ state: 'ok' as const, candidates: input.ensemblCandidates, source: 'Ensembl' },
		{ state: input.uniprotState, candidates: input.uniprotCandidates, source: 'UniProt' },
	]
	let evidenceIncomplete = false
	let chosenSource = ''
	let chosen: string[] = []
	for (const link of chain) {
		if (link.state === 'failed') {
			// Failed source: skipped, tentative continuation from lower sources (flagged).
			evidenceIncomplete = true
			continue
		}
		if (link.candidates.length === 0) continue
		chosen = link.candidates
		chosenSource = link.source
		break
	}
	const multiple = chosen.length > 1
	const symbol = chosen.length === 1 ? chosen[0] : ''
	let review = multiple
	if (!multiple && symbol) {
		for (const link of chain) {
			if (link.state !== 'ok' || link.source === chosenSource) continue
			if (link.candidates.length > 1) review = true // ambiguous aliasing in another source (e.g. UniProt TIMP2 + TIMP-2)
			else if (link.candidates.length === 1 && link.candidates[0] !== symbol) review = true // direct disagreement
		}
	}
	return { symbol, source: chosenSource, review, evidenceIncomplete, multiple }
}

export interface ClassifyInput {
	lookupFailed: boolean
	unknownInRelease: boolean
	symbol: string
	multiple: boolean
	entrezIds: string[]
	uniprotAccs: string[]
	/** false when Ensembl REST xrefs failed AND no BioMart row was recovered */
	refsStateKnown: boolean
}

export function classify(input: ClassifyInput): string {
	if (input.lookupFailed) return 'lookup_failed'
	if (input.unknownInRelease) return 'unknown_id'
	if (input.symbol) return /^LOC\d+$/i.test(input.symbol) ? 'locus_symbol_only' : 'named_pig_gene'
	if (input.multiple) return 'multiple_symbols_review'
	if (!input.refsStateKnown) return 'unresolved_sources_failed'
	if (input.entrezIds.length > 0 || input.uniprotAccs.length > 0) return 'reference_without_gene_symbol'
	return 'unnamed_ensembl_gene_model'
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export async function annotate(params: AnnotateParams): Promise<AnnotateResult> {
	const { ids, species, outputCsv, overwrite, cacheDir, deadlineMinutes } = params
	const startedUtc = new Date().toISOString()
	const controller = new AbortController()
	const budgetMs = Math.max(1_000, deadlineMinutes * 60_000)
	const timer = setTimeout(() => controller.abort(), budgetMs)
	const aborted = (): boolean => controller.signal.aborted
	const partial = (stage: string, processedIds: number, totalIds: number): AnnotatePartial => ({
		completed: false,
		stage,
		processedIds,
		totalIds,
		remainingSample: ids.slice(processedIds, processedIds + 20).map((v) => v.replace(/\.\d+$/, '')),
		deadlineMinutes,
	})

	// Preflight both output paths before any network work.
	await preflightOutput(outputCsv, overwrite)

	const cache = new ResponseCache(cacheDir)
	const limiters = {
		ensembl: new RateLimiter(200),
		ncbi: new RateLimiter(400),
		uniprot: new RateLimiter(500),
		biomart: new RateLimiter(1000),
	}
	const svc = new FetchService(cache, limiters, { signal: controller.signal })

	try {
		// Unique normalized IDs; every input occurrence is still emitted in order.
		const uniqueIds: string[] = []
		const seen = new Set<string>()
		for (const raw of ids) {
			const norm = raw.replace(/\.\d+$/, '')
			if (!seen.has(norm)) {
				seen.add(norm)
				uniqueIds.push(norm)
			}
		}

		const release = await fetchRelease(svc)
		if (aborted()) return partial('ensembl release lookup', 0, uniqueIds.length)

		const evidence = new Map<string, GeneEvidence>()
		for (const id of uniqueIds) {
			evidence.set(id, {
				originalId: id,
				normId: id,
				model: null,
				lookupFailed: false,
				lookupReason: '',
				xrefs: null,
				xrefsFailed: false,
				xrefRetrievedUtc: null,
				biomart: null,
				entrezIds: [],
				uniprotAccs: [],
			})
		}

		// Stage 1: gene models (batched POST lookup).
		const lookup = await lookupGenes(svc, uniqueIds, species, release)
		if (aborted()) return partial('ensembl gene lookup', 0, uniqueIds.length)
		let modelsFound = 0
		if (lookup.state === 'ok') {
			for (const [id, model] of lookup.value) {
				const ev = evidence.get(id)
				if (!ev) continue
				if (model) {
					ev.model = model
					modelsFound++
				}
			}
		} else {
			for (const id of uniqueIds) evidence.get(id)!.lookupFailed = true
			evidence.get(uniqueIds[0])!.lookupReason = lookup.reason
			if (modelsFound === 0 && lookup.state === 'failed') {
				throw new Error(`Ensembl gene model lookup failed for all ${uniqueIds.length} IDs; nothing annotated. Reason: ${lookup.reason}`)
			}
		}
		if (modelsFound === 0) {
			throw new Error(`None of the ${uniqueIds.length} IDs resolved to a ${species.label} gene model in Ensembl release ${release}.`)
		}

		// Stage 2: REST xrefs for genes with a model.
		let processed = 0
		for (const id of uniqueIds) {
			const ev = evidence.get(id)!
			processed++
			if (!ev.model) continue
			if (aborted()) return partial('ensembl cross-references', processed - 1, uniqueIds.length)
			const xrefResult = await fetchXrefs(svc, id, species, release)
			if (xrefResult.state === 'ok') {
				ev.xrefs = xrefResult.value
				ev.xrefRetrievedUtc = xrefResult.retrievedUtc ?? null
			} else {
				ev.xrefsFailed = true
			}
		}
		if (aborted()) return partial('ensembl cross-references', processed, uniqueIds.length)

		// Stage 3: BioMart recovery, only for failed xref requests.
		const biomartNeeded = uniqueIds.filter((id) => evidence.get(id)?.xrefsFailed)
		let biomart = { rows: new Map<string, MartRow>(), hostUsed: null as string | null, failed: false as boolean, reason: undefined as string | undefined }
		if (biomartNeeded.length > 0) {
			if (aborted()) return partial('biomart recovery', processed, uniqueIds.length)
			biomart = await fetchBiomart(svc, biomartNeeded, species)
			if (aborted()) return partial('biomart recovery', processed, uniqueIds.length)
			for (const id of biomartNeeded) {
				const ev = evidence.get(id)!
				const row = biomart.rows.get(id)
				if (row) ev.biomart = row
			}
		}

		// Merge external IDs (REST xrefs when ok; BioMart rows for recovered genes).
		for (const id of uniqueIds) {
			const ev = evidence.get(id)!
			if (ev.xrefs) {
				ev.entrezIds = [...new Set(ev.xrefs.entrez)]
				ev.uniprotAccs = [...new Set(ev.xrefs.uniprot)]
			} else if (ev.biomart) {
				ev.entrezIds = [...new Set(ev.biomart.entrezIds)]
				ev.uniprotAccs = [...new Set([...ev.biomart.swissprot, ...ev.biomart.trembl])]
			}
		}

		// Stage 4: NCBI enrichment.
		const allEntrez = [...new Set(uniqueIds.flatMap((id) => evidence.get(id)!.entrezIds))]
		let ncbiEvidence: NcbiEvidence = { records: new Map(), excluded: new Map(), mergedInto: new Map(), failedUids: new Set() }
		if (allEntrez.length > 0) {
			if (aborted()) return partial('ncbi enrichment', processed, uniqueIds.length)
			ncbiEvidence = await esummaryGenes(svc, allEntrez, species)
			if (aborted()) return partial('ncbi enrichment', processed, uniqueIds.length)
		}

		// Stage 5: UniProt enrichment.
		const allUniprot = [...new Set(uniqueIds.flatMap((id) => evidence.get(id)!.uniprotAccs))]
		let uniprotEvidence: UniprotEvidence = { entries: new Map(), failedAccessions: new Set(), unmatched: new Set(), wrongTaxon: new Map() }
		if (allUniprot.length > 0) {
			if (aborted()) return partial('uniprot enrichment', processed, uniqueIds.length)
			uniprotEvidence = await searchByAccessions(svc, allUniprot, species)
			if (aborted()) return partial('uniprot enrichment', processed, uniqueIds.length)
		}

		// Stage 6: selection, classification, rows in input order.
		const rows: Record<string, string>[] = ids.map((originalId) => {
			const normId = originalId.replace(/\.\d+$/, '')
			const ev = evidence.get(normId)!
			return buildRow(originalId, ev, species, release, ncbiEvidence, uniprotEvidence)
		})

		const counts: Record<string, number> = {}
		let reviewCount = 0
		let evidenceIncompleteCount = 0
		for (const row of rows) {
			counts[row.mapping_status] = (counts[row.mapping_status] ?? 0) + 1
			if (row.symbol_review_required === 'yes') reviewCount++
			if (row.symbol_evidence_incomplete === 'yes') evidenceIncompleteCount++
		}

		const finishedUtc = new Date().toISOString()
		const provenance = {
			tool: 'annotate_gene_ids',
			plugin: 'gene-annotation',
			completed: true,
			startedUtc,
			finishedUtc,
			cwd: process.cwd(),
			input: { totalOccurrences: ids.length, uniqueGeneIds: uniqueIds.length },
			species: { key: species.key, ensemblName: species.ensemblName, ncbiTaxonId: species.ncbiTaxonId, biomartDataset: species.biomartDataset },
			ensemblRelease: release,
			counts,
			symbolReviewRequired: reviewCount,
			symbolEvidenceIncomplete: evidenceIncompleteCount,
			cache: {
				dir: cacheDir,
				hits: cache.stats.hits,
				misses: cache.stats.misses,
				writes: cache.stats.writes,
				policy: { ensembl: 'unlimited while release matches (release is part of the cache key)', ncbi: '24h', uniprot: '24h', biomart: '24h (release not verified for BioMart)' },
			},
			biomart: { hostUsed: biomart.hostUsed, failed: biomart.failed, reason: biomart.reason, release: biomart.hostUsed ? 'not verified' : null },
			responses: svc.manifest,
		}

		await publishOutput(outputCsv, COLUMNS as unknown as string[], rows, provenance, overwrite)

		return {
			completed: true,
			rows,
			counts,
			reviewCount,
			evidenceIncompleteCount,
			ensemblRelease: release,
			cacheStats: { dir: cacheDir, ...cache.stats },
			biomart: { hostUsed: biomart.hostUsed, failed: biomart.failed, reason: biomart.reason },
			provenance,
		}
	} finally {
		clearTimeout(timer)
	}
}

// ---------------------------------------------------------------------------
// Row construction
// ---------------------------------------------------------------------------

function buildRow(
	originalId: string,
	ev: GeneEvidence,
	species: SpeciesConfig,
	release: string,
	ncbiEvidence: NcbiEvidence,
	uniprotEvidence: UniprotEvidence,
): Record<string, string> {
	const notes: string[] = []
	const entrezAll = ev.entrezIds
	const uniprotAll = ev.uniprotAccs

	// NCBI evidence state and candidates.
	let ncbiState: 'ok' | 'failed' = 'ok'
	for (const uid of entrezAll) {
		if (ncbiEvidence.failedUids.has(uid) || ncbiEvidence.failedUids.has(ncbiEvidence.mergedInto.get(uid) ?? uid)) {
			ncbiState = 'failed'
		}
	}
	const ncbiRecords = namingRecords(ncbiEvidence, entrezAll)
	const ncbiSymbols = [...new Set(ncbiRecords.map((r) => r.symbol).filter(Boolean))]
	const ncbiDescriptions = [...new Set(ncbiRecords.map((r) => r.description).filter(Boolean))]
	for (const [uid, reason] of ncbiEvidence.excluded) {
		if (entrezAll.includes(uid)) notes.push(`NCBI Gene ${uid} excluded: ${reason}`)
	}
	for (const [orig, current] of ncbiEvidence.mergedInto) {
		if (entrezAll.includes(orig)) notes.push(`NCBI Gene ${orig} merged into ${current}`)
	}

	// UniProt evidence state and candidates.
	let uniprotState: 'ok' | 'failed' = 'ok'
	for (const acc of uniprotAll) {
		if (uniprotEvidence.failedAccessions.has(acc)) uniprotState = 'failed'
	}
	const uniprotSymbols = primaryGeneNames(uniprotEvidence, uniprotAll)
	const activeEntries = uniprotAll
		.map((acc) => uniprotEvidence.entries.get(acc))
		.filter((e): e is NonNullable<typeof e> => Boolean(e?.active))
	const uniprotProteinNames = [...new Set(activeEntries.flatMap((e) => e.proteinNames).filter(Boolean))]
	const uniprotReviewStatus = [...new Set(activeEntries.map((e) => e.entryType).filter(Boolean))]
	const inactiveAccs = [...new Set(uniprotAll.filter((acc) => uniprotEvidence.entries.get(acc) && !uniprotEvidence.entries.get(acc)!.active))]
	const wrongTaxonAccs = uniprotAll.filter((acc) => uniprotEvidence.wrongTaxon.has(acc))
	for (const acc of wrongTaxonAccs) notes.push(`UniProt ${acc} excluded: ${uniprotEvidence.wrongTaxon.get(acc)}`)
	if (inactiveAccs.length > 0) {
		notes.push(`Inactive UniProt references excluded from symbol assignment: ${inactiveAccs.join('; ')}`)
	}

	// Ensembl candidates: REST display_name + BioMart external_gene_name.
	const ensemblCandidates = [...new Set([ev.model?.displayName ?? '', ...(ev.biomart?.externalGeneNames ?? [])].filter(Boolean))]

	const selection = selectSymbol({ ncbiState, ncbiCandidates: ncbiSymbols, ensemblCandidates, uniprotState, uniprotCandidates: uniprotSymbols })

	const refsStateKnown = ev.xrefs !== null || ev.biomart !== null
	const status = classify({
		lookupFailed: ev.lookupFailed,
		unknownInRelease: !ev.lookupFailed && ev.model === null,
		symbol: selection.symbol,
		multiple: selection.multiple,
		entrezIds: entrezAll,
		uniprotAccs: uniprotAll,
		refsStateKnown,
	})

	if (ev.lookupFailed) notes.push(`Ensembl gene lookup failed: ${ev.lookupReason}`)
	if (ev.xrefsFailed && !ev.biomart) notes.push('External reference lookup failed (Ensembl REST xrefs and BioMart recovery)')
	if (ncbiState === 'failed') notes.push('NCBI Gene lookup failed after retries; symbol evidence incomplete')
	if (uniprotState === 'failed') notes.push('UniProt lookup failed after retries')

	const ncbiGeneIdsAll = [...new Set([...entrezAll, ...entrezAll.map((uid) => ncbiEvidence.mergedInto.get(uid) ?? '').filter(Boolean)])]
	const xrefSource = ev.xrefs
		? 'Ensembl REST gene/transcript/protein cross-references'
		: ev.biomart
			? 'Ensembl BioMart sscrofa_gene_ensembl'
			: ''
	const xrefRetrievedUtc = ev.xrefs ? (ev.xrefRetrievedUtc ?? '') : (ev.biomart?.retrievedUtc ?? '')

	return {
		ensembl_id: originalId,
		mapping_status: status,
		gene_symbol: selection.symbol,
		symbol_source: selection.source,
		symbol_review_required: selection.review ? 'yes' : 'no',
		species: ev.model?.species ?? species.ensemblName,
		assembly: ev.model?.assemblyName ?? '',
		biotype: ev.model?.biotype ?? '',
		ensembl_version: ev.model?.version !== null && ev.model?.version !== undefined ? String(ev.model.version) : '',
		ensembl_display_name: ev.model?.displayName ?? '',
		ensembl_description: ev.model?.description ?? '',
		ensembl_ncbi_xref_ids: ev.xrefs ? ev.xrefs.entrez.join('; ') : '',
		ncbi_gene_ids: ncbiGeneIdsAll.join('; '),
		ncbi_gene_symbols: ncbiSymbols.join('; '),
		ncbi_descriptions: ncbiDescriptions.join('; '),
		uniprot_accessions: uniprotAll.join('; '),
		uniprot_gene_symbols: uniprotSymbols.join('; '),
		uniprot_protein_names: uniprotProteinNames.join('; '),
		uniprot_review_status: uniprotReviewStatus.join('; '),
		uniprot_inactive_accessions: inactiveAccs.join('; '),
		chromosome_or_scaffold: ev.model?.seqRegionName ?? '',
		start: ev.model?.start !== null && ev.model?.start !== undefined ? String(ev.model.start) : '',
		end: ev.model?.end !== null && ev.model?.end !== undefined ? String(ev.model.end) : '',
		strand: ev.model?.strand !== null && ev.model?.strand !== undefined ? String(ev.model.strand) : '',
		ensembl_url: ev.model ? `https://www.ensembl.org/${species.urlSpecies}/Gene/Summary?g=${ev.normId}` : '',
		ncbi_urls: ncbiGeneIdsAll.map((uid) => `https://www.ncbi.nlm.nih.gov/gene/${uid}`).join('; '),
		uniprot_urls: uniprotAll.map((acc) => `https://www.uniprot.org/uniprotkb/${acc}`).join('; '),
		ensembl_release: release,
		xref_lookup_source: xrefSource,
		xref_retrieved_utc: xrefRetrievedUtc,
		retrieved_utc: ev.model?.retrievedUtc ?? '',
		notes: notes.join('; '),
		symbol_evidence_incomplete: selection.evidenceIncomplete ? 'yes' : '',
	}
}

// ---------------------------------------------------------------------------
// Output preflight and staged no-clobber publication
// ---------------------------------------------------------------------------

export async function preflightOutput(outputCsv: string, overwrite: boolean): Promise<void> {
	const sidecar = sidecarPath(outputCsv)
	await mkdir(dirname(outputCsv), { recursive: true })
	if (!overwrite) {
		for (const path of [outputCsv, sidecar]) {
			let exists = false
			try {
				await stat(path)
				exists = true
			} catch {
				exists = false
			}
			if (exists) throw new Error(`Refusing to overwrite existing file ${path}. Pass overwrite=true to replace it.`)
		}
	}
}

function sidecarPath(outputCsv: string): string {
	return `${outputCsv}.provenance.json`
}

/**
 * Stage complete files in the destination directory, then publish with link()
 * (which fails atomically if the destination exists — plain rename would
 * silently replace). The sidecar goes last, carrying the CSV hash, and acts as
 * the completion marker. Both files are reopened and validated afterwards.
 */
export async function publishOutput(
	outputCsv: string,
	columns: string[],
	rows: Record<string, string>[],
	provenance: Record<string, unknown>,
	overwrite: boolean,
): Promise<void> {
	const sidecar = sidecarPath(outputCsv)
	const dir = dirname(outputCsv)
	const csvText = writeCsv([columns, ...rows.map((row) => columns.map((c) => row[c] ?? ''))])
	const sha = createHash('sha256').update(csvText, 'utf8').digest('hex')
	const sidecarText = JSON.stringify({ ...provenance, output: { csv: outputCsv, sha256: sha, rows: rows.length } }, null, '\t')

	if (overwrite) {
		await rm(outputCsv, { force: true })
		await rm(sidecar, { force: true })
	}

	const csvTmp = join(dir, `.tmp-${randomUUID()}.csv`)
	await writeFile(csvTmp, csvText, 'utf8')
	try {
		await link(csvTmp, outputCsv)
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		if (message.includes('EEXIST')) {
			throw new Error(`Refusing to overwrite existing file ${outputCsv}. Pass overwrite=true to replace it.`)
		}
		try {
			await rm(outputCsv, { force: true })
		} catch {}
		throw new Error(`Could not publish output CSV (${message}). An incomplete pair may exist; the staged copy was ${csvTmp}.`)
	} finally {
		await rm(csvTmp, { force: true })
	}

	const sidecarTmp = join(dir, `.tmp-${randomUUID()}.json`)
	await writeFile(sidecarTmp, sidecarText, 'utf8')
	try {
		await link(sidecarTmp, sidecar)
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		try {
			await rm(outputCsv, { force: true })
		} catch {}
		throw new Error(`Provenance sidecar could not be published (${message}); the CSV was removed to avoid an incomplete pair.`)
	} finally {
		await rm(sidecarTmp, { force: true })
	}

	// Reopen and validate both published files.
	const csvCheck = await readFile(outputCsv, 'utf8')
	const lineCount = csvCheck.trimEnd().split('\n').length
	if (lineCount !== rows.length + 1) {
		throw new Error(`Published CSV does not round-trip: expected ${rows.length + 1} lines, reopened ${lineCount}.`)
	}
	const sidecarCheck = JSON.parse(await readFile(sidecar, 'utf8')) as { output?: { sha256?: string } }
	if (sidecarCheck.output?.sha256 !== sha) {
		throw new Error('Published provenance sidecar does not match the CSV hash.')
	}
}
