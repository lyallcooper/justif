/**
 * Turning the core's chosen Lines into the segment model the DOM writer
 * emits.
 *
 * This is where an abstract line — a range of items with a glue ratio and a
 * stretch — becomes concrete runs of text with the word-spacing,
 * letter-spacing and font-stretch that will make it set to exactly its
 * measure. It also decides everything about a line's EDGES: which characters
 * hang past them and how far, what the break between two lines is made of,
 * how a hyphen is carried, and what the trailing margin has to be so the
 * engine's own wrap breaks where the model chose.
 *
 * Each line is built in three steps. Its items are walked in order and
 * gathered into a pending segment (placeBox, placeGlue, placeObject), which
 * flushSegment turns into a RenderSegment with its spacing resolved for the
 * line. Its last segment is then finished in ./line-end.js, which owns the
 * end margin and everything shed beside a float. Last, the item it breaks at
 * decides the joint the next line opens with (jointAfterLine). The state
 * those steps share is explicit: a ParagraphContext for what outlives a line
 * (inline decorations open on one line and close on another), a LineContext
 * for the line being built, and the PendingSegment being gathered.
 *
 * Pure and stateless. It reads the same width helpers the run metrics were
 * priced with, deliberately: a space measured one way for pricing and another
 * for rendering is the drift the wrap guarantee then has to correct.
 */
import { CJK_CHAR } from "../core/cjk.js";
import { breakEndBox } from "../core/items.js";
import {
  type Box,
  type Glue,
  ItemType,
  type Line,
  type ParagraphItems,
  type RunMetrics,
} from "../core/types.js";
import { type BuiltLine, finishLine, type SegmentedParagraph } from "./line-end.js";
import { type FontSpec, transformedText } from "./measure.js";
import type { ParagraphScan } from "./read.js";
import type { RenderSegment } from "./render-segment.js";
import { separatorWidthIn, spaceWidthIn } from "./run-metrics.js";
import { leadingCollapsibleSpaces, trailingCollapsibleSpaces } from "./whitespace.js";

const AUTHOR_NO_BREAK_SPACE = /[\u00A0\u202F]/;
const DASH_JUNCTION = /[\u002D\u2010-\u2015]/;

