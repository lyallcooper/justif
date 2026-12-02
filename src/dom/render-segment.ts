/**
 * The segment model: what one rendered piece of a line is.
 *
 * ./segments.js produces these descriptions from the core's laid-out lines,
 * ./write.js turns them into DOM, and ./line-measure.js reads them back
 * to correct what the engine rendered. The description is the contract
 * between the three, so it lives apart from all of them, together with the
 * few rules about it that more than one side has to apply identically: which
 * cluster carries a shed advance, how much it sheds, and the provisional pad
 * every line's end margin carries until it is corrected.
 */

import { graphemes } from "../core/cjk.js";
import type { AtomicBox } from "./read.js";

export interface RenderSegment {
  text: string;
  /**
   * This segment renders an ATOMIC OBJECT rather than text: a deep clone of
   * the author's element, alone in its own `.justif-seg`, with `text` empty.
   *
   * The word joiners are what keep the line one fragment. An atomic inline is
   * UAX #14 class CB, so every engine offers a break on both sides of it —
   * including the sides justif did NOT choose to break at, which is exactly
   * what the nowrap segments exist to prevent everywhere else. Measured, a
   * real U+2060 inside this segment suppresses that break in Chromium,
   * Firefox and WebKit; the `.justif-weld-end` generated one does not (WebKit
   * breaks anyway), and neither does one in the neighboring segment's text.
   * They are omitted at the line's own edges, where the joint outside this
   * segment is a break that MUST remain available.
   */
  atomic?: {
    box: AtomicBox;
    weldStart: boolean;
    weldEnd: boolean;
  };
  /** Source prefix rendered outside the nowrap span because it belongs to
   * the paragraph's floated `::first-letter`. Keeping it in the author's
   * inline ancestor chain, but out of `.justif-seg`, preserves the native
   * float line box and keeps correction reads limited to normal-flow text. */
  floatedPrefix?: string;
  /** Computed ::first-letter longhands for the real floated source span. */
  floatedStyle?: readonly (readonly [property: string, value: string])[];
  /** Source-run styling restored on this fragment inside the one real
   * first-letter float. Anonymous spans preserve styling without cloning
   * semantic descendants (and their links/ids) a second time. */
  floatedInnerStyle?: readonly (readonly [property: string, value: string])[];
  /** Source inline elements to clone around this text, outermost first. */
  ancestors: readonly Element[];
  /** Absolute word-spacing for this segment's own spaces (px). */
  wordSpacingPx: number;
  /** Number of rendered source-space characters in this segment that came
   * from core Glue and therefore receive measured word-spacing correction.
   * Includes synthetic NBSP used to keep run-boundary glue unbreakable;
   * excludes author U+00A0/U+202F, which remain fixed box content. */
  adjustableSpaceCount: number;
  /** Lowest word-spacing allowed while fitting beside a float. */
  minimumWordSpacingPx: number;
  /** False for an own-segment fixed-space box. A correction to the segment's
   * inherited letter-spacing would change the separator's authored advance,
   * so drift must be absorbed by other segments on the line. */
  allowLetterCorrection: boolean;
  /** Prevent the browser inventing a wrap after a fixed-space segment when
   * the line model kept the following box on this same line. */
  weldEnd?: boolean;
  /** Suppress a native break between authored generated content and the
   * adjacent source text. These stay distinct from `weldEnd`: a selected
   * line break may clear that separator weld, but generated content remains
   * part of the rigid boundary priced into this segment. */
  generatedWeldStart?: boolean;
  generatedWeldEnd?: boolean;
  /** Absolute letter-spacing (author's + letterfit tracking), or null to
   * inherit the author's value untouched (tracking inactive on this line). */
  letterSpacingPx: number | null;
  /** Resolved value represented by `letterSpacingPx` (including inherited
   * author spacing when the declaration itself is omitted). */
  resolvedLetterSpacingPx: number;
  /** Portion of the terminal glyph's advance physically removed so a
   * nowrap line can fit beside a float without moving the glyph itself. A
   * line ending in a fixed-separator run carries this on EVERY separator it
   * hangs — each gives up only its own advance — so a line's total removal
   * is the sum over its segments. */
  physicalEndHangPx?: number;
  /** Same removal for a line ending in an inserted hyphen, taken out of
   * the pseudo-hyphen's advance instead: the fit test beside a float
   * ignores the negative end margin that ordinarily encodes hyphen
   * protrusion, so a margined hyphen line drops below the float. Set on
   * the line's final text segment; the writer moves it onto the following
   * hyphen span. */
  hyphenEndHangPx?: number;
  /** The wrap-safety pad in the one form that works beside a float: advance
   * removed from the line's terminal cluster (or its pseudo-hyphen) instead
   * of carried in the end margin, which the fit test does not read. Unlike
   * the hang removals above this is not intentional protrusion — no glyph
   * moves, so the line paints exactly where it would without it — it is the
   * slack that keeps model drift from dropping a whole line under the float
   * while its correction is deferred or parked. Bounded by what that cluster
   * can actually give up, so the model never claims a removal the DOM did
   * not make. */
  physicalPadPx?: number;
  /** Set on the last segment of a line the writer set TIGHT because the line
   * holds an atomic object: the slack that protects the object's junctions has
   * to live in the line's spacing, since an end margin sits behind them. The
   * correction pass reads it to widen its own "is this line set or ragged"
   * window by the same amount — without that, a line tightened here and
   * drifting like any other measures as ragged and is never corrected. */
  objectTightenPx?: number;
  /** Absolute letter-spacing emitted on that hyphen span (the run's own
   * letter-spacing minus hyphenEndHangPx): spacing after the "-" shrinks
   * its advance while the ink still paints past the shortened line box. */
  hyphenLetterSpacingPx?: number;
  /**
   * The kern between the segment's terminal cluster and the cluster before it
   * (negative for the usual tight pair), which the hang carrier's own span
   * would otherwise drop: a span with its own letter-spacing is a shaping
   * boundary, so the pair is shaped in two runs and the adjustment never
   * applies. The measured line then comes out wider than the model and the
   * corrective pass takes the difference out of its word spaces — leaving the
   * closing mark visibly detached from the stop it follows while the line
   * still reads flush.
   *
   * Restored as a negative start margin on the carrier, which moves its box
   * (and so its glyph) back to where an unbroken run would have put it while
   * leaving the shed advance shed. The carrier also declares
   * `font-kerning: none`, which is what makes the compensation sound: Chromium
   * and WebKit drop the kern whatever the span carries, but Firefox shapes
   * across the boundary whenever the segment itself has a letter-spacing, and
   * a compensation may only answer a loss that is certain. The carrier holds
   * one grapheme cluster, so it has no kerning of its own to give up.
   *
   * Unset when the pair does not kern, and when the terminal cluster opens its
   * segment: the boundary before it is then the segment's own, which this
   * feature did not introduce and cannot speak for.
   */
  terminalKernPx?: number;
  /** Feature settings to emit when tracking needs to retain common
   * ligatures. Includes the author's low-level settings so this declaration
   * never replaces their stylistic sets or variant choices. */
  fontFeatureSettings?: string;
  /** Keep context-sensitive positional variants within the same shaping
   * unit used for measurement. CSS bidi isolation creates that boundary
   * without changing inline layout or adding DOM text. */
  isolateShaping?: boolean;
  /** The line's expansion; 100 = natural (declaration omitted). */
  fontStretchPct: number;
  /** Negative line-start protrusion on a line's first segment; 0 otherwise.
   * LOGICAL: emitted as margin-inline-start, which the browser resolves to
   * the left edge in LTR and the right edge in RTL — line starts hang into
   * the correct margin in both directions. */
  marginStartPx: number;
  /** Painted source inline whose clone receives `marginStartPx`, moving its
   * halo into the margin along with its contents. */
  marginStartOwner?: Element;
  /** Negative line-end protrusion + wrap-safety margin on a line's last
   * segment (shrinks layout advance only; glyphs paint unchanged). LOGICAL:
   * emitted as margin-inline-end (right in LTR, left in RTL), so the
   * corrective trailing margin always shrinks the line's advance at its
   * END edge. */
  marginEndPx: number;
  /** Intended optical protrusion of this line's final glyph. Assigned only
   * to the actual final text segment. */
  rightHangPx?: number;
  /** Deliberate excess after all configured shrink resources are exhausted.
   * Unlike DOM/canvas drift, this remains visibly overfull. */
  overflowPx?: number;
  /** Painted source inline whose clone receives `marginEndPx`. */
  marginEndOwner?: Element;
  /** Edge spaces excluded from corrective measurement (position-dependent
   * rendering) and re-added as exact model widths. */
  edgeTrim: { lead: number; trail: number; modelPx: number };
  /**
   * This segment's `text-transform` renders a different NUMBER of characters
   * than the source holds (`ß`→`SS`), so source offsets no longer index the
   * glyph run. Widths are unaffected — those come from a probe carrying the
   * property — but a Range measured by source offset is: WebKit resolves such
   * offsets against the untransformed glyph count and reports a line short by
   * the extra glyphs. Corrective reads therefore avoid Range on these
   * segments, and skip the line outright where they cannot.
   */
  transformChangesLength?: boolean;
  /** Fixed boundary px (decoration and generated content) of ancestors at this
   * segment. Layout width the text rects can't see (it sits on the clone,
   * outside the segment span) — added to the corrective model like the
   * edge-trim widths. */
  decorPx?: number;
  /** Clone whose painted border edge closes `decorPx` on this segment. */
  decorEndOwner?: Element;
  /** Contains CJK text: rendered with `font-kerning: none` (and Chromium's
   * text-spacing-trim disabled) so DOM advances equal the model's isolated
   * cluster advances. Engines disagree between canvas and DOM on kana
   * kerning — Chromium's DOM kerns pairs its canvas never measures, WebKit
   * is the inverse — so cross-cluster kerning cannot be measured
   * consistently; the model assumes solid setting (bete-gumi) and the
   * renderer matches it. */
  cjk?: boolean;
  /**
   * What separates this segment from the previous one:
   * "none" — same-line continuation (no break opportunity),
   * "space" — line boundary at a space (bare text node, hangs at wrap),
   * "hyphen" — line boundary at a hyphenation point (pseudo-hyphen +
   *   zero-width break span),
   * "wbr" — zero-width line boundary (dash break or CJK), rendered as
   *   a break span whose ::after is a generated ZWSP.
   */
  joint: "none" | "space" | "hyphen" | "wbr";
  /**
   * Write that space joint with no advance of its own: it closes a line the
   * float intrudes on. The character stays in the DOM — copies, find, and
   * the accessibility tree read the same text — only the box it renders in
   * is zero-width.
   *
   * Chromium hangs a break space that overflows the band, as the other
   * engines do, UNLESS a negative margin on the box opening the next line
   * pulls the running position back inside: the space then counts against
   * the band, the nowrap line after it cannot fit, and the whole line is set
   * below the float at its narrow measure. Measured, a line is refused
   * exactly when the room left in its band falls in `(space − |start
   * margin|, space]` — never above, never below. Line starts protrude by
   * precisely such a margin, and the room a line leaves beside a float is
   * near a space often enough to matter: the safety pad and the closing
   * glyph's hang both come out of its advance, and a line with no glue to
   * stretch keeps whatever the model could not fill besides. A dropped line
   * also stays dropped — the correction that would rescue it measures a line
   * already as wide as its own narrow band asked for. A space with no
   * advance to spend cannot open the window at any width.
   */
  jointFlat?: true;
  /**
   * This space joint stands for NO source character: it closes a line broken
   * at an atomic object's junction, where the author wrote nothing at all.
   *
   * It has to be a space, and this is the one place in the enhanced DOM where
   * that is true. Measured, a line break between two adjacent objects — the
   * pieces a rendered formula splits into — is honored in Firefox only at a
   * `<wbr>` or a real space: the generated ZWSP that carries every other
   * zero-width joint is ignored there, as is a real one, so a formula too
   * wide for the measure would run straight past it. `<wbr>` is not an option
   * (annotation tools inject their own text at one — see the hyphen joints).
   *
   * Written flat, so it takes no advance the model did not price, and
   * stripped from copies wherever it appears rather than only at a selection
   * edge, because unlike every other joint space there is no author space
   * underneath it.
   */
  jointVoid?: true;
}

