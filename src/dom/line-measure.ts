/**
 * Reading back what the engine actually rendered, and correcting it to the
 * model.
 *
 * A patch writes lines modelled on measured glyph advances. The engine then
 * lays those lines out for real, and the two disagree by small amounts:
 * canvas and DOM round differently, font expansion responds per glyph, a
 * decorated inline's border edge lands where the model did not predict. Left
 * alone that drift is invisible at the left edge and glaring at the right,
 * where a justified paragraph's whole point is that the lines end together.
 *
 * So every line is written with a provisional trailing pad — wide enough that
 * it can never re-wrap while uncorrected — and this is the pass that measures
 * the real thing and replaces that pad with the exact remainder. What it
 * measures is deliberately the PAINTED end, not the content end: a line ends
 * where its last ink is, which for a hanging mark or a protruding glyph is
 * not where the box ends.
 *
 * Reads and writes are strictly separated (`measureCorrections` then
 * `applyCorrections`) because a batch of paragraphs must cost one forced
 * layout between them, not one each. Deciding WHICH paragraphs to put through
 * this, what to do when one cannot be measured, and how to handle a paragraph
 * whose own width moved under the patch is ./correction-pass.js.
 */

import { describeError } from "../core/errors.js";
import { GENERATED_STYLE_PROPERTIES } from "./generated-content.js";
import {
  FRAGMENT_WIDTH_TOLERANCE_PX,
  type FragmentBoxes,
  fragmentBoxesOf,
  type TransformChecks,
} from "./geometry.js";
import { type AtomicBox, atomicImageLoading, atomicWidthStale } from "./read.js";
import { hangCarrierShed, type RenderSegment } from "./render-segment.js";
import { endWithoutCollapsibleSpaces } from "./whitespace.js";
import {
  CORRECTION_WINDOW_PX,
  FLOAT_WRAP_SPARE_PX,
  OBJECT_WRAP_SPARE_PX,
  type LineEntry,
  type PendingParagraph,
  px,
} from "./write.js";

export interface SpacingCorrection {
  el: HTMLElement;
  property: "word-spacing" | "letter-spacing";
  px: number;
}

export interface Correction {
  el: HTMLElement;
  /** Element currently carrying the provisional end margin. */
  marginEl: HTMLElement;
  marginPx: number;
  /** Measured spacing adjustments that make the painted glyph edge agree
   * with the model rather than hiding DOM/canvas drift in an end margin. */
  spacing?: SpacingCorrection[];
}

/**
 * What the correction pass concluded about ONE paragraph. Returned one per
 * input, in input order, so no caller has to keep parallel index arrays in
 * step — the alignment that used to have to be re-verified by hand.
 */
export type ParagraphOutcome =
  /** Its segment DOM is no longer in the document: it was re-patched,
   * restored or replaced since it was queued. Nothing to do. */
  | { status: "stale" }
  /**
   * Content currently skipped by layout (`content-visibility: auto`
   * off-screen): every glyph run measured zero, so no correction can be
   * computed. Re-queue and retry when the paragraph nears the viewport;
   * until then the provisional wrap-safety pad keeps the lines safe. Also
   * the answer while an image is still sizing one of its objects, retried
   * when the image settles.
   */
  | { status: "hidden" }
  /**
   * Measured zero, but nothing about this paragraph licenses being skipped.
   * Something has collapsed it — including, possibly, a repair the caller
   * itself just applied — and silently parking it would strand it invisible.
   */
  | { status: "collapsed" }
  /**
   * The patch changed the paragraph's own measure. Carries the live measure
   * and the two computed values a repair has to be chosen from: `min-width`,
   * whose `auto` says the paragraph is itself a flex or grid item, and
   * `contain`, which any repair must compose with rather than replace.
   */
  | { status: "resized"; width: number; minWidth: string; contain: string }
  /** A live atomic object changed advance after the breaker priced it. */
  | { status: "atomic-resized" }
  /** Cannot be corrected safely; the paragraph should go back to the engine. */
  | { status: "invalid"; reason: string }
  /** Correctable. `corrections` may be empty when no line needed one. */
  | { status: "corrected"; corrections: readonly Correction[] };

/** Pick the fragment containing a line's logical start. Horizontal distance
 * distinguishes adjacent columns; vertical distance also handles fragments
 * stacked like pages. Small hanging indents may put the point just outside
 * its fragment, so nearest-rectangle distance is used instead of contains(). */