// Both tags are literals, so these patterns are constant. They are consulted
// twice per rendered segment, on every patch and every resize step, which is
// often enough that rebuilding the RegExp per call showed up in a profile.
const LIGA_EXPLICITLY_OFF = /["']liga["']\s*(?:0|off)\b/i;
const CLIG_EXPLICITLY_OFF = /["']clig["']\s*(?:0|off)\b/i;

/** Browsers commonly suppress common ligatures when letter-spacing is
 * nonzero. Tracking introduces letter-spacing, so explicitly retain those
 * defaults without overriding an author's own ligature choices or losing
 * their other low-level feature settings. */
function trackingFeatureSettings(spec: FontSpec, active: boolean): string | undefined {
  if (!active || spec.letterSpacingPx !== 0) return undefined;
  if (spec.ligatures === "none" || /\bno-common-ligatures\b/.test(spec.ligatures)) {
    return undefined;
  }

  const settings = spec.featureSettings === "normal" ? [] : [spec.featureSettings];
  if (!LIGA_EXPLICITLY_OFF.test(spec.featureSettings)) settings.push('"liga" 1');
  if (!CLIG_EXPLICITLY_OFF.test(spec.featureSettings)) settings.push('"clig" 1');
  return settings.length > 0 ? settings.join(", ") : undefined;
}

/** What separates a line from the line after it. */
export interface LineJoint {
  readonly joint: RenderSegment["joint"];
  /** The joint stands for no source character at all (a break at an atomic
   * object's junction — see RenderSegment.jointVoid). */
  readonly void: boolean;
}

const HYPHEN_JOINT: LineJoint = { joint: "hyphen", void: false };
const SPACE_JOINT: LineJoint = { joint: "space", void: false };
const VOID_SPACE_JOINT: LineJoint = { joint: "space", void: true };
const WBR_JOINT: LineJoint = { joint: "wbr", void: false };

/** The joint between `line` and the next line, decided by the item the line
 * breaks at. */
export function jointAfterLine(para: ParagraphItems, line: Line): LineJoint {
  const brk = para.items[line.end];
  if (line.hyphenated) return HYPHEN_JOINT;
  if (brk !== undefined && brk.type === ItemType.Glue) return SPACE_JOINT;
  if (
    brk !== undefined &&
    brk.type === ItemType.Penalty &&
    brk.width === 0 &&
    !brk.flagged
  ) {
    // Unflagged zero-width penalties come in several kinds, told apart by
    // their discriminators. Hand-built zero-width penalties sit BEFORE a
    // glue at a real space: the break consumes that space, which must
    // still appear in the DOM text — a zero-width joint there would
    // silently delete it from copies and find-in-page. CJK inter-character
    // penalties have NO source space: a space joint would inject one into
    // copies (and render a visible gap), so they get the bare zero-width
    // joint, as do breaks a source zero-width space opens. Explicit-hyphen
    // breaks are flagged and keep the zero-width joint below.
    //
    // An atomic object's junction has no source space either, but cannot
    // use that zero-width joint: measured, Firefox ignores it between two
    // objects and runs a formula clean past the measure. It takes a flat
    // space instead, marked as standing for nothing so copies drop it
    // (see RenderSegment.jointVoid).
    if (brk.atomic === true) return VOID_SPACE_JOINT;
    return brk.cjk === true || brk.fixedSpace === true || brk.zeroWidthSpace === true
      ? WBR_JOINT
      : SPACE_JOINT;
  }
  return WBR_JOINT; // zero-width flagged penalty (dash break)
}

/**
 * Whether a line beside a float may correct its fit with letter-spacing as
 * well as word spacing: only where its boxes carry letterfit tracking flex,
 * and never in an RTL paragraph, which tracking leaves alone because
 * letterspacing a cursive script is wrong (see the `tracking` option).
 */
function allowsLetterCorrection(scan: ParagraphScan, para: ParagraphItems, line: Line): boolean {
  if (scan.direction === "rtl") return false;
  for (let i = line.start; i < line.end; i++) {
    const item = para.items[i]!;
    if (item.type === ItemType.Box && (item.trackStretch > 0 || item.trackShrink > 0)) {
      return true;
    }
  }
  return false;
}

/**
 * The item index of the collapsible space that hangs with the fixed
 * separators ending `line`, or -1 when there is none. It is the glue just
 * before that trailing run of other-space boxes, and only when the box the
 * line breaks after carries hang flex: then the space hangs with the run
 * and renders at its authored width in a segment of its own.
 */
export function trailingHangGlue(para: ParagraphItems, line: Line): number {
  const lineEndBox = breakEndBox(para, line.end);
  if (
    lineEndBox === undefined ||
    !(lineEndBox.hangStretch > 0 || lineEndBox.hangShrink > 0)
  ) {
    return -1;
  }
  let i = line.end - 1;
  let candidate = para.items[i];
  while (
    i >= line.start &&
    candidate?.type === ItemType.Box &&
    candidate.otherSpace === true
  ) {
    i--;
    candidate = para.items[i];
  }
  return i >= line.start &&
    candidate?.type === ItemType.Glue &&
    candidate.fixedSpaceInitial === true
    ? i
    : -1;
}

/**
 * The paragraph being segmented, and the state that has to outlive a line.
 *
 * Fixed inline boundaries (padding, borders, and generated content) add
 * layout width the corrective measurement can't see in text rects. It renders on
 * the clone around the run's first/last content. Attribute it to the
 * run's first/last SEGMENT: those share a line with the decorated clone
 * edge by construction (a break next to the element puts the joint
 * outside the clone), and corrections only need per-line totals.
 */
interface ParagraphContext extends SegmentedParagraph {
  /** Runs whose opening boundary a segment already carries. */
  readonly decorStartSeen: Set<number>;
  /** Each run with a closing boundary, and the index of its latest segment:
   * the boundary attaches to the last one once every line is built. */
  readonly lastSegForRun: Map<number, number>;
  /** The first-letter float's own styles have gone out on a segment. */
  floatStyleEmitted: boolean;
  /**
   * How much wider a synthetic run-boundary NBSP renders than the ordinary
   * space the model prices it as (see placeGlue), by spec key. Nearly every
   * font gives the two characters one advance, but macOS Charter maps U+00A0
   * to its own glyph at exactly twice the space width (Hoefler Text more than
   * triples it; Skia halves it) — enough that the boundary reads as a hole
   * while the corrective pass squeezes every other gap on the line to pay for
   * it. Probed lazily and per spec: a paragraph without a run boundary never
   * measures at all.
   */
  readonly nbspExcessByKey: Map<string, number>;
}

/** The line being built: what its walk has to carry from one item to the
 * next and, as a BuiltLine, what finishing its end will need. */
interface LineContext extends BuiltLine {
  /** See allowsLetterCorrection. */
  readonly letterCorrectionAllowed: boolean;
  /** The joint the line opens with. Its first segment that renders anything
   * carries it; every later one has "none". */
  joint: RenderSegment["joint"];
  jointFlat: boolean;
  jointVoid: boolean;
  /** Nothing has rendered on the line yet, so the next segment takes the
   * line-start protrusion. */
  first: boolean;
  /** A fixed box has already flushed, but an unrendered Penalty may still
   * separate it from the next Box. Retain its source edge so cross-run
   * dash junctions receive the same WJ protection as unflushed boxes. */
  fixedBoundary: { lastChar: string; run: number } | undefined;
  /** The last thing placed on this line was an atomic object, so a space
   * arriving now opens a segment rather than continuing one (see
   * placeGlue). */
  afterObject: boolean;
}

/**
 * The segment being gathered: consecutive items of one run that will share
 * one nowrap span, until flushSegment turns them into a RenderSegment and
 * starts the next. One record serves the whole paragraph.
 */
interface PendingSegment {
  text: string;
  /** Source run of the text; -1 while nothing is pending. */
  run: number;
  /** Letterfit tracking flex of the boxes gathered. */
  trackY: number;
  trackZ: number;
  /** Flex of the CJK inter-character glue gathered. */
  cjkY: number;
  cjkZ: number;
  hasCJK: boolean;
  /** Characters of the boxes gathered, for spreading letter-spacing. */
  boxChars: number;
  adjustableSpaceCount: number;
  /** True only while flushing authored whitespace excluded from this line's
   * adjustable glue. It owns a segment so correction cannot alter it. */
  fixedSpaceBox: boolean;
  /** The current fixed segment ends in a breakable other-space separator. */
  weldFixedSeparator: boolean;
  /** This segment opens with a SYNTHETIC boundary NBSP — glue the model
   * prices as an ordinary space — rather than with author no-break text,
   * whose real advance the box measurement already sees. */
  leadingSyntheticNbsp: boolean;
  /** The part of the text a floated first letter renders, in UTF-16 offsets. */
  flowExclusion: { start: number; end: number } | undefined;
  /** Set while flushing a rigid boundary glue's own segment. */
  rigidFlex: { stretch: number; shrink: number } | null;
}

function resetSegment(pending: PendingSegment): void {
  pending.text = "";
  pending.run = -1;
  pending.trackY = 0;
  pending.trackZ = 0;
  pending.cjkY = 0;
  pending.cjkZ = 0;
  pending.hasCJK = false;
  pending.boxChars = 0;
  pending.adjustableSpaceCount = 0;
  pending.fixedSpaceBox = false;
  pending.weldFixedSeparator = false;
  pending.leadingSyntheticNbsp = false;
  pending.flowExclusion = undefined;
  pending.rigidFlex = null;
}

export function buildRenderSegments(
  scan: ParagraphScan,
  runsMetrics: readonly RunMetrics[],
  para: ParagraphItems,
  lines: readonly Line[],
  lineOffset = 0,
): RenderSegment[] {
  const ctx: ParagraphContext = {
    scan,
    runsMetrics,
    para,
    segments: [],
    decorStartSeen: new Set(),
    lastSegForRun: new Map(),
    floatStyleEmitted: false,
    nbspExcessByKey: new Map(),
  };
  const pending: PendingSegment = {
    text: "",
    run: -1,
    trackY: 0,
    trackZ: 0,
    cjkY: 0,
    cjkZ: 0,
    hasCJK: false,
    boxChars: 0,
    adjustableSpaceCount: 0,
    fixedSpaceBox: false,
    weldFixedSeparator: false,
    leadingSyntheticNbsp: false,
    flowExclusion: undefined,
    rigidFlex: null,
  };
  const floatLines = scan.floatIntrusion?.lines ?? 0;
  // Joint preceding the NEXT line, decided by each line's breakpoint, and
  // whether the line it closes was set beside the float.
  let opening: LineJoint | undefined;
  let openingBesideFloat = false;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex]!;
    const besideFloat = lineOffset + lineIndex < floatLines;
    const joint = opening?.joint ?? "none";
    const lc: LineContext = {
      line,
      besideFloat,
      firstSegment: ctx.segments.length,
      raggedEnding: lineIndex === lines.length - 1 && line.glueRatio === 0,
      floorOverflowPx: 0,
      fixedSegmentWidth: new Map(),
      letterCorrectionAllowed: allowsLetterCorrection(scan, para, line),
      joint,
      jointFlat: joint === "space" && openingBesideFloat,
      jointVoid: opening?.void ?? false,
      first: true,
      fixedBoundary: undefined,
      afterObject: false,
    };
    // Flex gathered from items that rendered no text is the line's own: an
    // unflushed remainder never reaches the next line.
    resetSegment(pending);
    placeLineItems(ctx, lc, pending);
    finishLine(ctx, lc);
    opening = jointAfterLine(para, line);
    openingBesideFloat = besideFloat;
  }

  attachClosingDecorations(ctx);
  return ctx.segments;
}

