/**
 * Annotation policies (user-approved), as pure functions.
 *
 * Symbol chain: NCBI Gene > Ensembl display name > UniProt primary gene name.
 * - A source that FAILED is skipped and the row is flagged symbol_evidence_incomplete; a lower
 *   source may then supply a tentative symbol.
 * - A source that answered with zero candidates falls through without a flag.
 * - Multiple candidates at the chosen level leave the symbol blank (multiple_symbols_review).
 * - Review is also required for cross-source disagreement, or ambiguous aliasing in another source
 *   (e.g. UniProt listing both TIMP2 and TIMP-2).
 */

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

export const MAPPING_STATUSES = [
	'named_pig_gene',
	'locus_symbol_only',
	'reference_without_gene_symbol',
	'unnamed_ensembl_gene_model',
	'multiple_symbols_review',
	'unknown_id',
	'lookup_failed',
	'unresolved_sources_failed',
] as const

export type MappingStatus = (typeof MAPPING_STATUSES)[number]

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

export function classify(input: ClassifyInput): MappingStatus {
	if (input.lookupFailed) return 'lookup_failed'
	if (input.unknownInRelease) return 'unknown_id'
	if (input.symbol) return /^LOC\d+$/i.test(input.symbol) ? 'locus_symbol_only' : 'named_pig_gene'
	if (input.multiple) return 'multiple_symbols_review'
	if (!input.refsStateKnown) return 'unresolved_sources_failed'
	if (input.entrezIds.length > 0 || input.uniprotAccs.length > 0) return 'reference_without_gene_symbol'
	return 'unnamed_ensembl_gene_model'
}
