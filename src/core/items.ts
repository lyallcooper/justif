import { normalizeRunTexts } from "./inline-edge.js";
import { buildItemsFromPieces } from "./item-builder.js";
import type { BuildOptions, Measure, ParagraphItems, RunMetrics, RunText } from "./types.js";

// These helpers used to live here, and `justif/core` and the tests still
// import them from this path. The DOM imports them from their own modules:
// this one loads the deprecated-field translation, which only `buildItems`
// callers need, and a DOM import of it would bundle that translation into
// the entries that never expose `buildItems`.
export { breakEndBox, breakRp, endingFloorRatio, rpAt } from "./line-metrics.js";
export { withSums } from "./paragraph-items.js";
export { textMakesBox } from "./text-scan.js";

/**
 * Flattens a paragraph's styled runs into the Knuth-Plass item stream.
 * Whitespace is collapsed; words become boxes measured whole (kerning-safe),
 * spaces become glue from the run's space spec, and break opportunities
 * (soft hyphens, hyphenator output, dashes) become penalties.
 * Ends with the TeX parfillskip idiom so the last line sets naturally.
 */
export function buildItems(
  texts: readonly RunText[],
  runs: readonly RunMetrics[],
  opts: BuildOptions,
  measure: Measure,
): ParagraphItems {
  return buildItemsFromPieces(normalizeRunTexts(texts), runs, opts, measure);
}