/** Walk the line's items in order, gathering them into segments. */
function placeLineItems(ctx: ParagraphContext, lc: LineContext, pending: PendingSegment): void {
  const { items } = ctx.para;
  const { line } = lc;
  const hangGlue = trailingHangGlue(ctx.para, line);
  for (let i = line.start; i < line.end; i++) {
    const it = items[i]!;
    if (it.type === ItemType.Box) {
      if (it.atomic === true) placeObject(ctx, lc, pending, it);
      else placeBox(ctx, lc, pending, it);
    } else if (it.type === ItemType.Glue) {
      lc.fixedBoundary = undefined;
      if (i === hangGlue) placeHangingGlue(ctx, lc, pending, it);
      else placeGlue(ctx, lc, pending, it);
    }
    // Penalties not broken at render nothing.
  }
  flushSegment(ctx, lc, pending);
}

/**
 * An object stands alone: it is placed, not set, so it shares a
 * segment with no text — which is also what lets its own element
 * sit at its authored depth in the cloned inline ancestry.
 */
function placeObject(
  ctx: ParagraphContext,
  lc: LineContext,
  pending: PendingSegment,
  it: Box,
): void {
  flushSegment(ctx, lc, pending);
  lc.fixedBoundary = undefined;
  const { line } = lc;
  const srcRun = ctx.scan.runs[it.run]!;
  // Decoration accounting is the text path's, unchanged: an inline
  // whose whole content is one object opens its padding on that
  // object's segment and closes it there too.
  const decorPx = openingDecor(ctx, it.run);
  ctx.segments.push({
    text: "",
    atomic: {
      box: srcRun.atomic!,
      // A weld at the line's own edge would forbid the break the joint
      // there depends on. The trailing one is withdrawn by finishLine,
      // once the line's last segment is known.
      weldStart: !lc.first,
      weldEnd: true,
    },
    ancestors: srcRun.ancestors,
    wordSpacingPx: 0,
    adjustableSpaceCount: 0,
    minimumWordSpacingPx: 0,
    // Nothing about an object is spacing, so no correction may be
    // distributed onto it; the line's text carries the whole
    // adjustment. Its own measured rect still enters the line extent,
    // which is what makes a drifted object width self-correcting.
    allowLetterCorrection: false,
    letterSpacingPx: null,
    resolvedLetterSpacingPx: 0,
    fontStretchPct: 100,
    // An object protrudes nothing of its own, but a painted inline
    // opening on it still hangs its decoration into the margin.
    marginStartPx: lc.first ? -line.leftHang : 0,
    marginStartOwner:
      lc.first && line.leftHang > 0 ? srcRun.boxStartProtrusionOwner : undefined,
    marginEndPx: 0, // the line's last segment is patched by finishLine
    edgeTrim: { lead: 0, trail: 0, modelPx: 0 },
    decorPx,
    joint: lc.joint,
    jointFlat: lc.jointFlat ? true : undefined,
    jointVoid: lc.jointVoid ? true : undefined,
    marginEndOwner: undefined,
  });
  noteClosingDecor(ctx, it.run);
  consumeOpening(lc);
  lc.afterObject = true;
}

