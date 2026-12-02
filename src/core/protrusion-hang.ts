/**
 * How far a box's first and last glyphs hang past the line edges, in px,
 * from the protrusion tables (codes in thousandths of an advance) and the
 * run's measurements.
 */
import { protrusionCodes } from "./protrusion.js";
import { firstCodePoint, lastCodePoint } from "./text-scan.js";
import {
  type BuildOptions,
  caseTransformedText,
  type Measure,
  type ProtrusionTable,
  type RunMetrics,
} from "./types.js";

/** `protrusionHang`'s "fetch the advance yourself, if you turn out to need it". */
const LAZY_ADVANCE = -1;

/** The protrusion table governing `run` on the line named by `firstLine`. */
export function protrusionTable(
  opts: BuildOptions,
  run: RunMetrics,
  firstLine: boolean,
): ProtrusionTable | false {
  if (opts.protrusion === false) return false;
  return firstLine
    ? (run.protrusionFirst ?? opts.protrusionFirst ?? run.protrusion ?? opts.protrusion)
    : (run.protrusion ?? opts.protrusion);
}

/**
 * The character the run RENDERS for `ch`. Protrusion codes describe glyphs,
 * and under a `text-transform` the glyph on the page is not the one in the
 * source: `A` protrudes on both sides where `a` protrudes on neither. Only
 * the table lookup needs this — advances and side bearings are asked for by
 * SOURCE character and transformed by the measurer, so callers must keep
 * passing the source one to those.
 *
 * A mapping that changes length (`ß`→`SS`) matches no entry and so protrudes
 * nothing, which is the right answer for a two-glyph rendering anyway.
 */
function renderedChar(ch: string, run: RunMetrics): string {
  return caseTransformedText(ch, run.textTransform, run.textTransformLang);
}

/**
 * Protrusion hang for `ch` at a line edge, in px: code/1000 × advance
 * (pdfTeX semantics), from the run's own hand-tuned table when one matched
 * its font, else the paragraph-wide table. Monospace runs inside another
 * font's prose (`protrudeInkOnly`) cap the hang at the glyph's side
 * bearing so ink never leaves the measure.
 */
export function protrusionHang(
  table: ProtrusionTable | false,
  measure: Measure,
  ch: string,
  run: RunMetrics,
  /**
   * The glyph's advance, or LAZY (any negative value) to fetch it from
   * `measure.charAdvance` here. Deferring is exact, not an approximation: the
   * advance only ever scales a nonzero code or bounds the ink clamps below, so
   * a glyph the table says nothing about hangs zero whatever its advance is —
   * and the vast majority of glyphs (every ordinary letter) is such a glyph.
   * A pathological measure returning a negative advance merely gets asked
   * again for the same number.
   */
  advanceOrLazy: number,
  side: "l" | "r",
): number {
  if (table === false) return 0;
  const code = protrusionCodes(table, renderedChar(ch, run))?.[side] ?? 0;
  return protrusionHangForCode(code, measure, ch, run, advanceOrLazy, side);
}

/** `protrusionHang` for a code the caller already resolved, so the edge
 * classification in leading/trailingProtrusion pays for the table lookup
 * (and its per-character case mapping) once, not twice. */
function protrusionHangForCode(
  code: number,
  measure: Measure,
  ch: string,
  run: RunMetrics,
  advanceOrLazy: number,
  side: "l" | "r",
): number {
  // Capped at 1000: a whole advance is as far out as a glyph goes, because
  // that is the point where it has left the measure and there is nothing
  // beyond gone. Negatives pass through — they pull a glyph IN, which is a
  // real thing the measured model asks for. The cap matters most on the paths
  // that never reach classification — `hyphenRp`'s materialized hyphen and
  // `protrudeInkOnly` runs — so that one rule holds everywhere.
  const advCode = Math.min(1000, code);
  if (advCode === 0) return 0;
  const advance = advanceOrLazy < 0 ? measure.charAdvance(ch, run) : advanceOrLazy;
  const advHang = (advCode / 1000) * advance;
  if (run.protrudeInkOnly === true && measure.inkBearings !== undefined) {
    return Math.min(advHang, measure.inkBearings(ch, run)[side]);
  }
  // A PARTIAL line-start hang past the glyph's ink is pure displacement: the
  // mark detaches from the very margin it is meant to anchor. Cap at
  // ink-exit — the ink may leave the measure entirely but stays flush
  // against the margin. A FULL hang never reaches here (`leadingProtrusion`
  // handles it, and the glyph behind the mark anchors the margin instead),
  // and line ENDS keep the full hang: there the preceding text anchors the
  // margin and the mark drifts outward harmlessly.
  if (side === "l" && measure.inkBearings !== undefined) {
    return Math.min(advHang, Math.max(0, advance - measure.inkBearings(ch, run).r));
  }
  return advHang;
}