/** A mandatory source break between independently laid-out segments. The
 * writer clones the real element so selection, copying, accessibility, and
 * inline ancestry retain native <br> semantics. */
export interface RenderHardBreak {
  kind: "hard-break";
  source: Element;
  ancestors: readonly Element[];
}

export type RenderContent = RenderSegment | RenderHardBreak;

/**
 * Advance shed from a segment's terminal cluster: the terminal glyph's
 * physical hang, plus the wrap-safety pad unless a pseudo-hyphen carries that
 * instead (`hyphenLetterSpacingPx` already holds it, and the cluster must not
 * shed it twice). Positive means the writer gives that cluster a span of its
 * own — the one place the shed can live as reduced letter advance.
 */
export function hangCarrierShed(seg: RenderSegment): number {
  return (
    (seg.physicalEndHangPx ?? 0) +
    (seg.hyphenLetterSpacingPx === undefined ? (seg.physicalPadPx ?? 0) : 0)
  );
}

/**
 * How the writer divides a segment that sheds advance from its terminal
 * cluster: the text before that cluster, the cluster carrying the shed, the
 * cluster right before it (whose pair kern the split drops), and the rest.
 *
 * Only collapsible source spaces are layout glue, so they are never the
 * carrier. Fixed-width Unicode separators are real box glyphs and can
 * themselves be the character whose full advance hangs at the line end — as
 * can the collapsible space hung with a trailing separator run, which is a
 * segment of its own and sits INSIDE the line box, ahead of the run it hangs
 * with. `terminal` is undefined only for an empty segment.
 */
export function terminalSplit(text: string): {
  before: string;
  prev: string | undefined;
  terminal: string | undefined;
  after: string;
} {
  const clusters = graphemes(text);
  let end = clusters.length - 1;
  while (end > 0 && clusters[end] === " ") end--;
  const terminal = clusters[end];
  if (terminal === undefined) return { before: "", prev: undefined, terminal, after: "" };
  return {
    before: clusters.slice(0, end).join(""),
    prev: end > 0 ? clusters[end - 1] : undefined,
    terminal,
    after: clusters.slice(end + 1).join(""),
  };
}

/**
 * Provisional trailing-margin pad (px) each line carries from write time
 * until its measured correction runs: covers model drift (expansion
 * responds per glyph; canvas vs DOM variance, ≤ ~1.3px observed) so a
 * line can never re-wrap while its correction is deferred/parked.
 */
export const WRAP_SAFETY_PAD_PX = 1.5;
