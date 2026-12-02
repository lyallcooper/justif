/**
 * Finishing a line's END edge, once its segments are built.
 *
 * Everything about how a line closes is decided here, on its last segment.
 * The break the line ends at must stay available, so the welds that forbid
 * breaks elsewhere come off it. Its end margin carries the line's protrusion
 * and the provisional wrap-safety pad. A line set beside a float has its fit
 * judged from its physical advance, which a margin is not part of, so it
 * sheds that hang and pad from the advance of the box that closes it instead
 * and pays in word spacing for whatever that box cannot give up. And a line
 * holding an atomic object keeps a little slack in its spacing, for the
 * junctions that nowrap cannot reach.
 */
import {
  type Box,
  ItemType,
  type Line,
  type ParagraphItems,
  type RunMetrics,
} from "../core/types.js";
import { measureWidth } from "./measure.js";
import type { ParagraphScan } from "./read.js";
import type { RunEdges } from "./run-edges.js";
import {
  hangCarrierShed,
  type RenderSegment,
  terminalSplit,
  WRAP_SAFETY_PAD_PX,
} from "./render-segment.js";
import { endWithoutCollapsibleSpaces, leadingCollapsibleSpaces } from "./whitespace.js";

/** The paragraph a line belongs to: what it is built from, and the segments
 * built for it so far. */
export interface SegmentedParagraph {
  readonly scan: ParagraphScan;
  readonly runsMetrics: readonly RunMetrics[];
  readonly runEdges: readonly RunEdges[];
  readonly para: ParagraphItems;
  readonly segments: RenderSegment[];
}

/** A line whose segments have been built: what finishing its end needs to
 * know about how it was set. */
export interface BuiltLine {
  readonly line: Line;
  /** The float intrudes on this line. */
  readonly besideFloat: boolean;
  /** Index in `segments` of this line's first segment. */
  readonly firstSegment: number;
  /**
   * A paragraph-ending line that was not set to the measure. It ends where
   * its text ends, so nothing on it — least of all an object's junction — is
   * near the measure, and slack taken out of it would be slack the line
   * never needed: measured, a closing line whose only space sat beside an
   * object rendered that space 1.5px narrow, permanently, because a ragged
   * line is outside the correction window that would have restored it.
   * A natural ending is the one the breaker left alone: `layoutLines` gives a
   * fil line ratio 0 unless something asked for it to be filled, so anything
   * NONZERO here — `justify-all`, a `lastLineMinWidth` floor, `lastLineFit`
   * colouring, or an ending pressed past the measure — is a set line.
   */
  readonly raggedEnding: boolean;
  /** How much wider than the glue model asked this line's spaces render,
   * where the float-side spacing floor held them up. Finishing the line
   * takes it back out of the spacing. */
  floorOverflowPx: number;
  /** Model advance of each fixed-separator segment this line renders (and
   * of the collapsible space that hangs with a trailing run), keyed by its
   * index in `segments`. A trailing run's hang spans these whole boxes, so
   * the physical hang beside a float is shed across all of them. */
  readonly fixedSegmentWidth: Map<number, number>;
}

/**
 * What is safe to remove from a closing box's measured advance. The engine
 * clamps that box's own span at zero width, so a shed larger than its true
 * advance simply does not happen — and the model would then be describing a
 * narrower line than the DOM rendered. Canvas and DOM disagree about a
 * single cluster by a fraction of its width (a 20px Georgia period has been
 * seen 0.28px apart), so keep a proportional reserve and let the line's word
 * spaces, which are exact, pay for whatever that leaves unshed.
 */
export function shedCapacity(advance: number): number {
  return Math.max(0, advance - Math.max(0.5, advance * 0.1));
}

/**
 * Advance of the segment's terminal cluster: its own glyph advance plus the
 * letter-spacing that follows it, which is what a shed there can remove.
 */
