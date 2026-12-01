/** BioMart Compara query construction and response validation (pure). */

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildOrthoQuery, parseOrthoTsv, validateOrthoTsv } from '../src/sources/compara.ts'
import { SPECIES } from '../src/species.ts'
import { COMPARA_BODY, COMPARA_HEADER, DDX17, MT2B, UNKNOWN } from './helpers.ts'

const pig = SPECIES.sus_scrofa!
const human = SPECIES.hsapiens!

test('queries use the source dataset with target homolog attributes and keep every relationship row', () => {
	const query = buildOrthoQuery(pig, human, [MT2B, DDX17])
	assert.match(query, /<Dataset name="sscrofa_gene_ensembl">/)
	assert.match(query, /hsapiens_homolog_ensembl_gene/)
	assert.match(query, /uniqueRows="0"/)
	assert.match(query, /completionStamp="1"/)
	assert.match(query, new RegExp(`value="${MT2B},${DDX17}"`))
	// The reverse direction mirrors the attributes.
	assert.match(buildOrthoQuery(human, pig, ['ENSG00000125148']), /<Dataset name="hsapiens_gene_ensembl">[\s\S]*sscrofa_homolog_ensembl_gene/)
})

test('parsing keeps one-to-many verbatim and tells recognized-without-orthologue from unrecognized', () => {
	const evidence = parseOrthoTsv(COMPARA_BODY.join('\n'), human, [MT2B, DDX17, UNKNOWN], 't')
	const mt2b = evidence.get(MT2B)!
	assert.deepEqual(mt2b.relationships.map((r) => [r.targetSymbol, r.orthologyType, r.confidence]), [
		['MT1G', 'ortholog_one2many', '0'],
		['MT2A', 'ortholog_one2many', '1'],
	])
	assert.deepEqual({ ...evidence.get(DDX17)!, relationships: [] }, { relationships: [], recognized: true, sourceSymbol: 'DDX17', retrievedUtc: 't' })
	assert.equal(evidence.get(UNKNOWN)!.recognized, false)
})

test('only complete, well-formed responses are accepted; everything else is retried, never mapped', () => {
	const body = (...rows: string[]) => [COMPARA_HEADER, ...rows, '[success]'].join('\n')
	const rejected: Array<[string, string, RegExp]> = [
		['Query ERROR', 'Query ERROR: caught exception', /BioMart query error/],
		['empty', '', /empty body/],
		['truncated (no completion stamp)', COMPARA_BODY.slice(0, -1).join('\n'), /missing terminal \[success\] stamp/],
		['wrong-width header', ['Gene stable ID\tGene name', '[success]'].join('\n'), /header has 2 columns/],
		['truncated data row', body(`${MT2B}\tMT-2B\tENSG00000125144`), /data row has 3 columns/],
		['empty target with homolog fields (ambiguous)', body(`${MT2B}\t\t\tMT1G\tortholog_one2many\t0\t93\t91`), /ambiguous/],
		['target outside the target species', body(`${MT2B}\t\tENSSSCG00000000001\tX\tortholog_one2one\t1\t90\t90`), /outside the Homo sapiens/],
	]
	for (const [name, text, reason] of rejected) assert.match(validateOrthoTsv(text, human) ?? 'accepted', reason, name)
	assert.equal(validateOrthoTsv(COMPARA_BODY.join('\n'), human), null)
})
