# gene-annotation

Amp plugin exposing two tools, **`annotate_gene_ids`** and
**`map_gene_orthologues`**: the first maps Ensembl gene IDs to
species-verified gene symbols and supporting annotations for one species at a
time (currently *Sus scrofa* / pig, NCBI taxon 9823), preserving evidence,
uncertainty, conflicts, and reproducibility; the second maps Ensembl gene IDs
across species (pig ↔ human) via Ensembl BioMart Compara orthologue
relationships, preserving every relationship verbatim. The annotation tool
never substitutes orthologue names from another species; cross-species
mapping is the explicit job of the orthologue tool. It is not a name-filling
service:
every symbol carries its source, and every gap carries its reason.

Built from a validated one-off workflow (384 pig consensus-HVG Ensembl IDs,
release 116); see "Regression" below.

## When to use

Single-cell or bulk matrices whose features are Ensembl IDs (`ENSSSCG…`), or
any list of Ensembl gene IDs needing official symbols with evidence. The tool
answers "what is this gene, according to which databases, today" — it never
renames features inside data files (RDS/h5ad/AnnData) and never substitutes
orthologue names from another species.

## Inputs

| Parameter | Meaning |
|---|---|
| `ids` | Array of Ensembl gene IDs (versions tolerated, preserved in output). Alternative to `csv_path`. |
| `csv_path` + `id_column` | CSV containing the IDs. Exactly one input mode; missing/duplicate headers and blank cells are row-specific errors. |
| `species` | `sus_scrofa` (default). Unsupported keys are rejected with the supported list. |
| `output_csv` | Required. Destination for the mapping CSV; a `.provenance.json` sidecar is written next to it. Existing files are an error unless `overwrite=true`. |
| `overwrite` | Default false. |
| `cache_dir` | Default `~/.cache/amp/plugins/gene-annotation/` (respects `XDG_CACHE_HOME`). |
| `deadline_minutes` | Internal wall-clock budget, default 30. On expiry **nothing is written**; a re-run resumes from cache. |