/** Gather a text box into the pending segment, first flushing what it
 * cannot share a segment with. */
function placeBox(
  ctx: ParagraphContext,
  lc: LineContext,
  pending: PendingSegment,
  it: Box,
): void {
  lc.afterObject = false;
  const ownFixedSegment =
    it.otherSpace === true || AUTHOR_NO_BREAK_SPACE.test(it.text);
  const firstChar = it.text[0] ?? "";
  if (lc.fixedBoundary !== undefined) {
    const junction = lc.fixedBoundary.lastChar + firstChar;
    if (lc.fixedBoundary.run !== it.run && DASH_JUNCTION.test(junction)) {
      pending.text = "\u2060";
    }
    lc.fixedBoundary = undefined;
  }
  if (ownFixedSegment && pending.run !== -1) {
    const junction = pending.text.slice(-1) + firstChar;
    const protect = pending.run !== it.run && DASH_JUNCTION.test(junction);
    flushSegment(ctx, lc, pending);
    if (protect) pending.text = "\u2060";
  }
  if (pending.run !== -1 && pending.run !== it.run) {
    // Glue-less run boundary. Dash-class characters allow a line
    // break here (UAX14 B2/HY) — e.g. code directly followed by an
    // em dash — so those junctions get a U+2060 WORD JOINER, which
    // forbids the break outright. Zero width and invisible; only
    // inserted at dash junctions since find-in-page cannot match
    // through it.
    const junction = pending.text.slice(-1) + firstChar;
    const risky = DASH_JUNCTION.test(junction);
    flushSegment(ctx, lc, pending);
    pending.text = risky ? "\u2060" : "";
  }
  pending.run = it.run;
  const textOffset = pending.text.length;
  pending.text += it.text;
  if (it.flowExclusion !== undefined) {
    const shifted = {
      start: textOffset + it.flowExclusion.start,
      end: textOffset + it.flowExclusion.end,
    };
    if (pending.flowExclusion === undefined) pending.flowExclusion = shifted;
    else pending.flowExclusion.end = shifted.end;
  }
  pending.trackY += it.trackStretch;
  pending.trackZ += it.trackShrink;
  pending.boxChars += it.flowChars ?? Array.from(it.text).length;
  if (!pending.hasCJK && CJK_CHAR.test(it.text)) pending.hasCJK = true;
  if (ownFixedSegment) {
    const boundary = { lastChar: it.text.slice(-1), run: it.run };
    pending.fixedSpaceBox = true;
    pending.weldFixedSeparator = it.otherSpace === true;
    flushSegment(ctx, lc, pending);
    if (it.otherSpace === true) lc.fixedSegmentWidth.set(ctx.segments.length - 1, it.width);
    lc.fixedBoundary = boundary;
  }
}

