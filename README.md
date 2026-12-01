# pi-gene-annotation

A [pi](https://github.com/earendil-works/pi) extension with two tools in the `genes` namespace:

- **`annotate_gene_ids`** maps Ensembl gene IDs to species-verified gene symbols and supporting
  annotations (currently *Sus scrofa* / pig, NCBI taxon 9823), keeping evidence, uncertainty,
  conflicts, and provenance.
- **`map_gene_orthologues`** maps Ensembl gene IDs across species (pig ↔ human) through Ensembl
  Compara relationships, keeping every relationship verbatim.

The annotation tool never substitutes orthologue names from another species: cross-species mapping
is the orthologue tool's explicit job. Every symbol carries its source, and every gap its reason.

Use them for single-cell or bulk matrices whose features are Ensembl IDs (`ENSSSCG…`), or any list
of Ensembl gene IDs that needs official symbols with evidence. They never rename features inside
data files (RDS, h5ad, AnnData).

## Install

Requires pi 1.7 or later and Node.js 22.19 or later.

```bash
pi install /path/to/pi-gene-annotation    # or: pi -e /path/to/pi-gene-annotation
```

## Calling the tools

Both tools are direct tools with structured outputs, so they work in direct calls and in codemode
scripts alike. Scripts receive objects; check `result.completed` first.

```js
const annotation = await tools.annotate_gene_ids({
  csv_path: "data/hvg_ids.csv", id_column: "ensembl_id",
  output_csv: "results/annotation/hvg_symbols.csv",
  return_rows: true,
})
if (!annotation.completed) return annotation          // deadline hit: re-run to resume
const named = annotation.mappings
  .filter(row => row.mapping_status === "named_pig_gene")
  .map(row => row.ensembl_id)
const orthologues = await tools.map_gene_orthologues({
  ids: named, output_csv: "results/annotation/hvg_human_orthologues.csv", return_rows: true,
})
return orthologues.counts
```

`describeNamespace("genes")` returns the usage guidance for scripts.

### Shared parameters

| Parameter | Meaning |
|---|---|
| `ids` | Ensembl gene IDs. Version suffixes are tolerated and kept in output. Alternative to `csv_path`. |
| `csv_path` + `id_column` | CSV holding the IDs. Exactly one input mode; missing or duplicate headers and blank cells are row-specific errors. |
| `output_csv` | Required. Destination of the mapping CSV; a `.provenance.json` sidecar is written next to it. Existing files are an error unless `overwrite` is true. |
| `overwrite` | Default false. |
| `return_rows` | Default false. Adds `mappings`, a compact per-row projection, to the result. The CSV always has the full evidence. |
| `cache_dir` | Default `~/.cache/pi-gene-annotation` (respects `XDG_CACHE_HOME`). |
| `deadline_minutes` | Wall-clock budget, default 30. On expiry **nothing is written**, the result has `completed: false`, and re-running resumes from cache. |

Relative paths resolve against the session's working directory. At most 5,000 IDs per call.
Cancelling a call (Esc, or a codemode deadline) stops it promptly and writes nothing.

### Results

The model sees a short summary (status counts and paths, never the full mapping, unless
`return_rows`). Scripts get a structured object:

- `completed: true`: release, row count, `counts` per status, review counts, `output_csv`,
  `provenance_json`, cache statistics, and `mappings` when requested.
- `completed: false`: the stage that was running, genes processed, a sample of the remaining IDs,
  and the cache directory to resume from.

## annotate_gene_ids

Extra parameter: `species`, `sus_scrofa` (default). Unsupported keys are rejected with the supported
list.

```
Ensembl REST /info/data         → current release, re-observed every run
Ensembl REST POST /lookup/id    → gene models, ≤1000 IDs per batch, species and Gene asserted
Ensembl REST /xrefs/id/:id      → EntrezGene and UniProt references (allowlisted databases;
                                  primary_id is the identifier; UniParc excluded)
Ensembl BioMart (recovery only) → for genes whose xref request failed, never for successful empty
                                  xrefs; one-to-many rows aggregated
NCBI esummary db=gene           → symbols (record `name`), batches of 100, taxon asserted, merged IDs
                                  followed, withdrawn records excluded
UniProt /uniprotkb/search       → primary gene names, batches of 50, paginated; inactive entries
                                  recorded but never used
```

**Symbol chain: NCBI Gene > Ensembl display name (`display_name` / BioMart `external_gene_name`) >
UniProt primary gene name.**

- A source that *failed* is skipped; if a lower source then supplies the symbol, the row is flagged
  `symbol_evidence_incomplete=yes`. It is a tentative assignment, never a completed annotation.
- A source that answered with *zero candidates* falls through without a flag.
- Multiple candidates at the chosen level leave `gene_symbol` blank, keep the source, and set
  `multiple_symbols_review`.
- `symbol_review_required=yes` is also set by cross-source disagreement, or ambiguous aliasing in
  another source (for example UniProt listing both `TIMP2` and `TIMP-2`).

`mapping_status`: `named_pig_gene`, `locus_symbol_only` (LOC####), `reference_without_gene_symbol`,
`unnamed_ensembl_gene_model`, `multiple_symbols_review`, `unknown_id` (not in the queried release),
`lookup_failed` (this gene's lookup batch failed; re-run to retry), and `unresolved_sources_failed`
(xrefs and BioMart both unavailable, never misread as "unnamed").

The CSV has one row per input occurrence, in input order, with the original (versioned) IDs.

## map_gene_orthologues

| Parameter | Meaning |
|---|---|
| `source_species` | `sus_scrofa` (default) or `hsapiens`. IDs are checked against the source pattern. |
| `target_species` | `hsapiens` (default) or `sus_scrofa`. Must differ from the source. |
| `ensembl_release` | `current` (default, observed from Ensembl during the run) or a pinned release with a verified archive host (currently `116` → `jun2026.archive.ensembl.org`). |

One row per Compara relationship (`uniqueRows=0`): one-to-many mappings are kept verbatim, with no
preferred orthologue, no collapsing, and no filters. Queries request `completionStamp=1`, so a
response without the terminal `[success]` line is treated as truncated and retried, never mapped.
Hosts fail over as a whole, so a result never mixes hosts.

Statuses: `orthologue_found`, `no_orthologue_returned` (gene recognized, no orthologue),
`unrecognized_id` (no row for the ID), and `query_failed` (service failure after retries and host
failover, never absence). The service cannot distinguish finer causes, and the tool does not invent
them.

## Provenance and caching

The `.provenance.json` sidecar records the run parameters, species, release, status counts, cache
statistics, BioMart host, and a per-response manifest (URL, outcome, original retrieval time,
release). It is published last, carrying the CSV's sha256, as the completion marker; both files are
published without replacing existing ones (unless `overwrite`) and reopened and checked before
success is reported.

Every successful response is cached: Ensembl entries keyed by release (reused while it matches),
NCBI, UniProt and BioMart for 24 hours. Cached entries replay with their original retrieval times.
Failures and malformed bodies (HTML, invalid JSON, BioMart `Query ERROR`, truncation) are retried and
never cached, and a cached body that fails validation is ignored.

## Safeguards

Species and taxonomy are asserted before any external reference is used (violations abort the run).
Bounded retries: 6 attempts with exponential backoff and jitter, honoring Retry-After (seconds or
HTTP date). Every request has a 30 s budget covering its whole response. Rates are shared by all
calls in the process, so parallel calls cannot exceed them: Ensembl 5/s, NCBI 2.5/s (shared IP, no
API key), UniProt 2/s, BioMart 1/s. Cross-references are fetched four at a time within the Ensembl
rate.

## Development

```bash
npm install
npm test            # offline: policies, parsers, HTTP layer, pipelines, tools, codemode session
npm run test:live   # live 384-gene regression (network; cold run several minutes, warm seconds)
npm run typecheck
```

`tests/live/regression384.test.ts` checks the 384 pig consensus-HVG IDs from the validated prototype
workflow (Ensembl release 116) for identical row order, gene symbols, symbol sources, review flags,
and statuses (one documented status exception). Legitimate database drift fails it: investigate the
differences, then re-baseline the fixture and record why in the test file.

## Limitations

- Annotation is verified for pig only; the species registry stays closed until other species are
  tested end to end. Orthologue mapping supports pig ↔ human only.
- BioMart cannot report its release per query: provenance records it as not verified, and pinned
  releases are attributed to their archive host.
- Database annotation only: literature-supported names (for example porcine MALAT1,
  `ENSSSCG00000048856`) are out of scope, so that gene stays an unnamed lncRNA model.