function terminalClusterAdvance(
  segment: RenderSegment,
  endBox: Box | undefined,
  scan: ParagraphScan,
): number {
  if (endBox === undefined) return 0;
  const { terminal } = terminalSplit(segment.text);
  if (terminal === undefined || terminal === " ") return 0;
  const spec = scan.specs[scan.runs[endBox.run]!.spec]!;
  return Math.max(
    0,
    measureWidth(terminal, spec) *
      // A condensed line renders narrower than the spec measures.
      Math.min(1, segment.fontStretchPct / 100) +
      segment.resolvedLetterSpacingPx,
  );
}

/** Below this the kern would move the carrier by less than the engine can
 * paint, so the writer leaves it undeclared and an unkerned pair — the common
 * case — renders exactly as it did before. */
const KERN_EPSILON = 0.01;

/**
 * The kern between a shedding segment's terminal cluster and the cluster
 * before it: what the writer has to restore as layout once that cluster is
 * shaped in a run of its own (see RenderSegment.terminalKernPx). Undefined
 * when there is no pair to kern, or the font does not kern this one.
 */
function terminalPairKern(
  segment: RenderSegment,
  endBox: Box | undefined,
  scan: ParagraphScan,
): number | undefined {
  if (endBox === undefined) return undefined;
  // A CJK segment renders with `font-kerning: none` (see RenderSegment.cjk):
  // canvas and DOM disagree about kana pairs, so the model assumes solid
  // setting and the renderer matches it. There is no pair adjustment in the
  // DOM to restore, and canvas would happily measure one.
  if (segment.cjk === true) return undefined;
  const spec = scan.specs[scan.runs[endBox.run]!.spec]!;
  // A transformed run is measured from SOURCE text, with the probe carrying
  // the property. That is exact for a whole segment, but the pair alone can
  // render as different glyphs than it does in place (`capitalize` is
  // context-sensitive), and a kern measured for the wrong pair would move the
  // carrier by the wrong amount. Leave those runs as they were.
  if (spec.textTransform !== "none") return undefined;
  const { prev, terminal } = terminalSplit(segment.text);
  if (prev === undefined || terminal === undefined) return undefined;
  // Letter- and word-spacing enter each measurement once per cluster, so they
  // cancel and what remains is the pair adjustment alone. Measured at the
  // spec's own width: an expanded line's kern differs by hundredths of a
  // pixel, which the corrective pass absorbs like any other model drift.
  const kern =
    measureWidth(prev + terminal, spec) -
    measureWidth(prev, spec) -
    measureWidth(terminal, spec);
  return Math.abs(kern) > KERN_EPSILON ? kern : undefined;
}

/** Whether this line holds an atomic object, and so a break opportunity
 * between two of its own segments that nothing in the line can forbid. */
function hasObjectJunction(segments: readonly RenderSegment[], first: number): boolean {
  for (let i = first; i < segments.length; i++) {
    if (segments[i]!.atomic !== undefined) return true;
  }
  return false;
}

/** Tighten a line without collapsing protected word spaces. Returns the amount
 * it managed to take out, which is less than asked wherever the line's spaces
 * are already at their floor and its glyphs decline letter correction. */
export function tightenLine(
  segments: readonly RenderSegment[],
  first: number,
  px: number,
): number {
  if (px <= 0.001) return 0;
  const countAt = (index: number): number =>
    Math.max(
      0,
      segments[index]!.adjustableSpaceCount -
        (index === first ? segments[index]!.edgeTrim.lead : 0),
    );
  let remaining = px;
  const spaces = segments
    .slice(first)
    .reduce((sum, _segment, offset) => sum + countAt(first + offset), 0);
  const delta = spaces > 0 ? remaining / spaces : 0;
  for (let i = first; i < segments.length; i++) {
    const segment = segments[i]!;
    const count = countAt(i);
    if (count === 0) continue;
    const next = Math.max(segment.minimumWordSpacingPx, segment.wordSpacingPx - delta);
    remaining -= (segment.wordSpacingPx - next) * count;
    segment.wordSpacingPx = next;
  }

  if (remaining <= 0.001) return px;
  const charCounts = segments.slice(first).map((segment) =>
    segment.allowLetterCorrection
      ? Array.from(segment.text).filter((char) => char.trim()).length
      : 0,
  );
  const chars = charCounts.reduce((sum, count) => sum + count, 0);
  if (chars === 0) return px - remaining;
  const tracking = remaining / chars;
  for (let i = first; i < segments.length; i++) {
    const segment = segments[i]!;
    if (charCounts[i - first] === 0) continue;
    segment.resolvedLetterSpacingPx -= tracking;
    segment.letterSpacingPx = segment.resolvedLetterSpacingPx;
    if (countAt(i) > 0) {
      segment.wordSpacingPx += tracking;
      segment.minimumWordSpacingPx += tracking;
    }
  }
  return px;
}