function fragmentForLine(
  rects: readonly DOMRect[],
  lineRect: DOMRect,
  rtl: boolean,
): DOMRect {
  const x = rtl ? lineRect.right : lineRect.left;
  const y = lineRect.top + lineRect.height / 2;
  let best = rects[0]!;
  let bestDistance = Infinity;
  for (const rect of rects) {
    const dx = x < rect.left ? rect.left - x : x > rect.right ? x - rect.right : 0;
    const dy = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0;
    const distance = dx * dx + dy * dy;
    if (distance < bestDistance) {
      best = rect;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * Whether third-party code (a browser extension, an annotation tool) has
 * restructured any of this line's segments. The measurements below index
 * into their text nodes with write-time offsets, so a foreign-mutated line
 * cannot be measured against the model — its provisional wrap-safety margin
 * stays standing instead.
 */
function foreignMutated(entries: readonly LineEntry[]): boolean {
  return entries.some(({ el, seg }) => {
    if (seg === null) return false;
    if (seg.atomic !== undefined) {
      // The writer's own shape for an object: one cloned element, with a
      // word joiner on each side the line does not break at. Nothing here
      // indexes into text, so only the object itself has to still be there.
      let elements = 0;
      for (const node of el.childNodes) {
        if (node.nodeType === 1) elements++;
        else if (node.nodeType !== 3 || (node as Text).data !== "\u2060") return true;
      }
      return elements !== 1;
    }
    const singleText =
      el.childNodes.length === 1 &&
      el.firstChild?.nodeType === 3 &&
      (el.firstChild as Text).data === seg.text;
    // The shed — a terminal glyph's hang, the wrap-safety pad, or both — is
    // what puts a span in the segment, so it is also what says which shape is
    // the writer's own. Reading the hang alone called a pad-only segment's
    // carrier foreign and skipped an ordinary line's correction.
    if (hangCarrierShed(seg) <= 0) {
      return !singleText;
    }
    // A shedding segment legitimately holds text around its own
    // hanging-cluster span (or a lone text node when every cluster is
    // whitespace); anything else is foreign.
    const mid = el.childNodes[1] as Element | undefined;
    const hangShape =
      el.childNodes.length === 3 &&
      el.firstChild?.nodeType === 3 &&
      mid?.nodeType === 1 &&
      mid.className === "justif-hanging-end" &&
      el.lastChild?.nodeType === 3 &&
      el.textContent === seg.text;
    return !(singleText || hangShape);
  });
}

/**
 * The text node and offset holding character index `index` of a segment's
 * complete text. A plain segment is one text node, but a physical-end-hang
 * segment nests its hanging cluster inside a span ([text, span, text]), so
 * an offset can live past the first node. Boundary offsets resolve to the
 * end of the earlier node; null only when the segment holds no text at all.
 */
function segmentTextPoint(
  el: Element,
  index: number,
): { node: Text; offset: number } | null {
  const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let remaining = index;
  let last: Text | null = null;
  for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
    const text = n as Text;
    if (remaining <= text.length) return { node: text, offset: remaining };
    remaining -= text.length;
    last = text;
  }
  return last === null ? null : { node: last, offset: last.length };
}

interface LineExtent {
  /** Measured glyph-run width (edge spaces excluded — see modelPx). */
  rectPx: number;
  /** Exactly modeled contributions: edge spaces, decorations, margins. */
  modelPx: number;
  /** The line's own end margins, which layout excludes but paint does not. */
  ownMargins: number;
  /** First entry's rect, identifying the line's fragment and line box. */
  lineRect: DOMRect | null;
  /** A read this line depends on had to index a glyph run by source offset
   * on a segment whose transform changes the text's length. No correction can
   * be derived; the line keeps its provisional pad, as for a re-wrapped one. */
  unmeasurable: boolean;
  /** The engine put this line's segments on more than one line box, so its
   * measured edge belongs to a line that is not the one being corrected. */
  split: boolean;
}

/**
 * Whether `rect`, belonging to an entry after the line's first, can still be
 * on the line box that `lineRect` (the first entry's rect) is on.
 *
 * TWO signals, and a split needs both, because either alone false-positives on
 * content this codebase does set.
 *
 * WHERE IT STARTS: only a line's first entry may start at the line's own start
 * edge, so an entry reporting that coordinate has gone back to a line start.
 * Alone this fires on bidi reordering — measured, two adjacent digit runs in an
 * RTL paragraph lay out left to right in all three engines, so the second one
 * reports a start edge it shares a line box with — which is why it is not
 * enough on its own. (Mixed-direction PARAGRAPHS never reach a scan; a number
 * inside RTL prose is ordinary supported content.)
 *
 * WHICH LINE IT IS ON: a moved entry sits below the line's first entry. Alone
 * this fires on any short inline box that hangs below the text's own top, and
 * comparing box overlap instead cannot see a split at all once `line-height` is
 * tight enough that adjacent line boxes' rects overlap (measured at
 * `line-height: 1`). Together with the start edge it is decisive: a taller
 * object reaches ABOVE the text it sits beside, never below it.
 *
 * An all-zero rect answers neither question — a Range whose trimmed endpoints
 * leave it empty reports zeros in Firefox, where the same read gives a real
 * rect in Chromium and WebKit, and layout-skipped content reports zeros
 * everywhere — so it counts as sharing: an engine quirk must never cost a line
 * its correction.
 */
function sharesLineBox(rect: DOMRect, lineRect: DOMRect, rtl: boolean): boolean {
  if (rect.width === 0 && rect.height === 0) return true;
  const startsAtLineStart =
    lineRect.width > LINE_START_TOLERANCE_PX &&
    (rtl
      ? rect.right >= lineRect.right - LINE_START_TOLERANCE_PX
      : rect.left <= lineRect.left + LINE_START_TOLERANCE_PX);
  const below = rect.top > lineRect.top + LINE_START_TOLERANCE_PX;
  return !(startsAtLineStart && below);
}

/** Slack in the tests above, covering the fractions of a pixel a segment's own
 * start margin, or a sub-pixel baseline difference, can contribute. A moved
 * entry returns to the line start by the whole width of what preceded it, and
 * drops by a whole line. */
const LINE_START_TOLERANCE_PX = 1;

/** Reads one line's true painted extent. Rect reads only for the glyph runs;
 * every space at a segment edge is taken from the model instead, because a
 * Range over a leading space measures narrower at a line start than mid-line
 * (which made the naive correction circular). */
function measureLineExtent(
  entries: readonly LineEntry[],
  range: Range,
  rtl: boolean,
): LineExtent {
  let rectPx = 0;
  let modelPx = 0;
  let ownMargins = 0;
  let lineRect: DOMRect | null = null;
  let unmeasurable = false;
  let split = false;
  for (let index = 0; index < entries.length; index++) {
    const { el, seg, marginEndEl } = entries[index]!;
    let elRect: DOMRect | undefined;
    if (lineRect === null) {
      elRect = el.getBoundingClientRect();
      lineRect = elRect;
    }
    // Only entries AFTER the line's first can report a line start (see
    // sharesLineBox). Told apart by position, not by rect identity: the first
    // entry's trimmed Range is a different rect from the element rect that
    // defines the line, and may legitimately share its start coordinate.
    const later = index > 0;
    if (seg === null || (seg.edgeTrim.lead === 0 && seg.edgeTrim.trail === 0)) {
      const rect = elRect ?? el.getBoundingClientRect();
      rectPx += rect.width;
      if (later && !sharesLineBox(rect, lineRect, rtl)) split = true;
    } else {
      // Only edge spaces force this branch, and only a Range can exclude them
      // (the element rect above includes them). A transform that changes the
      // text's length puts source offsets out of step with the glyph run, so
      // this particular read cannot be trusted — give up on the line rather
      // than correct it by a wrong amount. The endpoints are resolved across
      // the segment's text nodes because a physical-end-hang segment nests
      // its hanging cluster in a span; its negative letter-spacing keeps the
      // hung advance out of the range's layout rects, exactly as it stays
      // out of the element rect the other branch reads.
      if (seg.transformChangesLength === true) unmeasurable = true;
      const start = segmentTextPoint(el, seg.edgeTrim.lead);
      const end = segmentTextPoint(el, seg.text.length - seg.edgeTrim.trail);
      if (start === null || end === null) {
        unmeasurable = true;
      } else {
        range.setStart(start.node, start.offset);
        range.setEnd(end.node, end.offset);
        const rect = range.getBoundingClientRect();
        rectPx += rect.width;
        if (later && !sharesLineBox(rect, lineRect, rtl)) split = true;
        modelPx += seg.edgeTrim.modelPx;
      }
    }
    if (seg !== null && seg.decorPx !== undefined) modelPx += seg.decorPx;
    // Start margins are never relocated; the exact modeled value is already
    // on the segment (unlike end margins, whose carrier can be transferred
    // to a hyphen or hoisted out of a closing clone).
    modelPx += seg?.marginStartPx ?? 0;
    const me = parseFloat(marginEndEl.style.marginInlineEnd) || 0;
    modelPx += me;
    ownMargins += me;
  }
  return { rectPx, modelPx, ownMargins, lineRect, unmeasurable, split };
}

/** Coordinate of a fragment's content-box end edge (its line-end side). */
function contentEndOf(fragment: DOMRect, fragments: FragmentBoxes, rtl: boolean): number {
  return rtl ? fragment.left + fragments.insetLeft : fragment.right - fragments.insetRight;
}

/**
 * Where this line's ink actually ends, and the rect that coordinate came
 * from. The carrier of the painted edge is whichever of these closes the
 * line: a decorated inline's border box, the clone holding a relocated end
 * margin, a pseudo-hyphen span, or the final glyph run itself (measured
 * without its collapsible trailing spaces, which paint nothing).
 *
 * Null when only a source-offset Range could carry the answer and this
 * segment's `text-transform` changes the text's length, which puts those
 * offsets out of step with the glyph run — the same read measureLineExtent
 * refuses to make. The caller leaves the line's provisional pad standing.
 *
 * The coordinate is in client-rect pixels; `scale` converts the paragraph's
 * CSS pixels into them.
 */
function paintedEndOf(
  entries: readonly LineEntry[],
  endText: (LineEntry & { seg: RenderSegment }) | undefined,
  range: Range,
  rtl: boolean,
  scale: number,
): { value: number; rect: DOMRect } | null {
  const paintEndEntry = entries[entries.length - 1]!;
  let paintRect: DOMRect;
  if (paintEndEntry.paintEndEl !== undefined) {
    paintRect = paintEndEntry.paintEndEl.getBoundingClientRect();
  } else if (
    paintEndEntry.seg !== null &&
    paintEndEntry.seg.marginEndOwner !== undefined &&
    paintEndEntry.marginEndEl !== paintEndEntry.el
  ) {
    paintRect = paintEndEntry.marginEndEl.getBoundingClientRect();
  } else if (paintEndEntry.seg === null) {
    paintRect = paintEndEntry.el.getBoundingClientRect();
  } else {
    const node = endText?.el.firstChild;
    const end = endText === undefined ? 0 : endWithoutCollapsibleSpaces(endText.seg.text);
    if (node?.nodeType === 3 && end > 0) {
      if (end === (node as Text).length && node === endText!.el.lastChild) {
        // Nothing to strip, and the text node is the element's only child: the
        // Range would span exactly the element's content box, so read the
        // ELEMENT instead. Same coordinate, one less Range — and the only read
        // of the two that stays correct when a `text-transform` changes the
        // text's length (see RenderSegment.transformChangesLength). Measured:
        // no emitted segment in 181 justified lines carried a trailing
        // collapsible space, so this is the path lines actually take.
        paintRect = endText!.el.getBoundingClientRect();
      } else {
        if (endText!.seg.transformChangesLength === true) return null;
        // Resolved across the segment's text nodes: the painted end can sit
        // inside a physical-end-hang segment's hanging-cluster span.
        const endPoint = segmentTextPoint(endText!.el, end);
        if (endPoint === null) return null;
        range.setStart(node, 0);
        range.setEnd(endPoint.node, endPoint.offset);
        paintRect = range.getBoundingClientRect();
      }
    } else paintRect = paintEndEntry.el.getBoundingClientRect();
  }
  let value = rtl ? -paintRect.left : paintRect.right;
  // A provisional margin on the final text span sits INSIDE a padded
  // ancestor and pinches that ancestor's border box. The write phase hoists
  // it to the ancestor's outside, restoring the missing inset. Measure the
  // edge we will have after that hoist, or the safety pad gets converted
  // into a visible 1.5px overhang.
  if (
    paintEndEntry.paintEndEl !== undefined &&
    paintEndEntry.marginEndEl !== paintEndEntry.paintEndEl &&
    paintEndEntry.paintEndEl.contains(paintEndEntry.marginEndEl)
  ) {
    value -= (parseFloat(paintEndEntry.marginEndEl.style.marginInlineEnd) || 0) * scale;
  }
  return { value, rect: paintRect };
}

/**
 * Spreads `adjustmentPx` (measured painted edge minus modeled edge) over the
 * line's word spaces, or over its characters when the line has no adjustable
 * space left. Returns an empty list when nothing may legitimately absorb it
 * — a line of fixed boxes only, or an adjustment below the write precision.
 */
function distributeAdjustment(
  textEntries: readonly (LineEntry & { seg: RenderSegment })[],
  adjustmentPx: number,
): SpacingCorrection[] {
  if (Math.abs(adjustmentPx) <= 0.001) return [];
  // A retreated segment's collapsible prefix is discarded at the physical
  // line start, so it cannot absorb distributed spacing. Other edge-trimmed
  // spaces can sit at mid-line run boundaries and do paint; keep those in
  // the divisor. (All edge trims are modeled separately only because their
  // Range widths are position-sensitive.)
  const spaceCounts = textEntries.map((entry, entryIndex) =>
    Math.max(
      0,
      entry.seg.adjustableSpaceCount - (entryIndex === 0 ? entry.seg.edgeTrim.lead : 0),
    ),
  );
  const spacing: SpacingCorrection[] = [];
  const spaces = spaceCounts.reduce((sum, count) => sum + count, 0);
  if (spaces > 0) {
    const delta = adjustmentPx / spaces;
    for (let entryIndex = 0; entryIndex < textEntries.length; entryIndex++) {
      if (spaceCounts[entryIndex] === 0) continue;
      const entry = textEntries[entryIndex]!;
      spacing.push({
        el: entry.el,
        property: "word-spacing",
        px: (parseFloat(entry.el.style.wordSpacing) || 0) - delta,
      });
    }
    return spacing;
  }
  const charCounts = textEntries.map((entry, entryIndex) =>
    entry.seg.allowLetterCorrection
      ? Array.from(entry.seg.text.slice(entryIndex === 0 ? entry.seg.edgeTrim.lead : 0)).length
      : 0,
  );
  const chars = charCounts.reduce((sum, count) => sum + count, 0);
  if (chars === 0) return spacing;
  const delta = adjustmentPx / chars;
  for (let entryIndex = 0; entryIndex < textEntries.length; entryIndex++) {
    if (charCounts[entryIndex] === 0) continue;
    const entry = textEntries[entryIndex]!;
    const computed = entry.el.ownerDocument.defaultView?.getComputedStyle(entry.el);
    spacing.push({
      el: entry.el,
      property: "letter-spacing",
      px: (parseFloat(computed?.letterSpacing ?? "") || 0) - delta,
    });
  }
  return spacing;
}

/**
 * Read phase of the measured wrap guarantee: models can drift
 * (variable-font expansion responds per glyph, not per calibration
 * string), and a line whose layout width exceeds the measure makes the
 * browser retreat to a mid-line boundary instead of overflowing. So
 * measure each intended line's true painted edge, then correct its spacing
 * to the modeled edge and retain only the intentional optical end margin.
 * The provisional safety margin prevents rewrapping until that correction
 * lands. Pure reads (one forced layout for the whole batch, however many
 * paragraphs it spans); apply the result with `applyCorrections`.
 */
export function measureCorrections(
  pending: readonly PendingParagraph[],
  /** Whether each paragraph also needs detailed line correction. Width is
   * always validated, including for far-offscreen entries. */
  detailed?: readonly boolean[],
): ParagraphOutcome[] {
  const outcomes: ParagraphOutcome[] = [];
  let range: Range | null = null;
  // Nothing observes a transform or zoom that arrives after enhancement (it
  // changes no layout size), so this read, which every re-layout ends in, is
  // where the ancestry is checked again; the batch shares the walk.
  const transforms: TransformChecks = new Map();
  for (let i = 0; i < pending.length; i++) {
    try {
      const {
        doc,
        paragraph,
        lineElements,
        lineWidths,
        contentWidth,
        physicalFitLines,
        renderedFloat,
        floatSource,
        generatedOwners,
      } = pending[i]!;
      // A pending whose nodes were detached (the paragraph was re-patched,
      // restored, or replaced since it was queued) is stale: say so before
      // paying any geometry reads — detached nodes measure zero like skipped
      // content, and classifying them "hidden" would park them forever.
      const firstEntry = lineElements.find((l) => l.length > 0)?.[0];
      if (firstEntry === undefined || !firstEntry.el.isConnected) {
        outcomes.push({ status: "stale" });
        continue;
      }
      range ??= doc.createRange();
      const paragraphStyle = doc.defaultView?.getComputedStyle(paragraph);
      const rtl = paragraphStyle?.direction === "rtl";
      const fragments = fragmentBoxesOf(paragraph, paragraphStyle, transforms);
      if (!fragments.ok) {
        outcomes.push(
          fragments.reason === "not rendered"
            ? { status: "hidden" }
            : fragments.reason === "zero content width"
              ? { status: "collapsed" }
              : { status: "invalid", reason: fragments.reason },
        );
        continue;
      }
      // The scan declines a float in a scaled paragraph, because its geometry
      // is read in client rects against CSS-pixel line widths. A scale that
      // arrives later reaches the same mix on the next re-read, so it is
      // declined here on the same terms, before anything is read from it.
      if (fragments.scale !== 1 && (renderedFloat !== null || floatSource !== null)) {
        outcomes.push({ status: "invalid", reason: "float in a scaled or zoomed paragraph" });
        continue;
      }
      if (Math.abs(fragments.contentWidth - contentWidth) > FRAGMENT_WIDTH_TOLERANCE_PX) {
        outcomes.push({
          status: "resized",
          width: fragments.contentWidth,
          minWidth: paragraphStyle?.minWidth ?? "auto",
          contain: paragraphStyle?.contain ?? "none",
        });
        continue;
      }
      // A stronger author rule can override the pinned pseudo after the
      // enhancement marker appears. A changed generated box invalidates the
      // measured edge, so return the paragraph to native layout.
      let generatedChanged = false;
      for (const { clone, snapshots } of generatedOwners) {
        for (let side = 0; side < 2; side++) {
          const actual = doc.defaultView!.getComputedStyle(
            clone,
            side === 0 ? "::before" : "::after",
          );
          const snapshot = snapshots[side]!;
          if (snapshot === null) {
            if (actual.content !== "none" && actual.content !== "normal") {
              generatedChanged = true;
              break;
            }
          } else if (GENERATED_STYLE_PROPERTIES.some(
            (property, index) => actual.getPropertyValue(property) !== snapshot.style[index],
          )) {
            generatedChanged = true;
            break;
          }
        }
        if (generatedChanged) break;
      }
      if (generatedChanged) {
        outcomes.push({ status: "invalid", reason: "generated content changed after enhancement" });
        continue;
      }
      // An object width is a rigid model input, not DOM/canvas drift. Detect
      // it before line correction can squeeze the discrepancy out of prose.
      // Detected, not refreshed: this is the read pass, and the model it
      // reports on has to still describe the layout the caller measured — the
      // caller refreshes it when it acts (see the atomic-resized outcome).
      // Walked rather than collected: every paragraph pays this loop on every
      // correction pass, and prose — which is most of them — must allocate
      // nothing for it. The Set exists only where objects do, and only to keep
      // an object split across two lines from being measured twice.
      let atomicResized = false;
      let imageLoading = false;
      let seen: Set<AtomicBox> | null = null;
      for (const line of lineElements) {
        for (const entry of line) {
          const box = entry.seg?.atomic?.box;
          if (box === undefined) continue;
          seen ??= new Set();
          if (seen.has(box)) continue;
          seen.add(box);
          if (atomicWidthStale(box, fragments.scale)) atomicResized = true;
          else if (atomicImageLoading(box)) imageLoading = true;
        }
      }
      if (atomicResized) {
        outcomes.push({ status: "atomic-resized" });
        continue;
      }
      // The object's width is about to change, so a correction measured now
      // would fit the line to a layout that is about to go away.
      if (imageLoading) {
        outcomes.push({ status: "hidden" });
        continue;
      }
      if (detailed?.[i] === false) {
        outcomes.push({ status: "hidden" });
        continue;
      }
      let sawInk = false;
      const paraCorrections: Correction[] = [];
      for (let li = 0; li < lineElements.length; li++) {
        const entries = lineElements[li]!;
        if (entries.length === 0) continue;
        if (foreignMutated(entries)) {
          // Ink must still come from a real rect read (valid regardless of
          // child mutation): asserting it would drop a layout-skipped
          // paragraph out of the hidden re-park pipeline and lose its
          // guaranteed reveal retry.
          if (!sawInk) {
            sawInk = entries.some(({ el }) => el.getBoundingClientRect().width > 0);
          }
          continue;
        }
        const availableWidth = lineWidths[li] ?? lineWidths[lineWidths.length - 1] ?? 0;
        const { rectPx, modelPx, ownMargins, lineRect, unmeasurable, split } = measureLineExtent(
          entries,
          range,
          rtl === true,
        );
        // Skipped content (content-visibility: auto off-screen) measures
        // zero rects; model widths and margins still parse, so the "is this
        // paragraph actually rendered" test uses rect reads only.
        if (rectPx !== 0) sawInk = true;
        // Recorded as ink first: the paragraph is rendered, it is only this
        // line's correction that cannot be derived.
        if (unmeasurable) continue;
        // Rects are in client-rect pixels and the model in the paragraph's
        // CSS pixels; they differ under a scaling transform or zoom.
        const layout = rectPx / fragments.scale + modelPx;
        const overflow = layout - availableWidth;
        const textEntries = entries.filter(
          (entry): entry is LineEntry & { seg: RenderSegment } => entry.seg !== null,
        );
        const endText = textEntries[textEntries.length - 1];
        // A line the writer set tight to protect an object's junctions starts
        // that much further from its measure, so the window that tells a set
        // line from a ragged one has to move with it.
        const objectTighten = endText?.seg.objectTightenPx ?? 0;
        if (overflow > CORRECTION_WINDOW_PX - objectTighten) {
          const rightHang = endText?.seg.rightHangPx ?? 0;
          // Terminal-glyph and pseudo-hyphen removals are mutually exclusive
          // (a line ends in one or the other); both mean "this much of
          // rightHang is already out of the measured rects". A hung
          // fixed-separator run spreads its removal over the run's segments,
          // so the terminal side is a sum, not the last segment's share.
          const physicalEndHang =
            textEntries.reduce((sum, entry) => sum + (entry.seg.physicalEndHangPx ?? 0), 0) +
            (endText?.seg.hyphenEndHangPx ?? 0);
          // The wrap-safety pad shed from the terminal cluster is out of the
          // measured rects exactly as the hang removals are, but it is not
          // protrusion: it stays shed after correction (it is what keeps the
          // corrected line safe too), so it comes off the target and not off
          // the end margin below.
          const physicalPad = textEntries.reduce(
            (sum, entry) => sum + (entry.seg.physicalPadPx ?? 0),
            0,
          );
          const deliberateOverflow = endText?.seg.overflowPx ?? 0;
          const besideFloat = li < physicalFitLines;
          // The engine broke this modeled line — measured, Firefox does that at
          // a native <math> boundary as soon as the advance reaches the measure,
          // and Chromium does it at a segment boundary when an author NBSP
          // measures wider in the DOM than on canvas. Its painted edge now
          // belongs to a line box that is not this one, and correcting to that
          // coordinate is what turns a 1px overshoot into a 40px word space.
          // Summed widths still describe the line, though — a width does not
          // care which line box it is on — so it is corrected the way a line
          // beside a float is: physically, against the measure, with slack
          // enough that the engine takes the tail back.
          const physicalFit = besideFloat || split;
          // A line holding an object is set a sliver short of its measure: its
          // interior is the only interior the engine can still break, and it
          // breaks there on the cumulative advance at the junction — which an
          // end margin cannot reduce, sitting behind it. The writer leaves the
          // same slack (see WRAP_SAFETY_PAD_PX in render-segment.ts); this is what
          // keeps it once the correction has replaced the pad.
          const objectSpare = entries.some((entry) => entry.seg?.atomic !== undefined)
            ? OBJECT_WRAP_SPARE_PX
            : 0;
          // Set lines should PAINT at the modeled edge too. The former
          // margin-only correction made their layout advance fit but left
          // Firefox's Georgia glyphs visibly 2–3px outside the column. Away
          // from a float we can read that coordinate directly. Beside a
          // float (which may occupy either edge), correct the physical line
          // width instead: content width = measure + intentional overhang,
          // while the matching negative end margin removes that overhang
          // from layout. The punctuation itself never moves away from its
          // preceding glyph.
          const physicalLayout = layout - ownMargins;
          let adjustmentPx: number;
          if (physicalFit) {
            adjustmentPx =
              physicalLayout -
              (availableWidth -
                FLOAT_WRAP_SPARE_PX -
                objectSpare +
                rightHang -
                physicalEndHang -
                physicalPad +
                deliberateOverflow);
          } else {
            const fragment = fragmentForLine(fragments.rects, lineRect!, rtl === true);
            const contentEnd = contentEndOf(fragment, fragments, rtl === true);
            const paintEndEntry = entries[entries.length - 1]!;
            const painted = paintedEndOf(entries, endText, range, rtl === true, fragments.scale);
            if (painted === null) continue;
            const paintRect = painted.rect;
            // The hyphen carrier is the one line-end box the engine can move
            // off this line on its own (an emergency break at its segment
            // boundary — see the neutralizations in `beginEnhancement`; a
            // `!important` author licence still reaches it). A moved carrier
            // reports the next line's start, or the next column's top, and
            // correcting to that coordinate is what turns the deferred pass
            // into a 50–75px word-spacing blowout. It shares a line box with
            // the text it follows (same styling context, so same rect top)
            // and the fragment that line was measured against; failing
            // either, the line has re-wrapped and no correction can be
            // measured — leave its provisional pad standing, as for a
            // foreign-mutated line.
            if (paintEndEntry.seg === null && endText !== undefined) {
              const textRect = endText.el.getBoundingClientRect();
              if (
                Math.abs(paintRect.top - textRect.top) > 0.5 ||
                fragmentForLine(fragments.rects, paintRect, rtl === true) !== fragment
              ) {
                continue;
              }
            }
            const desiredEnd =
              (rtl ? -contentEnd : contentEnd) +
              (rightHang + deliberateOverflow - objectSpare) * fragments.scale;
            adjustmentPx = (painted.value - desiredEnd) / fragments.scale;
          }
          const spacing = distributeAdjustment(textEntries, adjustmentPx);
          // With no legitimate spacing recipient, keep the provisional wrap
          // margin instead of changing an author no-break-space box. This is
          // the only faithful fallback for a line made solely of fixed boxes.
          if (Math.abs(adjustmentPx) > 0.001 && spacing.length === 0) continue;
          const lineEndEntry = entries[entries.length - 1]!;
          paraCorrections.push({
            el: lineEndEntry.el,
            marginEl: lineEndEntry.marginEndEl,
            // Spacing now puts the measured painted edge at the requested
            // optical position. Its matching layout exclusion is therefore
            // exactly the intentional hang/overfull amount; deriving this
            // margin again from summed DOM widths lets engine-specific inline
            // rounding leak back in (notably Firefox's persistent 1.5px).
            // The object spare is NOT part of this: the spacing above already
            // set the line that much short, so the advance this excludes is the
            // intentional hang alone. Counting the spare here too would take
            // the same slack out twice.
            marginPx: -(rightHang - (besideFloat ? physicalEndHang : 0) + deliberateOverflow),
            spacing: spacing.length > 0 ? spacing : undefined,
          });
        }
      }
      // No ink anywhere while the paragraph's own box measures fine is the
      // signature of layout-skipped content (`content-visibility: auto`
      // off-screen), which is waited out rather than acted on.
      outcomes.push(
        sawInk ? { status: "corrected", corrections: paraCorrections } : { status: "hidden" },
      );
    } catch (error) {
      // This paragraph's own reads failed. The shared range may have been left
      // pointing into its nodes, so drop it rather than carry it to the next.
      range = null;
      outcomes.push({ status: "invalid", reason: `threw while measuring: ${describeError(error)}` });
    }
  }
  return outcomes;
}

/** Write phase of the wrap guarantee. The corrective margin lands on the
 * line's END edge (inline-end: right in LTR, left in RTL) — hoisted OUT of
 * any cloned inline element that closes at this line end. Inside the clone
 * the negative margin shrinks the clone's own decoration box, visibly
 * pinching a padded chip's end inset; inline-end margins accumulate at the
 * same line edge wherever they sit in the nesting, so the hoist is
 * layout-neutral. A clone whose element continues onto the next line has
 * later children, so the walk stops there and the margin stays inside —
 * where that line actually ends. */
export function applyCorrections(corrections: readonly Correction[]): void {
  for (const c of corrections) {
    for (const spacing of c.spacing ?? []) {
      spacing.el.style.setProperty(spacing.property, px(spacing.px));
    }
    let target = c.el;
    for (
      let parent = target.parentElement;
      parent !== null &&
      !parent.hasAttribute("data-justif") &&
      parent.lastChild === target;
      parent = target.parentElement
    ) {
      target = parent;
    }
    if (c.marginEl !== target) c.marginEl.style.marginInlineEnd = "0px";
    target.style.marginInlineEnd = px(c.marginPx);
  }
}