/**
 * Left protrusion for a box, in px.
 *
 * Ordinarily this is the first glyph's own hang. The exception is a mark that
 * hangs its ENTIRE advance (`l: 1000`, i.e. hanging punctuation): such a mark
 * occupies nothing inside the measure, so the glyph behind it is the line's
 * start and takes the line-start treatment itself. That is what keeps a hung
 * mark from moving the text it opens — without it `“Typography` set the T a
 * side bearing INSIDE the margin and denied it the protrusion a bare
 * `Typography` would have had, pushing the first line in by ~0.09em against
 * every line below it.
 *
 * EXACTLY ONE mark hangs. The glyph behind it is credited from the model
 * WITHOUT the hang overlay (`protrusionCredit`), so a second mark takes an
 * ordinary optical depth rather than hanging in turn: `“‘Twas` puts one quote
 * outside and gives the other what a `‘` is worth at a line start. Every
 * other implementation consults one glyph per line edge; this consults two,
 * for the two different questions, and stops.
 *
 * The mark's advance is taken IN CONTEXT (the width the box loses when the
 * mark is dropped) so its kern against the following glyph — `“T` kerns
 * tight in most Garaldes — lands outside the measure with the mark itself.
 * Affinity does the same, to the hundredth of a point.
 *
 * A `protrudeInkOnly` run is exempt: its whole contract is that no ink may
 * leave the measure, which a full hang would break.
 *
 * THE INVARIANT STOPS AT THE BOX. `<em>“</em>Typography` puts the mark in a box
 * of its own, so there is no glyph beside it here to credit and the T in the
 * next box keeps its own protrusion instead — a hair different from the
 * one-box case, which also spends the pair's kern outside the margin. Both are
 * deliberate: a contextual advance across two boxes is not well defined when
 * they are set in different fonts, and every reference implementation is at
 * least this narrow, consulting one glyph and stopping. Not worth widening.
 */
export function leadingProtrusion(
  opts: BuildOptions,
  measure: Measure,
  text: string,
  run: RunMetrics,
  firstLine: boolean,
): number {
  const table = protrusionTable(opts, run, firstLine);
  if (table === false) return 0;
  const mark = firstCodePoint(text);
  const inkOnly = run.protrudeInkOnly === true && measure.inkBearings !== undefined;
  const markCode = protrusionCodes(table, renderedChar(mark, run))?.l ?? 0;
  if (inkOnly || markCode < 1000) {
    return protrusionHangForCode(markCode, measure, mark, run, LAZY_ADVANCE, "l");
  }
  const tail = text.slice(mark.length);
  const hang =
    tail.length === 0
      ? measure.charAdvance(mark, run)
      : measure.width(text, run) - measure.width(tail, run);
  // Nothing in THIS box to credit — see the box-boundary note above.
  if (tail.length === 0) return hang;
  const credit = run.protrusionCredit ?? opts.protrusionCredit ?? false;
  return hang + protrusionHang(credit, measure, firstCodePoint(tail), run, LAZY_ADVANCE, "l");
}

/**
 * Right protrusion for a box, in px — `leadingProtrusion` mirrored.
 *
 * Hanging is a CLASSIFICATION, not a large protrusion: it says the mark is not
 * part of the text's rectangle. So the text sets as though the mark were not
 * there, and the glyph that then ends the line takes the ordinary line-end
 * treatment. `content.” ` therefore hangs the quote and lets the period
 * protrude on its own account, exactly as `content.` would — the same rule
 * that governs the left edge, so that adding a mark never moves the text it
 * sits beside.
 *
 * As on the left, EXACTLY ONE mark is classified per edge: the rule applies
 * once and the protrusion model handles everything inward of it, which is what
 * keeps it from recursing with no place to stop. It stops at the box for the
 * same reasons too: `content<em>”</em>` credits nothing, because the period is
 * in a different box and `breakRp` reads only the last one.
 */
export function trailingProtrusion(
  opts: BuildOptions,
  measure: Measure,
  text: string,
  run: RunMetrics,
): number {
  // The first-line table differs from the rest only in its LEFT codes, so the
  // right edge always reads the ordinary one.
  const table = protrusionTable(opts, run, false);
  if (table === false) return 0;
  const mark = lastCodePoint(text);
  const inkOnly = run.protrudeInkOnly === true && measure.inkBearings !== undefined;
  const markCode = protrusionCodes(table, renderedChar(mark, run))?.r ?? 0;
  if (inkOnly || markCode < 1000) {
    return protrusionHangForCode(markCode, measure, mark, run, LAZY_ADVANCE, "r");
  }
  const head = text.slice(0, text.length - mark.length);
  const hang =
    head.length === 0
      ? measure.charAdvance(mark, run)
      : measure.width(text, run) - measure.width(head, run);
  // Nothing in THIS box to credit — see the box-boundary note above.
  if (head.length === 0) return hang;
  const credit = run.protrusionCredit ?? opts.protrusionCredit ?? false;
  return hang + protrusionHang(credit, measure, lastCodePoint(head), run, LAZY_ADVANCE, "r");
}