/** The last box on the line: what closes it, whatever follows it. */
function closingBox(para: ParagraphItems, line: Line): Box | undefined {
  for (let i = line.end - 1; i >= line.start; i--) {
    const candidate = para.items[i]!;
    if (candidate.type === ItemType.Box) return candidate;
  }
  return undefined;
}

/**
 * Finish the line whose segments were just built, on the last of them: its
 * welds, its end margin, and everything a line beside a float or holding an
 * object needs there besides.
 */
export function finishLine(paragraph: SegmentedParagraph, built: BuiltLine): void {
  const { scan, segments } = paragraph;
  // A line has a segment of its own: layoutLines starts it at the first box
  // after the previous break, and every box flushes a segment (an object
  // its own, a float-excluded word an empty one). It could have none only if
  // the breaker broke at two breakpoints with no box between them, such as a
  // fixed-width space's break penalty and the guard penalty before a dash
  // that follows it; the line between would be empty and maximally bad, so
  // no break sequence the breaker prefers contains it. The check reads this
  // line's range rather than the paragraph's last segment, which would then
  // belong to the previous line.
  if (segments.length === built.firstSegment) return;
  const last = segments[segments.length - 1]!;
  const { line } = built;
  // The line's chosen break remains available. Only fixed separators
  // followed by another box on this same modeled line need welding.
  last.weldEnd = false;
  // Same rule for an object closing the line: the joint after it is the
  // break the next line begins at, and a word joiner in front of that
  // joint is exactly what would forbid it.
  if (last.atomic !== undefined) last.atomic.weldEnd = false;
  const endBox = closingBox(paragraph.para, line);
  const shed = built.besideFloat ? shedBesideFloat(paragraph, built, last, endBox) : NOTHING_SHED;
  // An object's junctions sit BETWEEN segments, where this line's nowrap
  // cannot reach: the engine measures the cumulative advance there and
  // decides on its own whether what follows still fits. Nothing shed from
  // the line's closing box can answer for that — a junction is not at the
  // end of the line — so the slack has to be in the spacing, which is also
  // why a line beside a float needs this on TOP of the pad it sheds.
  // Measured without it: Firefox moved everything after a native <math> to
  // the next line as soon as the advance reached the measure, which a
  // hanging comma after the formula makes exact.
  if (!built.raggedEnding && hasObjectJunction(segments, built.firstSegment)) {
    // What the line could actually give up, not what was asked of it: the
    // correction pass widens its set-or-ragged window by this, and a line
    // of fixed boxes that gave up nothing must not move that window.
    const slack = tightenLine(segments, built.firstSegment, WRAP_SAFETY_PAD_PX);
    if (slack > 0.001) last.objectTightenPx = slack;
  }
  // Whatever the writer ends up shedding, the carrier it sheds from is
  // shaped apart from the cluster before it. Hand it the pair kern that
  // costs, so the mark stays put against the glyph it follows.
  if (hangCarrierShed(last) > 0) {
    const kern = terminalPairKern(last, endBox, scan);
    if (kern !== undefined) last.terminalKernPx = kern;
  }
  // Provisional margin; the measured correction pass replaces its safety
  // component with physical spacing correction. The pad keeps the line
  // from re-wrapping before its (possibly deferred/parked) correction.
  last.marginEndPx = -(
    line.rightHang -
    shed.unshed -
    shed.endHang -
    shed.hyphenHang +
    line.overflowPx +
    WRAP_SAFETY_PAD_PX
  );
  // What the line will actually protrude: a hang its closing box could
  // not shed was paid for in spacing above, so it is no longer standing
  // outside the measure and must not be corrected for as though it were.
  last.rightHangPx = line.rightHang - shed.unshed;
  last.overflowPx = line.overflowPx;
  // A zero fixed hang still marks an unpadded painted element's REAL
  // close. Keep the safety/correction margin on that clone's outside;
  // an internal wrap in the same source run has no marker and retains
  // the ordinary per-line segment margin.
  if (endBox?.type === ItemType.Box && endBox.paintedEnd === true) {
    last.marginEndOwner = paragraph.runEdges[endBox.run]?.end?.marginOwner;
  }
}

