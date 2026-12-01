# @fbraza/pi-gene-annotation

A Pi extension for gene annotation. It maps Ensembl gene IDs to species-verified gene symbols and maps orthologues across species, with the evidence and provenance behind every result.

## Install

Requires Pi **1.7 or later** and Node.js **22.19.0 or later**.

Install for Pi with:

```bash
pi install git:github.com/fbraza/pi-gene-annotation
```

Or load it for one session without changing your settings:

```bash
pi -e git:github.com/fbraza/pi-gene-annotation
```

No API keys are needed.

## Features

- **Gene annotation** (`annotate_gene_ids`): Ensembl gene IDs to official symbols, currently for pig (*Sus scrofa*). Symbols come from NCBI Gene, then Ensembl, then UniProt; conflicts and gaps are flagged, never guessed, and orthologue names are never substituted.
- **Orthologue mapping** (`map_gene_orthologues`): pig ↔ human through Ensembl Compara, keeping one-to-many relationships verbatim.
- **Mapping CSV plus provenance**: each run writes a CSV (one row per input ID, in input order) and a `.provenance.json` sidecar recording sources, release, and every response used.
- **Resumable runs**: responses are cached, so a run stopped by its deadline (nothing written) resumes when re-run.
- **Polite to public services**: shared rate limits, retries with backoff, and failures reported as failures, never as missing annotation.

## Example

After installing, ask Pi:

> Annotate the Ensembl IDs in `data/hvg_ids.csv` (column `ensembl_id`) with pig gene symbols, then map the named genes to their human orthologues. Save both tables in `results/annotation/`.

## Codemode (optional)

Both tools work directly and from codemode scripts, under the `genes` namespace. To enable codemode, use Pi settings:

```json
{
  "defaultTools": ["+codemode"]
}
```

Scripts receive structured objects; check `result.completed` first. Pass `return_rows: true` to get a compact per-gene list in `result.mappings` for chaining:

```js
const annotation = await tools.annotate_gene_ids({
  csv_path: "data/hvg_ids.csv", id_column: "ensembl_id",
  output_csv: "results/annotation/symbols.csv", return_rows: true,
});
const named = annotation.mappings
  .filter(row => row.mapping_status === "named_pig_gene")
  .map(row => row.ensembl_id);
const orthologues = await tools.map_gene_orthologues({
  ids: named, output_csv: "results/annotation/human_orthologues.csv",
});
text(orthologues.counts);
```

`describeNamespace("genes")` gives scripts the usage guidance.

## Development

```bash
npm ci
npm test
npm run typecheck
npm run test:live
```

`test:live` checks 384 validated pig genes against the live services; it needs network access and takes a few minutes on a cold cache.