/**
 * A collapsible space immediately before the trailing fixed run
 * shares that run's hang when this boundary is selected.
 * Render it at its authored width in a correction-proof segment;
 * rightHang removes the complete sequence from line fitting.
 */
function placeHangingGlue(
  ctx: ParagraphContext,
  lc: LineContext,
  pending: PendingSegment,
  it: Glue,
): void {
  flushSegment(ctx, lc, pending);
  pending.run = it.run;
  pending.text = " ";
  pending.fixedSpaceBox = true;
  flushSegment(ctx, lc, pending);
  lc.fixedSegmentWidth.set(ctx.segments.length - 1, it.width);
}

/** Render a word space: inside the pending segment where it can be, in a
 * segment of its own where its width or shaping must stay its own. */
function placeGlue(
  ctx: ParagraphContext,
  lc: LineContext,
  pending: PendingSegment,
  it: Glue,
): void {
  if (it.cjk === true) {
    // CJK inter-character glue: no source character to emit — its
    // flex is pooled and rendered as this segment's letter-spacing
    // (see letterSpacingSpread). It always sits between two boxes of
    // one run, so no run-boundary handling is needed.
    pending.cjkY += it.stretch;
    pending.cjkZ += it.shrink;
    return;
  }
  const { scan } = ctx;
  const glueSpec = scan.specs[scan.runs[it.run]!.spec]!;
  if (glueSpec.variantPosition !== "normal") {
    // Firefox applies `font-variant-position` contextually across a
    // multiword shaping run: the same word and space can have
    // different advances when neighboring glyphs join that run.
    // The item model measures words and spaces independently, so
    // preserve those exact shaping boundaries in the rendered DOM.
    // A whitespace-only segment is safe here: write.ts already models
    // and excludes its edge space from corrective Range measurement.
    flushSegment(ctx, lc, pending);
    pending.run = it.run;
    pending.text = " ";
    pending.adjustableSpaceCount = 1;
    flushSegment(ctx, lc, pending);
    return;
  }
  if (it.rigid === true && lc.line.glueRatio < 0) {
    // A rigid boundary space on a SHRUNKEN line: its assigned width
    // differs from its run's interior spaces (shrink withheld), and
    // word-spacing is per segment — so it renders as its own
    // one-space segment with the glue's own flex. NBSP for the same
    // reason as cross-run boundary spaces below. On stretched lines
    // its width equals its neighbors' and the normal paths apply.
    flushSegment(ctx, lc, pending);
    pending.run = it.run;
    pending.text = "\u00A0";
    pending.adjustableSpaceCount = 1;
    pending.leadingSyntheticNbsp = true;
    pending.rigidFlex = { stretch: it.stretch, shrink: it.shrink };
    flushSegment(ctx, lc, pending);
    return;
  }
  // Mid-line spaces stay INSIDE a nowrap segment, in the segment of
  // THEIR OWN run (a prose space after a link must not render inside
  // the link). A space at a segment edge becomes U+00A0: NBSP is
  // line-break class GL — unbreakable by specification — so run
  // boundaries can never become stray wrap points, whatever the
  // engine's edge-space heuristics. Word-spacing applies to it
  // identically; the glyph advance usually matches too, and
  // flushSegment shaves off the surplus in the fonts where it does not.
  //
  // The space after an ATOMIC OBJECT takes the same treatment even
  // when it continues the run the object interrupted. Measured: a
  // plain space opening the segment after an object is where Firefox
  // ends the line, dropping the rest of a line that fit to the pixel
  // — the object's own word joiner cannot speak for a boundary the
  // space owns.
  if (!lc.afterObject && (pending.run === -1 || pending.run === it.run)) {
    pending.run = it.run;
    pending.text += " ";
    pending.adjustableSpaceCount++;
  } else {
    // Leading NBSP in the NEXT run's segment: outside the previous
    // element (no underline extension), unbreakable on both sides.
    flushSegment(ctx, lc, pending);
    pending.run = it.run;
    pending.text = "\u00A0";
    pending.adjustableSpaceCount = 1;
    pending.leadingSyntheticNbsp = true;
    lc.afterObject = false;
  }
}

