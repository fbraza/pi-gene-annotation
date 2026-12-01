/**
 * pi-gene-annotation: pi extension exposing `annotate_gene_ids` and `map_gene_orthologues` in the
 * `genes` namespace. Both are direct tools with structured outputs, so they work from codemode
 * scripts as well as direct calls. See README.md for contracts, policies, and limitations.
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import { annotateGeneIdsTool } from './tools/annotate-tool.ts'
import { mapGeneOrthologuesTool } from './tools/orthologue-tool.ts'

export default function geneAnnotationExtension(pi: ExtensionAPI): void {
	pi.registerTool(annotateGeneIdsTool)
	pi.registerTool(mapGeneOrthologuesTool)
}
