/**
 * Pure-function tests for the gene-annotation plugin's user-approved policies:
 * symbol selection (NCBI > Ensembl > UniProt, tentative lower-source
 * assignment with symbol_evidence_incomplete, multiple-candidate blanking,
 * cross-source disagreement and alias-ambiguity review), status
 * classification, NCBI merge/withdrawal handling, and CSV contracts.
 *
 * Run from the plugin directory: node tests/unit.ts
 */

import assert from 'node:assert/strict'
import { selectSymbol, classify } from '../lib/annotate.ts'
import { namingRecords, type NcbiEvidence } from '../lib/ncbi.ts'
import { parseCsv, writeCsv, extractColumn } from '../lib/csv.ts'

let failures = 0
function check(name: string, fn: () => void): void {
	try {
		fn()
		console.log(`ok   ${name}`)
	} catch (err) {
		failures++
		console.log(`FAIL ${name}: ${err instanceof Error ? err.message : String(err)}`)
	}
}

// --- selectSymbol ----------------------------------------------------------

check('NCBI single candidate wins outright', () => {
	const s = selectSymbol({ ncbiState: 'ok', ncbiCandidates: ['FTH1'], ensemblCandidates: ['FTH1'], uniprotState: 'ok', uniprotCandidates: ['FTH1'] })
	assert.equal(s.symbol, 'FTH1')
	assert.equal(s.source, 'NCBI Gene')
	assert.equal(s.review, false)
	assert.equal(s.evidenceIncomplete, false)
})

check('multiple NCBI candidates: blank symbol, source kept, review flag (H2BC10;H2BC8)', () => {
	const s = selectSymbol({ ncbiState: 'ok', ncbiCandidates: ['H2BC10', 'H2BC8'], ensemblCandidates: [], uniprotState: 'ok', uniprotCandidates: [] })
	assert.equal(s.symbol, '')
	assert.equal(s.source, 'NCBI Gene')
	assert.equal(s.multiple, true)
	assert.equal(s.review, true)
})

check('NCBI FAILED + Ensembl candidate: tentative assignment flagged evidence_incomplete (user policy)', () => {
	const s = selectSymbol({ ncbiState: 'failed', ncbiCandidates: [], ensemblCandidates: ['FTH1'], uniprotState: 'ok', uniprotCandidates: [] })
	assert.equal(s.symbol, 'FTH1')
	assert.equal(s.source, 'Ensembl')
	assert.equal(s.evidenceIncomplete, true)
	assert.equal(s.review, false)
})

check('NCBI ok but EMPTY + UniProt candidate: ordinary fall-through, NO evidence_incomplete (prototype semantics)', () => {
	const s = selectSymbol({ ncbiState: 'ok', ncbiCandidates: [], ensemblCandidates: [], uniprotState: 'ok', uniprotCandidates: ['FTH1'] })
	assert.equal(s.symbol, 'FTH1')
	assert.equal(s.source, 'UniProt')
	assert.equal(s.evidenceIncomplete, false)
})

check('NCBI failed and no other candidates: no symbol, evidence_incomplete retained', () => {
	const s = selectSymbol({ ncbiState: 'failed', ncbiCandidates: [], ensemblCandidates: [], uniprotState: 'ok', uniprotCandidates: [] })
	assert.equal(s.symbol, '')
	assert.equal(s.evidenceIncomplete, true)
})

check('cross-source disagreement sets review even with a single chosen symbol', () => {
	const s = selectSymbol({ ncbiState: 'ok', ncbiCandidates: ['FTH1'], ensemblCandidates: [], uniprotState: 'ok', uniprotCandidates: ['FTMT'] })
	assert.equal(s.symbol, 'FTH1')
	assert.equal(s.review, true)
})

check('ambiguous aliasing in another source sets review (TIMP2 + TIMP-2 both listed by UniProt)', () => {
	const s = selectSymbol({ ncbiState: 'ok', ncbiCandidates: ['TIMP2'], ensemblCandidates: [], uniprotState: 'ok', uniprotCandidates: ['TIMP2', 'TIMP-2'] })
	assert.equal(s.symbol, 'TIMP2')
	assert.equal(s.review, true)
})

check('single matching alias in another source does not set review', () => {
	const s = selectSymbol({ ncbiState: 'ok', ncbiCandidates: ['FTH1'], ensemblCandidates: ['FTH1'], uniprotState: 'ok', uniprotCandidates: ['FTH1'] })
	assert.equal(s.review, false)
})

check('failed UniProt does not block an NCBI-derived symbol (no tentative flag; failure recorded separately)', () => {
	const s = selectSymbol({ ncbiState: 'ok', ncbiCandidates: ['FTH1'], ensemblCandidates: [], uniprotState: 'failed', uniprotCandidates: [] })
	assert.equal(s.symbol, 'FTH1')
	assert.equal(s.source, 'NCBI Gene')
	assert.equal(s.evidenceIncomplete, false)
})

