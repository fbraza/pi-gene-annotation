/** The user-approved annotation policies, as pure functions. */

import assert from 'node:assert/strict'
import test from 'node:test'

import { extractColumn, parseCsv, writeCsv } from '../src/csv.ts'
import { classify, selectSymbol, type ClassifyInput, type SelectionInput } from '../src/pipeline/policy.ts'
import { namingRecords, type NcbiEvidence, type NcbiRecord } from '../src/sources/ncbi.ts'
import { resolveSpecies, SPECIES } from '../src/species.ts'

const ok = (candidates: string[]) => ({ state: 'ok' as const, candidates })
const failed = { state: 'failed' as const, candidates: [] }

function select(ncbi: { state: 'ok' | 'failed'; candidates: string[] }, ensembl: string[], uniprot: { state: 'ok' | 'failed'; candidates: string[] }) {
	const input: SelectionInput = {
		ncbiState: ncbi.state,
		ncbiCandidates: ncbi.candidates,
		ensemblCandidates: ensembl,
		uniprotState: uniprot.state,
		uniprotCandidates: uniprot.candidates,
	}
	return selectSymbol(input)
}

test('symbol selection follows NCBI Gene > Ensembl > UniProt with the review and evidence flags', () => {
	const cases: Array<[string, ReturnType<typeof select>, Partial<ReturnType<typeof select>>]> = [
		['NCBI single candidate wins', select(ok(['FTH1']), ['FTH1'], ok(['FTH1'])), { symbol: 'FTH1', source: 'NCBI Gene', review: false, evidenceIncomplete: false }],
		['multiple candidates blank the symbol and keep the source', select(ok(['H2BC10', 'H2BC8']), [], ok([])), { symbol: '', source: 'NCBI Gene', review: true, multiple: true }],
		['a FAILED source yields a tentative lower symbol, flagged', select(failed, ['FTH1X'], ok([])), { symbol: 'FTH1X', source: 'Ensembl', evidenceIncomplete: true }],
		['an EMPTY source falls through without a flag', select(ok([]), [], ok(['TIMP2'])), { symbol: 'TIMP2', source: 'UniProt', evidenceIncomplete: false }],
		['failed with no other candidates keeps the flag', select(failed, [], ok([])), { symbol: '', evidenceIncomplete: true }],
		['cross-source disagreement requires review', select(ok(['FTH1']), ['FTH2'], ok([])), { symbol: 'FTH1', review: true }],
		['ambiguous aliasing elsewhere requires review', select(ok(['TIMP2']), [], ok(['TIMP2', 'TIMP-2'])), { review: true }],
		['a single matching alias elsewhere does not', select(ok(['TIMP2']), [], ok(['TIMP2'])), { review: false }],
		['a failed lower source does not taint a higher symbol', select(ok(['FTH1']), [], failed), { symbol: 'FTH1', evidenceIncomplete: false }],
	]
	for (const [name, actual, expected] of cases) assert.deepEqual({ ...actual, ...expected }, actual, name)
})

test('status classification never reads failed lookups as absence', () => {
	const base: ClassifyInput = { lookupFailed: false, unknownInRelease: false, symbol: '', multiple: false, entrezIds: [], uniprotAccs: [], refsStateKnown: true }
	const cases: Array<[Partial<ClassifyInput>, string]> = [
		[{ symbol: 'FTH1' }, 'named_pig_gene'],
		[{ symbol: 'LOC100515592' }, 'locus_symbol_only'],
		[{ entrezIds: ['1'] }, 'reference_without_gene_symbol'],
		[{}, 'unnamed_ensembl_gene_model'],
		[{ refsStateKnown: false }, 'unresolved_sources_failed'],
		[{ multiple: true, entrezIds: ['1'] }, 'multiple_symbols_review'],
		[{ unknownInRelease: true, symbol: 'X' }, 'unknown_id'],
		[{ lookupFailed: true, unknownInRelease: true }, 'lookup_failed'],
	]
	for (const [input, status] of cases) assert.equal(classify({ ...base, ...input }), status, JSON.stringify(input))
})

test('NCBI naming evidence follows merges and excludes withdrawn, merged-away and failed records', () => {
	const record = (uid: string, symbol: string, extra: Partial<NcbiRecord> = {}): NcbiRecord => ({
		uid, symbol, description: '', status: '', currentid: '', taxonId: 9823, organism: 'Sus scrofa', ...extra,
	})
	const evidence: NcbiEvidence = {
		records: new Map([
			['1', record('1', 'LIVE')],
			['2', record('2', 'STALE', { currentid: '3' })],
			['3', record('3', 'CURRENT')],
			['4', record('4', 'GONE', { status: '2' })],
			['5', record('5', 'FAILED')],
			// Merged away to a record that could not be reached.
			['6', record('6', 'ORPHAN', { currentid: '7' })],
		]),
		excluded: new Map(),
		mergedInto: new Map([['2', '3']]),
		failedUids: new Set(['5']),
	}
	assert.deepEqual(namingRecords(evidence, ['1', '2', '4', '5', '6']).map((r) => r.symbol), ['LIVE', 'CURRENT'])
})

test('CSV input is strict about headers and blank cells, and output round-trips', () => {
	const grid = [['a', 'b'], ['x,"y"', 'line\nbreak']]
	assert.deepEqual(parseCsv(writeCsv(grid)), grid)
	assert.deepEqual(extractColumn('id,other\nA,1\nB,2\n', 'id').values, ['A', 'B'])
	assert.throws(() => extractColumn('id\nA\n\n', 'id'), /Blank cell in column 'id' at data row 2/)
	assert.throws(() => extractColumn('x\nA\n', 'id'), /Column 'id' not found. Available columns: x/)
	assert.throws(() => extractColumn('id,id\nA,B\n', 'id'), /appears 2 times/)
})

test('species resolution is closed per use, and ID patterns reject other species', () => {
	assert.equal(resolveSpecies(undefined, 'annotation', 'sus_scrofa').key, 'sus_scrofa')
	assert.throws(() => resolveSpecies('hsapiens', 'annotation', 'sus_scrofa'), /Supported: sus_scrofa\./)
	assert.equal(resolveSpecies('HSAPIENS', 'orthologues', 'sus_scrofa').key, 'hsapiens')
	assert.ok(SPECIES.sus_scrofa!.idPattern.test('ENSSSCG00000014540.5'))
	assert.ok(!SPECIES.sus_scrofa!.idPattern.test('ENSG00000139618'))
	assert.ok(!SPECIES.hsapiens!.idPattern.test('ENSSSCG00000014540'))
})