/** Turn what is pending into a segment with its spacing resolved for the
 * line, and start the next. With nothing pending, nothing happens. */
function flushSegment(ctx: ParagraphContext, lc: LineContext, pending: PendingSegment): void {
  const { run, text } = pending;
  if (run < 0 || text.length === 0) return;
  const { scan, segments } = ctx;
  const { line, besideFloat, letterCorrectionAllowed } = lc;
  const { flowExclusion, fixedSpaceBox } = pending;
  // A first-letter exclusion can only occupy the paragraph's initial
  // source range. Item grouping can extend that first box across runs,
  // but the exclusion entering a rendered segment therefore still
  // starts at offset zero; leading collapsible whitespace was emitted
  // as glue before the box. Keep the prefix in source-text space.
  const floatedPrefix =
    flowExclusion === undefined ? undefined : text.slice(0, flowExclusion.end);
  const flowText =
    flowExclusion === undefined ? text : text.slice(flowExclusion.end);
  const ls = letterSpacingSpread(line, pending);
  // Edge spaces are excluded from the corrective width measurement
  // (they collapse when a retreated segment sits at a line start, making
  // rect widths position-dependent); their widths are modeled exactly:
  // stretched space advance plus this segment's word-spacing.
  const lead = leadingCollapsibleSpaces(flowText);
  // Compute trail on the post-lead remainder: a whitespace-only
  // segment (bare space between two inline elements of different
  // runs) must not count its single character as BOTH lead and trail
  // — modelPx would double and the corrective measurement would run
  // an inverted Range.
  const trail = lead < flowText.length ? trailingCollapsibleSpaces(flowText) : 0;
  const spec = scan.specs[scan.runs[run]!.spec]!;
  const table = ctx.runsMetrics[run]!.expansionRatios;
  const key = Math.round(line.fontStretch * 1000) / 1000;
  const ratio = table?.get(key) ?? 1;
  // An author no-break-space box is measured with the run's raw author
  // word-spacing and has no glue adjustment. Do not subtract `ls`: its
  // NBSPs are box characters, so inherited tracking legitimately
  // reaches them just like the model's boxChars/track flex.
  const wordSpacing = fixedSpaceBox
    ? spec.wordSpacingPx
    : lineWordSpacing(ctx, line, run, pending.rigidFlex ?? undefined);
  const spaceGlyphPx = spaceWidthIn(spec, () => scan.runs[run]!.text) * ratio;
  const spacePx = spaceGlyphPx + wordSpacing;
  const minimumWordSpacingPx = besideFloat && letterCorrectionAllowed
    ? Math.max(0, ((spaceGlyphPx + spec.wordSpacingPx) * 4) / 5) -
      spaceGlyphPx -
      ls
    : Number.NEGATIVE_INFINITY;
  const renderedWordSpacingPx = fixedSpaceBox
    ? wordSpacing
    : Math.max(wordSpacing - ls, minimumWordSpacingPx);
  const unclampedWordSpacingPx = fixedSpaceBox ? wordSpacing : wordSpacing - ls;
  const correctionSpaceCount = Math.max(
    0,
    pending.adjustableSpaceCount - (segments.length === lc.firstSegment ? lead : 0),
  );
  lc.floorOverflowPx +=
    (renderedWordSpacingPx - unclampedWordSpacingPx) * correctionSpaceCount;
  // Shave a fatter-than-space NBSP back to the glue width the model
  // assigned it. The character stays U+00A0 (the boundary must remain
  // unbreakable) and takes this segment's word-spacing like any other
  // space; only the surplus glyph advance comes off, as a negative start
  // margin — which measureLineExtent folds into the corrective model, so
  // the line's accounting stays exact. Zero for every font whose two
  // separators share an advance, and the declaration is then never
  // written.
  const nbspExcessPx =
    pending.leadingSyntheticNbsp && flowText.charCodeAt(0) === 0xa0
      ? nbspExcess(ctx, spec, run) * ratio
      : 0;
  const srcRun = scan.runs[run]!;
  const decorPx = openingDecor(ctx, run);
  const generatedWeldStart = decorPx !== undefined && srcRun.generatedStart !== undefined;
  segments.push({
    text: flowText,
    floatedPrefix,
    floatedStyle:
      floatedPrefix !== undefined && !ctx.floatStyleEmitted
        ? scan.floatIntrusion?.kind === "first-letter"
          ? scan.floatIntrusion.style
          : undefined
        : undefined,
    floatedInnerStyle:
      floatedPrefix !== undefined ? srcRun.floatInnerStyle : undefined,
    ancestors: srcRun.ancestors,
    wordSpacingPx: renderedWordSpacingPx,
    adjustableSpaceCount: pending.adjustableSpaceCount,
    minimumWordSpacingPx,
    allowLetterCorrection: !fixedSpaceBox,
    weldEnd: pending.weldFixedSeparator,
    generatedWeldStart: generatedWeldStart ? true : undefined,
    letterSpacingPx: ls !== 0 ? spec.letterSpacingPx + ls : null,
    resolvedLetterSpacingPx: spec.letterSpacingPx + ls,
    fontFeatureSettings: trackingFeatureSettings(
      spec,
      ls !== 0 || (besideFloat && letterCorrectionAllowed),
    ),
    isolateShaping: spec.variantPosition !== "normal",
    fontStretchPct: line.fontStretch,
    marginStartPx: (lc.first ? -line.leftHang : 0) - nbspExcessPx,
    marginEndPx: 0, // the line's last segment is patched by finishLine
    edgeTrim: { lead, trail, modelPx: (lead + trail) * spacePx },
    transformChangesLength: transformedText(flowText, spec).length !== flowText.length,
    decorPx,
    cjk: pending.hasCJK,
    joint: lc.joint,
    jointFlat: lc.jointFlat ? true : undefined,
    jointVoid: lc.jointVoid ? true : undefined,
    marginStartOwner:
      lc.first && line.leftHang > 0 ? srcRun.boxStartProtrusionOwner : undefined,
    // Assigned only to the line's actual final segment, by finishLine.
    // Pointing multiple entries at one clone would make correction
    // measurement count the clone's single margin more than once.
    marginEndOwner: undefined,
  });
  if (floatedPrefix !== undefined) ctx.floatStyleEmitted = true;
  noteClosingDecor(ctx, run);
  if (flowText.length > 0) consumeOpening(lc);
  resetSegment(pending);
}