// --- classify ---------------------------------------------------------------

const base = { lookupFailed: false, unknownInRelease: false, symbol: '', multiple: false, entrezIds: [] as string[], uniprotAccs: [] as string[], refsStateKnown: true }

check('named_pig_gene', () => {
	assert.equal(classify({ ...base, symbol: 'FTH1' }), 'named_pig_gene')
})

check('locus_symbol_only for LOC#### symbols', () => {
	assert.equal(classify({ ...base, symbol: 'LOC100510930' }), 'locus_symbol_only')
})

check('reference_without_gene_symbol when refs exist but no symbol', () => {
	assert.equal(classify({ ...base, entrezIds: ['397030'] }), 'reference_without_gene_symbol')
	assert.equal(classify({ ...base, uniprotAccs: ['A0A287AL10'] }), 'reference_without_gene_symbol')
})

check('unnamed_ensembl_gene_model when no symbol, no refs, refs state known', () => {
	assert.equal(classify({ ...base }), 'unnamed_ensembl_gene_model')
})

check('unresolved_sources_failed when xrefs AND BioMart both unavailable (no false unnamed)', () => {
	assert.equal(classify({ ...base, refsStateKnown: false }), 'unresolved_sources_failed')
})

check('multiple_symbols_review beats reference_only', () => {
	assert.equal(classify({ ...base, multiple: true, entrezIds: ['1'] }), 'multiple_symbols_review')
})

check('unknown_id and lookup_failed take precedence', () => {
	assert.equal(classify({ ...base, unknownInRelease: true }), 'unknown_id')
	assert.equal(classify({ ...base, lookupFailed: true, entrezIds: ['1'] }), 'lookup_failed')
})

// --- namingRecords (NCBI merges / withdrawals) ------------------------------

function ncbiEv(records: Array<{ uid: string; symbol?: string; status?: string; currentid?: string }>, merged: Array<[string, string]> = [], failed: string[] = []): NcbiEvidence {
	const map = new Map()
	for (const r of records) {
		map.set(r.uid, { uid: r.uid, symbol: r.symbol ?? '', description: '', status: r.status ?? '', currentid: r.currentid ?? '', taxonId: 9823, organism: 'Sus scrofa' })
	}
	return { records: map, excluded: new Map(), mergedInto: new Map(merged), failedUids: new Set(failed) }
}

check('live record contributes its symbol', () => {
	const ev = ncbiEv([{ uid: '397030', symbol: 'FTH1' }])
	assert.deepEqual(namingRecords(ev, ['397030']).map((r) => r.symbol), ['FTH1'])
})

check('merged id resolves through currentid target', () => {
	const ev = ncbiEv([
		{ uid: '100155138', symbol: 'LOC100155138', currentid: '100510930' },
		{ uid: '100510930', symbol: 'FAM3D' },
	], [['100155138', '100510930']])
	assert.deepEqual(namingRecords(ev, ['100155138']).map((r) => r.symbol), ['FAM3D'])
})

check('merged-away original never contributes its stale symbol directly', () => {
	const ev = ncbiEv([
		{ uid: '100155138', symbol: 'LOC100155138', currentid: '100510930' },
		{ uid: '100510930', symbol: 'FAM3D' },
	])
	assert.deepEqual(namingRecords(ev, ['100155138']), [])
})

check('withdrawn record without replacement is not naming evidence', () => {
	const ev = ncbiEv([{ uid: '1', symbol: 'STALE', status: '2' }])
	assert.deepEqual(namingRecords(ev, ['1']), [])
})

check('failed uid batch excludes those records', () => {
	const ev = ncbiEv([{ uid: '397030', symbol: 'FTH1' }], [], ['397030'])
	assert.deepEqual(namingRecords(ev, ['397030']), [])
})

// --- CSV round-trip and column extraction -----------------------------------

check('writeCsv/parseCsv round-trip incl. quotes, commas, newlines', () => {
	const rows = [
		['a', 'b'],
		['plain', 'with,comma'],
		['with "quotes"', 'line\nbreak'],
		['', 'trailing'],
	]
	assert.deepEqual(parseCsv(writeCsv(rows)), rows)
})

check('extractColumn finds the column and rejects blanks with row numbers', () => {
	const col = extractColumn('x,y\nENSSSCG00000014540,1\nENSSSCG00000048856,2\n', 'x')
	assert.deepEqual(col.values, ['ENSSSCG00000014540', 'ENSSSCG00000048856'])
	assert.throws(() => extractColumn('x,y\n,1\n', 'x'), /Blank cell .* row 1/)
})

check('extractColumn rejects missing and duplicate headers', () => {
	assert.throws(() => extractColumn('a,b\n1,2\n', 'x'), /not found/)
	assert.throws(() => extractColumn('x,x\n1,2\n', 'x'), /appears 2 times/)
})

// ---------------------------------------------------------------------------

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
