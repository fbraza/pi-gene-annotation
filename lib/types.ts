/** Shared types for the gene-annotation plugin. */

export type SourceName = 'ensembl' | 'ncbi' | 'uniprot' | 'biomart'

/**
 * Evidence from one source. `ok` may legitimately carry an empty value
 * (the source answered and has nothing); a failed request is never evidence
 * of absence, so it is tracked separately from empty results.
 */
export type SourceResult<T> =
	| { state: 'ok'; value: T }
	| { state: 'failed'; reason: string }
