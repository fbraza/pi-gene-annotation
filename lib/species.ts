/**
 * Species registry. One species per verified entry: the Ensembl REST division
 * name, the NCBI taxonomy ID used to assert every external reference, the
 * BioMart dataset, and an anchored stable-ID pattern. Unsupported species are
 * rejected with the supported list rather than guessed.
 */

export interface SpeciesConfig {
	key: string
	label: string
	/** Ensembl REST species/ division name */
	ensemblName: string
	/** NCBI taxonomy ID asserted for every NCBI/UniProt record used */
	ncbiTaxonId: number
	biomartDataset: string
	/** Anchored pattern for this species' Ensembl stable gene IDs */
	idPattern: RegExp
	/** Ensembl web URL species fragment, e.g. Sus_scrofa */
	urlSpecies: string
}

export const SPECIES: Record<string, SpeciesConfig> = {
	sus_scrofa: {
		key: 'sus_scrofa',
		label: 'Sus scrofa (pig)',
		ensemblName: 'sus_scrofa',
		ncbiTaxonId: 9823,
		biomartDataset: 'sscrofa_gene_ensembl',
		idPattern: /^ENSSSCG\d{11}(?:\.\d+)?$/,
		urlSpecies: 'Sus_scrofa',
	},
}

export function resolveSpecies(name: string | undefined): SpeciesConfig {
	const key = (name ?? 'sus_scrofa').trim().toLowerCase()
	const cfg = SPECIES[key]
	if (!cfg) {
		const supported = Object.values(SPECIES)
			.map((s) => s.key)
			.join(', ')
		throw new Error(`Unsupported species '${String(name)}'. Supported: ${supported}.`)
	}
	return cfg
}
