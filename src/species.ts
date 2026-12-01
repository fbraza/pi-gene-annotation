/**
 * Species registry and gene-ID helpers. Each entry is verified end-to-end for the uses it lists;
 * unsupported species are rejected with the supported list rather than guessed.
 */

export type SpeciesUse = 'annotation' | 'orthologues'

export interface Species {
	key: string
	label: string
	/** Ensembl REST species name, asserted on every gene model */
	ensemblName: string
	/** NCBI taxonomy ID asserted on every NCBI/UniProt record used */
	ncbiTaxonId: number
	biomartDataset: string
	/** Anchored pattern for this species' Ensembl stable gene IDs (version suffix tolerated) */
	idPattern: RegExp
	exampleId: string
	/** Ensembl web URL species fragment, e.g. Sus_scrofa */
	urlSpecies: string
	/** Uses verified for this species */
	uses: readonly SpeciesUse[]
}

export const SPECIES: Readonly<Record<string, Species>> = {
	sus_scrofa: {
		key: 'sus_scrofa',
		label: 'Sus scrofa (pig)',
		ensemblName: 'sus_scrofa',
		ncbiTaxonId: 9823,
		biomartDataset: 'sscrofa_gene_ensembl',
		idPattern: /^ENSSSCG\d{11}(?:\.\d+)?$/,
		exampleId: 'ENSSSCG00000014540',
		urlSpecies: 'Sus_scrofa',
		uses: ['annotation', 'orthologues'],
	},
	hsapiens: {
		key: 'hsapiens',
		label: 'Homo sapiens (human)',
		ensemblName: 'homo_sapiens',
		ncbiTaxonId: 9606,
		biomartDataset: 'hsapiens_gene_ensembl',
		idPattern: /^ENSG\d{11}(?:\.\d+)?$/,
		exampleId: 'ENSG00000139618',
		urlSpecies: 'Homo_sapiens',
		uses: ['orthologues'],
	},
}

/** Resolve a species key for one use; `role` only names the parameter in errors. */
export function resolveSpecies(name: string | undefined, use: SpeciesUse, fallback: string, role = 'species'): Species {
	const key = (name ?? fallback).trim().toLowerCase()
	const species = SPECIES[key]
	if (!species?.uses.includes(use)) {
		const supported = Object.values(SPECIES).filter((s) => s.uses.includes(use)).map((s) => s.key)
		throw new Error(`Unsupported ${role} '${String(name)}' for ${use}. Supported: ${supported.join(', ')}.`)
	}
	return species
}

/** Ensembl stable ID without its version suffix (ENSSSCG00000014540.5 -> ENSSSCG00000014540). */
export function stripVersion(id: string): string {
	return id.replace(/\.\d+$/, '')
}

/** Unversioned IDs, each once, in first-seen order. */
export function uniqueGeneIds(ids: readonly string[]): string[] {
	return [...new Set(ids.map(stripVersion))]
}

/** Throw when any ID does not match the species' Ensembl gene ID pattern. */
export function assertSpeciesIds(ids: readonly string[], species: Species): void {
	const invalid = ids.filter((id) => !species.idPattern.test(id))
	if (invalid.length === 0) return
	const sample = invalid.slice(0, 5).join(', ') + (invalid.length > 5 ? ', ...' : '')
	throw new Error(
		`${invalid.length} of ${ids.length} IDs do not match the ${species.label} Ensembl gene ID pattern (e.g. ${species.exampleId}): ${sample}`,
	)
}