Relative paths resolve against the Amp workspace directory; absolute paths are
recommended. Maximum 5,000 IDs per call (the per-ID xref stage alone needs
≥17 min at Ensembl's polite rate for that many IDs).

## Data sources and pipeline

```
Ensembl REST /info/data          → current release (fatal if unavailable)
Ensembl REST POST /lookup/id     → gene models, ≤1000 IDs/batch, species+Gene asserted
Ensembl REST /xrefs/id/:id       → EntrezGene + UniProt references (allowlisted dbnames;
                                   primary_id is the identifier; UniParc excluded)
Ensembl BioMart (recovery only)  → for genes whose xref request failed (never for
                                   successful-but-empty xrefs); one-to-many rows aggregated
NCBI esummary db=gene            → symbols (record `name`), batches of 100, taxon asserted,
                                   merged IDs followed, withdrawn records excluded
UniProt /uniprotkb/search        → primary gene names, batches of 50, size=500 with Link
                                   pagination, inactive entries recorded but never used
```

Every response is cached persistently: Ensembl entries keyed by the observed
release (unlimited reuse while the release matches), NCBI/UniProt/BioMart for
24 h. Cached entries replay with their **original** retrieval timestamps. Only
successful responses are replayable; failures are retried on the next run.

## Symbol selection and statuses

Chain: **NCBI Gene > Ensembl display name (`display_name` / BioMart
`external_gene_name`) > UniProt primary gene name.**

- A source that *failed* is skipped; if a lower source then supplies the
  symbol, the row is flagged `symbol_evidence_incomplete=yes` (user-approved
  tentative-assignment policy; it is never a completed annotation).
- A source that answered with *zero candidates* falls through without a flag.
- Multiple candidates at the chosen level → blank `gene_symbol`, source kept,
  status `multiple_symbols_review`.
- Review (`symbol_review_required=yes`) is also set by cross-source
  disagreement or ambiguous aliasing in another source (e.g. UniProt listing
  both `TIMP2` and `TIMP-2`).

`mapping_status` values: `named_pig_gene`, `locus_symbol_only` (LOC####),
`reference_without_gene_symbol` (external references, no symbol),
`unnamed_ensembl_gene_model`, `multiple_symbols_review`, `unknown_id` (not in
the queried release), `lookup_failed`, `unresolved_sources_failed` (xrefs and
BioMart both unavailable — never misread as "unnamed").

## Outputs

- Mapping CSV, one row per input occurrence in input order, original IDs
  preserved (versions included); columns mirror the validated prototype
  mapping plus `symbol_evidence_incomplete`.
- `.provenance.json` sidecar: run parameters, species, release, status counts,
  cache statistics, BioMart host, and a per-response manifest (URL, outcome,
  original retrieval time, release). Published last, carrying the CSV sha256,
  as the completion marker; both files are reopened and validated before
  success is reported. Staged writes make publication no-clobber.
- The tool response reports status counts and paths — never the full mapping.

## Safeguards

Species/taxonomy asserted before any external reference is used (violations
abort the run); no orthologue substitution; no modification of source data
files; failed requests are never treated as absent annotation; merged NCBI
identifiers followed with cycle protection and both IDs recorded; inactive
UniProt entries recorded with the reason but excluded from naming; HTML bodies
and `Query ERROR` bodies rejected; bounded retries (6 attempts, exponential
backoff + jitter, Retry-After honored); per-source rate limits (Ensembl 5 rps,
NCBI 2.5 rps shared-IP, UniProt 2 rps, BioMart 1 rps); 30 s per-request
timeout; own `AbortController` enforcing the deadline since Amp plugin tools
have no cancellation signal.

## Tests

From this directory (Node ≥ 23 with type stripping, no dependencies):

```bash
node tests/unit.ts             # pure policies: selection, classification, merges, CSV
node tests/runner.ts           # failure injection against a local mock server:
                               # HTML-instead-of-JSON, BioMart recovery, total failure,
                               # truncated NCBI JSON, deadline (nothing written), overwrite
node tests/regression384.ts    # live 384-gene regression against the validated baseline
                               # (tests/fixtures/; network required; cold run takes minutes,
                               # warm run seconds via the default response cache)
node tests/ortho-unit.ts       # pure orthologue layer: homolog-prefix derivation, query
                               # construction, TSV parsing (one-to-many, empty vs
                               # unrecognized, Query ERROR), species/release validation
node tests/ortho-runner.ts     # failure injection for map_gene_orthologues against a
                               # local mock server: one-to-many, recognized-empty,
                               # unrecognized, Query ERROR (query_failed), overwrite
```

The regression fixture pins the validated prototype results (release 116): it
hard-asserts row count, input order, gene symbols, symbol sources, review
flags, and statuses (except the one documented evidence-dependent exception,
`ENSSSCG00000034087`). Legitimate database drift — e.g. a new Ensembl release
renaming a gene — fails the test; investigate the printed diffs, then
re-baseline the fixture with newly validated results.

`GENE_ANNOTATION_{ENSEMBL,NCBI,UNIPROT,BIOMART}_URL` override the service
origins (used by the tests); `GENE_ANNOTATION_ATTEMPTS` and
`GENE_ANNOTATION_BACKOFF_BASE_MS` exist for tight test loops.

## Regression against the validated prototype

Live run of the 384-ID consensus-HVG list (Ensembl release 116, 2026-10-10)
against the prototype mapping `results/misc/Ensembl_ID/job-44281196/`:

- Gene symbols: **384/384 identical.**
- `symbol_review_required`: 30/30 identical.
- Statuses: identical except one gene (`ENSSSCG00000034087`), where the
  prototype's run day had failed REST xrefs and no BioMart row (conservative
  `reference_without_gene_symbol`), while the live re-run got a successful xref
  response showing zero EntrezGene/UniProt references (VGNC/ArrayExpress/
  RNAcentral only) → evidence-based `unnamed_ensembl_gene_model`.

## Orthologue mapping (`map_gene_orthologues`)

Maps Ensembl gene IDs across species via Ensembl BioMart (Ensembl Compara),
without R or biomaRt on the plugin host. Immediate use is pig → human
(`source_species sus_scrofa`, `target_species hsapiens`); the reverse
direction works identically.

| Parameter | Meaning |
|---|---|
| `ids` / `csv_path` + `id_column` | Exactly one input mode, as in `annotate_gene_ids`; version suffixes tolerated, originals preserved. |
| `source_species` | `sus_scrofa` (default) or `hsapiens`. IDs are validated against the source pattern; unsupported keys rejected. |
| `target_species` | `hsapiens` (default) or `sus_scrofa`. Must differ from the source. |
| `ensembl_release` | `current` (default: observed from Ensembl REST during the run) or a pinned release with a verified archive host (currently `116` → `jun2026.archive.ensembl.org`). |
| `output_csv` / `overwrite` / `cache_dir` / `deadline_minutes` | Same conventions as `annotate_gene_ids`. |

One output row per Compara relationship (`uniqueRows=0`): one-to-many
mappings are preserved verbatim — no preferred orthologue, no collapsing, no
enrichment filters. Queries request `completionStamp=1`, so the service
appends a terminal `[success]` line; a response without it is treated as
truncated and retried, never mapped. Columns: original input IDs,
source/target Ensembl IDs and symbols, orthology type, confidence, both
sequence-identity directions, species keys, release, BioMart host, retrieval
time, notes.

Statuses: `orthologue_found`, `no_orthologue_returned` (gene recognized, no
orthologue returned — needs no symbol to qualify), `unrecognized_id` (no row
at all for the ID from the source dataset filter), `query_failed` (service
failure after retries and host failover — never misread as absence). The
service cannot distinguish finer causes within these outcomes, and the tool
does not invent them.

Live verification (2026-10-21, release 116): `ENSSSCG00000000104` →
`no_orthologue_returned`; `ENSSSCG00000030300` (MT-2B) → 4 human paralogues
(MT1G, MT1HL1, MT2A high-confidence, MT1H); `ENSSSCG00000061116` → CYP2J2
high-confidence. Pinned release 116 via the archive host returns identical
relationships. Reverse human → pig verified (MT2A → MT-2B, BRCA2 → BRCA2
one-to-one). Saved outputs reopen with species/release/host attribution.

## Limitations

- One species (pig) verified for annotation; the registry is deliberately closed until other
  species are tested end-to-end. Orthologue mapping supports pig ↔ human only.
- BioMart release is not verifiable per query; provenance records "not
  verified" and BioMart responses use a 24 h cache window. Pinned releases
  are served from verified archive hosts and attributed as such.
- Literature-supported names (e.g. porcine MALAT1, `ENSSSCG00000048856`) are
  outside scope: the tool reports database annotation only, so that gene stays
  an unnamed lncRNA model in its output.