/**
 * Letterfit tracking: this segment's boxes budgeted glueRatio × track
 * flex px of letterfit change; spread it as uniform letter-spacing
 * over the box characters. Spaces receive the same increment by CSS,
 * so the segment's word-spacing subtracts it — gaps stay exactly the
 * width the glue algebra assigned.
 * CJK inter-character glue renders the same way: it has no character
 * in the DOM (nothing for word-spacing to widen), so its assigned
 * flex — glueRatio × the segment's CJK glue pool — joins the
 * letter-spacing spread. Totals are exact (letter-spacing applies
 * per box character, and the spread is computed from that count);
 * only the intra-segment distribution differs from the glue model by
 * sub-pixel amounts, which the measured wrap guarantee absorbs.
 */
function letterSpacingSpread(line: Line, pending: PendingSegment): number {
  const trackFlex = line.trackRatio >= 0 ? pending.trackY : pending.trackZ;
  const cjkFlex = line.glueRatio >= 0 ? pending.cjkY : pending.cjkZ;
  const extraPx =
    (trackFlex > 0 ? line.trackRatio * trackFlex : 0) +
    (cjkFlex > 0 ? line.glueRatio * cjkFlex : 0);
  return pending.boxChars > 0 && extraPx !== 0 ? extraPx / pending.boxChars : 0;
}