/** How much of a float-side line's end its closing box took out of its own
 * advance rather than leaving to the end margin. */
interface FloatShed {
  /** Of the line's end hang, the part removed from the closing box. */
  endHang: number;
  /** Of the line's end hang, the part no box on the line could give up. */
  unshed: number;
  /** The hang removed from the pseudo-hyphen's advance instead. */
  hyphenHang: number;
  /** What the closing box can still give up after its hang. */
  padCapacity: number;
}

const NOTHING_SHED: Readonly<FloatShed> = { endHang: 0, unshed: 0, hyphenHang: 0, padCapacity: 0 };

/**
 * The end of a line beside the float, set the one way its fit test reads:
 * as advance. The hang comes off first, then the safety pad; whatever the
 * closing box cannot give up, the line pays for in spacing.
 */
function shedBesideFloat(
  paragraph: SegmentedParagraph,
  built: BuiltLine,
  last: RenderSegment,
  endBox: Box | undefined,
): FloatShed {
  const shed: FloatShed = { endHang: 0, unshed: 0, hyphenHang: 0, padCapacity: 0 };
  shedEndHang(shed, paragraph, built, last, endBox);
  shedHyphenHang(shed, paragraph.scan, built.line, last, endBox);
  shedSafetyPad(shed, paragraph, built, last, endBox);
  return shed;
}

/**
 * Chromium and Firefox evaluate a nowrap fragment's fit beside a
 * float from its physical typographic width, ignoring an end margin
 * that would make the same fragment fit elsewhere. Encode a terminal
 * glyph's hang as reduced letter advance there: its glyph stays
 * joined to the word, but its ink can paint beyond the shortened
 * line box. Painted inline boxes retain the ordinary margin
 * representation: their overhang is not a terminal glyph advance.
 */
function shedEndHang(
  shed: FloatShed,
  paragraph: SegmentedParagraph,
  built: BuiltLine,
  last: RenderSegment,
  endBox: Box | undefined,
): void {
  const { segments } = paragraph;
  const { line } = built;
  const requestedHang =
    !line.hyphenated &&
    endBox?.paintedEnd !== true &&
    line.rightHang > 0 &&
    endWithoutCollapsibleSpaces(last.text) > 0
      ? line.rightHang
      : 0;
  if (requestedHang > 0) {
    if (built.fixedSegmentWidth.has(segments.length - 1)) {
      // A trailing fixed-separator run hangs whole boxes, not one
      // glyph's protrusion: each separator can give up only its own
      // advance, so shed the hang backwards across the run (and the
      // collapsible space that hangs with it). Piling the whole run on
      // the final separator collapses that one advance and leaves the
      // rest inside the line, where the corrective pass would crush it
      // out of the line's word spaces.
      let remaining = requestedHang;
      for (
        let index = segments.length - 1;
        remaining > 0.001 && built.fixedSegmentWidth.has(index);
        index--
      ) {
        const hung = segments[index]!;
        const width = built.fixedSegmentWidth.get(index)!;
        const share = Math.min(remaining, width);
        hung.physicalEndHangPx = share;
        remaining -= share;
        if (index === segments.length - 1) shed.padCapacity = width - share;
        // The collapsible space hung with the run is a whitespace-only
        // segment, and corrective reads take an edge space from the
        // model rather than from a rect. Its hang has to come off there
        // too, or the model re-adds an advance the DOM no longer has.
        if (leadingCollapsibleSpaces(hung.text) === hung.text.length) {
          hung.edgeTrim = {
            ...hung.edgeTrim,
            modelPx: Math.max(0, hung.edgeTrim.modelPx - share),
          };
        }
      }
      shed.unshed = remaining;
    } else {
      const capacity = shedCapacity(terminalClusterAdvance(last, endBox, paragraph.scan));
      const share = Math.min(requestedHang, capacity);
      if (share > 0) last.physicalEndHangPx = share;
      shed.unshed = requestedHang - share;
      shed.padCapacity = capacity - share;
    }
  } else if (!line.hyphenated && endBox?.paintedEnd !== true) {
    shed.padCapacity = shedCapacity(terminalClusterAdvance(last, endBox, paragraph.scan));
  }
  shed.endHang = requestedHang - shed.unshed;
}

