/**
 * Unit tests for map_gene_orthologues' pure layer: homolog-prefix
 * derivation, query construction, TSV parsing (one-to-many preservation,
 * recognized-empty vs unrecognized distinction, Query ERROR handling), and
 * species/release validation.
 *
 * Run from the plugin directory: node tests/ortho-unit.ts
 */

import assert from 'node:assert/strict'
import {
	buildOrthoQuery,
	homologPrefix,
	ORTHO_SPECIES,
	parseOrthoTsv,
	resolveOrthoSpecies,
	validateOrthoTsv,
} from '../lib/orthologues.ts'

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

const pig = ORTHO_SPECIES.sus_scrofa
const human = ORTHO_SPECIES.hsapiens

check('homolog prefix derives from the target dataset', () => {
	assert.equal(homologPrefix(human), 'hsapiens')
	assert.equal(homologPrefix(pig), 'sscrofa')
})

check('query uses the source dataset with target homolog attributes and keeps every row', () => {
	const q = buildOrthoQuery(pig, human, ['ENSSSCG00000030300'])
	assert.match(q, /<Dataset name="sscrofa_gene_ensembl">/)
	assert.match(q, /<Attribute name="hsapiens_homolog_ensembl_gene"\/>/)
	assert.match(q, /<Attribute name="hsapiens_homolog_orthology_type"\/>/)
	assert.match(q, /<Attribute name="hsapiens_homolog_perc_id_r1"\/>/)
	assert.match(q, /uniqueRows="0"/)
	assert.match(q, /completionStamp="1"/)
	assert.match(q, /<Filter name="ensembl_gene_id" value="ENSSSCG00000030300"\/>/)
})

check('reverse direction mirrors the attributes', () => {
	const q = buildOrthoQuery(human, pig, ['ENSG00000139618'])
	assert.match(q, /<Dataset name="hsapiens_gene_ensembl">/)
	assert.match(q, /<Attribute name="sscrofa_homolog_ensembl_gene"\/>/)
})

// All TSV bodies below carry the terminal [success] completion stamp the
// service appends when completionStamp="1" is requested.
const STAMP = '[success]'

check('parse preserves one-to-many relationships verbatim', () => {
	const body = [
		'Gene stable ID\tGene name\tHuman gene stable ID\tHuman gene name\tHuman homology type\tHuman orthology confidence [0 low, 1 high]\t%id. target\t%id. query',
		'ENSSSCG00000030300\t\tENSG00000125144\tMT1G\tortholog_one2many\t0\t93.4426\t91.9355',
		'ENSSSCG00000030300\t\tENSG00000125148\tMT2A\tortholog_one2many\t1\t96.7213\t96.7213',
		STAMP,
	].join('\n')
	const parsed = parseOrthoTsv(body, human, '2026-10-21T00:00:00.000Z')
	assert.equal(parsed.relationships.length, 2)
	assert.equal(parsed.relationships[0].targetId, 'ENSG00000125144')
	assert.equal(parsed.relationships[1].targetId, 'ENSG00000125148')
	assert.equal(parsed.relationships[1].confidence, '1')
	assert.equal(parsed.relationships[0].orthologyType, 'ortholog_one2many')
	assert.equal(parsed.recognizedEmpty.size, 0)
	assert.equal(validateOrthoTsv(body, human), null)
})

check('parse distinguishes recognized-without-orthologue from unrecognized IDs', () => {
	const body = [
		'H1\tH2\tH3\tH4\tH5\tH6\tH7\tH8',
		'ENSSSCG00000000104\t\t\t\t\t\t\t',
		STAMP,
	].join('\n')
	const parsed = parseOrthoTsv(body, human, '2026-10-21T00:00:00.000Z')
	assert.equal(parsed.relationships.length, 0)
	assert.ok(parsed.recognizedEmpty.has('ENSSSCG00000000104'))
	// ENSSSCG99999999999 has no row at all: absent from both sets.
	assert.ok(!parsed.recognizedEmpty.has('ENSSSCG99999999999'))
})