/**
 * Absolute word-spacing for a run's spaces on this line: the author's own
 * word-spacing, the offset from the space glyph's advance to the glue
 * width the engine assigned (nonzero for pressured oversized spaces),
 * plus this line's glue adjustment. `flexOf` overrides the flex basis
 * for a rigid boundary glue rendered as its own segment: its shrink
 * differs from its run's interior spaces.
 */
function lineWordSpacing(
  ctx: ParagraphContext,
  line: Line,
  runIndex: number,
  flexOf?: { stretch: number; shrink: number },
): number {
  const { scan } = ctx;
  const metrics = ctx.runsMetrics[runIndex]!;
  const spec = scan.specs[scan.runs[runIndex]!.spec]!;
  // The rendered space advance (script-contextual — see spaceWidthIn)
  // is what CSS word-spacing adds to; the offset closes the gap from
  // that advance to the glue width the engine assigned.
  const widthOffset =
    metrics.space.width - spaceWidthIn(spec, () => scan.runs[runIndex]!.text);
  const pool = flexOf ?? metrics.space;
  const flex = line.glueRatio >= 0 ? pool.stretch : pool.shrink;
  return spec.wordSpacingPx + widthOffset + line.glueRatio * flex;
}

/** See ParagraphContext.nbspExcessByKey. */
function nbspExcess(ctx: ParagraphContext, spec: FontSpec, runIndex: number): number {
  let excess = ctx.nbspExcessByKey.get(spec.key);
  if (excess === undefined) {
    const context = (): string => ctx.scan.runs[runIndex]!.text;
    excess = separatorWidthIn(spec, context, "\u00A0") - separatorWidthIn(spec, context, " ");
    ctx.nbspExcessByKey.set(spec.key, excess);
  }
  return excess;
}

/** The line's opening joint has rendered: later segments continue the line. */
function consumeOpening(lc: LineContext): void {
  lc.joint = "none";
  lc.jointFlat = false;
  lc.jointVoid = false;
  lc.first = false;
}

/** The opening boundary a segment of the run carries: its start edge, on
 * the run's first segment only. */
function openingDecor(ctx: ParagraphContext, runIndex: number): number | undefined {
  const srcRun = ctx.scan.runs[runIndex]!;
  const startEdgePx = srcRun.startEdge?.advancePx ?? srcRun.padStartPx;
  if (startEdgePx === undefined || ctx.decorStartSeen.has(runIndex)) return undefined;
  ctx.decorStartSeen.add(runIndex);
  return startEdgePx;
}

/** Record the segment just pushed as the run's latest, if the run has a
 * closing boundary for its last one to carry. */
function noteClosingDecor(ctx: ParagraphContext, runIndex: number): void {
  const srcRun = ctx.scan.runs[runIndex]!;
  if ((srcRun.endEdge?.advancePx ?? srcRun.padEndPx) !== undefined) {
    ctx.lastSegForRun.set(runIndex, ctx.segments.length - 1);
  }
}

/** Closing decorations attach to each padded run's LAST segment — known
 * only now that every line is built. */
function attachClosingDecorations(ctx: ParagraphContext): void {
  for (const [runIndex, segIndex] of ctx.lastSegForRun) {
    const seg = ctx.segments[segIndex]!;
    const run = ctx.scan.runs[runIndex]!;
    const endEdge = run.endEdge;
    seg.decorPx = (seg.decorPx ?? 0) + (endEdge?.advancePx ?? run.padEndPx!);
    seg.decorEndOwner = run.endEdgeOwner ?? run.padEndOwner;
    if (run.generatedEnd !== undefined) seg.generatedWeldEnd = true;
  }
}