/**
 * A hyphen-ended line beside the float hangs its pseudo-hyphen the
 * same physical way — as reduced advance on the hyphen span itself
 * (letter-spacing after the "-"); a margin there is invisible to the
 * fit test and the whole line drops below the float.
 */
function shedHyphenHang(
  shed: FloatShed,
  scan: ParagraphScan,
  line: Line,
  last: RenderSegment,
  endBox: Box | undefined,
): void {
  const hyphenEndHang =
    line.hyphenated && line.rightHang > 0 && endBox !== undefined ? line.rightHang : 0;
  if (hyphenEndHang > 0) {
    last.hyphenEndHangPx = hyphenEndHang;
    const endSpec = scan.specs[scan.runs[endBox!.run]!.spec]!;
    last.hyphenLetterSpacingPx = endSpec.letterSpacingPx - hyphenEndHang;
  }
  shed.hyphenHang = hyphenEndHang;
}

/**
 * Beside a float the safety pad in the margin buys the line
 * nothing: the fit test reads the line's advance, and a margin is not
 * part of it. The model's own drift — a few hundredths of a pixel is
 * plenty — then drops the whole line under the float and leaves a
 * float-sized hole until the correction that would have fixed it
 * runs, which for an off-screen paragraph is never.
 *
 * So the pad is shed the way the hangs are, from the advance of
 * whichever box closes the line. That is free where the box has the
 * room, since nothing follows it: no glyph moves and the line paints
 * exactly where it did, only the box the engine measures gets
 * shorter.
 */
function shedSafetyPad(
  shed: FloatShed,
  paragraph: SegmentedParagraph,
  built: BuiltLine,
  last: RenderSegment,
  endBox: Box | undefined,
): void {
  const { scan } = paragraph;
  const { line } = built;
  const endSpec =
    endBox === undefined ? undefined : scan.specs[scan.runs[endBox.run]!.spec]!;
  const capacity =
    line.hyphenated && endBox !== undefined && endSpec !== undefined
      ? shedCapacity(
          paragraph.runsMetrics[endBox.run]!.hyphenWidth + endSpec.letterSpacingPx,
        ) - shed.hyphenHang
      : shed.padCapacity;
  const pad = Math.max(0, Math.min(WRAP_SAFETY_PAD_PX, capacity));
  if (pad > 0.001) {
    last.physicalPadPx = pad;
    // A hyphenated line sheds on the hyphen span the writer appends
    // after this segment, so the terminal cluster is left alone.
    if (line.hyphenated && endSpec !== undefined) {
      last.hyphenLetterSpacingPx =
        (last.hyphenLetterSpacingPx ?? endSpec.letterSpacingPx) - pad;
    }
  }
  // Whatever the closing box could not give up — of the hang, and of
  // the pad — the line pays for by setting that much tighter, which
  // is what the corrective pass does to it anyway when it runs. This
  // only moves the same reckoning to write time, where a line whose
  // correction is parked can still benefit from it. Spacing is exact,
  // unlike an advance the engine may clamp, so it is also what makes
  // the arithmetic above safe to be conservative with.
  tightenLine(
    paragraph.segments,
    built.firstSegment,
    built.floorOverflowPx + shed.unshed + (WRAP_SAFETY_PAD_PX - pad),
  );
}