check('parse records the source symbol from empty rows', () => {
	const body = [
		'H1\tH2\tH3\tH4\tH5\tH6\tH7\tH8',
		'ENSSSCG00000000001\tBRCA2\t\t\t\t\t\t',
		STAMP,
	].join('\n')
	const parsed = parseOrthoTsv(body, human, '2026-10-21T00:00:00.000Z')
	assert.equal(parsed.sourceSymbols.get('ENSSSCG00000000001'), 'BRCA2')
	assert.ok(parsed.recognizedEmpty.has('ENSSSCG00000000001'))
})

check('parse rejects Query ERROR bodies instead of mapping them', () => {
	assert.throws(() => parseOrthoTsv('Query ERROR: caught exception: no dataset\n', human, 't'), /BioMart query error/)
	assert.match(validateOrthoTsv('Query ERROR: caught exception: no dataset\n', human) ?? '', /BioMart query error/)
})

check('parse rejects wrong-column bodies instead of mapping them', () => {
	const body = ['Gene stable ID\tGene name', 'ENSSSCG00000000104\tX', STAMP].join('\n')
	assert.throws(() => parseOrthoTsv(body, human, 't'), /expected 8/)
})

check('parse rejects empty bodies', () => {
	assert.throws(() => parseOrthoTsv('', human, 't'), /empty body/)
})

check('parse rejects a truncated body missing the [success] stamp', () => {
	const truncated = [
		'Gene stable ID\tGene name\tHuman gene stable ID\tHuman gene name\tHuman homology type\tHuman orthology confidence [0 low, 1 high]\t%id. target\t%id. query',
		'ENSSSCG00000030300\t\tENSG00000125144\tMT1G\tortholog_one2many\t0\t93.4426\t91.9355',
	].join('\n')
	assert.throws(() => parseOrthoTsv(truncated, human, 't'), /missing terminal \[success\] stamp/)
})

check('parse rejects a truncated data row instead of dropping it silently', () => {
	const body = [
		'H1\tH2\tH3\tH4\tH5\tH6\tH7\tH8',
		'ENSSSCG00000030300\t\tENSG00000125144\tMT1G\tortholog_one2many\t0\t93.44',
		STAMP,
	].join('\n')
	assert.throws(() => parseOrthoTsv(body, human, 't'), /data row has 7 columns/)
})

check('parse rejects an empty-target row with non-empty homolog fields (ambiguous, not absence)', () => {
	const body = [
		'H1\tH2\tH3\tH4\tH5\tH6\tH7\tH8',
		'ENSSSCG00000000104\t\t\tMT1G\tortholog_one2many\t1\t93.44\t91.93',
		STAMP,
	].join('\n')
	assert.throws(() => parseOrthoTsv(body, human, 't'), /ambiguous, not treated as absence/)
})

check('parse rejects a target ID outside the target species pattern', () => {
	const body = [
		'H1\tH2\tH3\tH4\tH5\tH6\tH7\tH8',
		'ENSSSCG00000030300\t\tENSMUSG00000012345\tX\tortholog_one2many\t1\t93.44\t91.93',
		STAMP,
	].join('\n')
	assert.throws(() => parseOrthoTsv(body, human, 't'), /outside the Homo sapiens/)
})

check('species resolution accepts both keys and rejects the rest', () => {
	assert.equal(resolveOrthoSpecies(undefined, 'source', 'sus_scrofa').key, 'sus_scrofa')
	assert.equal(resolveOrthoSpecies('hsapiens', 'target', 'hsapiens').key, 'hsapiens')
	assert.throws(() => resolveOrthoSpecies('mus_musculus', 'source', 'sus_scrofa'), /Unsupported source species/)
})

check('ID patterns accept versions and reject cross-species IDs', () => {
	assert.ok(pig.idPattern.test('ENSSSCG00000030300'))
	assert.ok(pig.idPattern.test('ENSSSCG00000030300.5'))
	assert.ok(!pig.idPattern.test('ENSG00000125148'))
	assert.ok(human.idPattern.test('ENSG00000125148'))
})

if (failures > 0) {
	console.log(`${failures} failure(s)`)
	process.exit(1)
}
console.log('all ortho unit tests passed')
