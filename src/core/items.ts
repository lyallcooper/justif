import { INF_PENALTY } from "./badness.js";
import {
  ATOMIC_BREAK_PENALTY,
  dashJunctionClass,
  FIXED_SPACE_BREAK_PENALTY,
  isAnyDash,
  NEAR_PROHIBITIVE_PENALTY,
  NO_LINE_END,
  NO_LINE_START,
  splitAtDashes,
} from "./break-rules.js";
import {
  CJK_CHAR,
  CJK_GLUE_SHRINK,
  CJK_GLUE_STRETCH,
  cjkBreakAllowed,
  graphemes,
} from "./cjk.js";
import { clipExclusion, type Exclusion, excludeFlow } from "./flow-exclusion.js";
import {
  hyphenationBreaks,
  isApostrophe,
  MIN_HYPHENATION_LENGTH,
  WORD_CORE,
} from "./hyphenation-points.js";
import { withSums } from "./paragraph-items.js";
import {
  leadingProtrusion,
  protrusionHang,
  protrusionTable,
  trailingProtrusion,
} from "./protrusion-hang.js";
import {
  codePointLength,
  firstCodePoint,
  lastCodePoint,
  mayBeCJK,
  SOFT_HYPHEN,
  TEXT_SEPARATOR_SPLIT,
  ZERO_WIDTH_SPACE,
  zeroWidthSegmentEnd,
} from "./text-scan.js";
import {
  type Box,
  type BuildOptions,
  type Glue,
  type Item,
  ItemType,
  type Measure,
  type ParagraphItems,
  type Penalty,
  type RunMetrics,
  type RunText,
} from "./types.js";

// These helpers used to live here, and other modules still import them from
// this path.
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
  const items: Item[] = [];
  let pendingSpaceRun = -1;
  let pendingLeadingSpace = false;
  let hasBox = false;
  let hasFlowBox = false;

  // Inline box extras, painted-box scopes and no-break scopes
  // (RunText.padStartPx/padEndPx/paintedBox/atomicKey). pendingPad
  // accumulates until the element's first box exists (its own first piece
  // may be whitespace-only); lastBox is patched retroactively when a piece
  // marked padEndPx finishes. At a painted inline's REAL open/close, its
  // side inset replaces glyph protrusion so the enclosed glyph can meet the
  // measure while the decoration itself hangs outside it. Ordinary boxes
  // between those markers retain glyph protrusion at internal line slices.
  let pendingPad = 0;
  let explicitStart = false;
  let lastBox: Box | null = null;
  let lastBoxRun = -1;
  let lastBoxKey: number | undefined;
  let pieceKey: number | undefined;
  let piecePaintedStart = false;
  let piecePaintedEnd = false;
  let pendingBoxStartProtrusion = 0;
  let pendingPaintedStart = false;
  /** The last box emitted was an atomic object, so the junction in front of
   * whatever comes next is one the engine would break at (see
   * ATOMIC_BREAK_PENALTY). Cleared by any glue, which carries its own. */
  let atomicBreakPending = false;
  /** A zero-width space stands at the junction in front of whatever box
   * comes next: the last token ended in one, or the token about to be
   * emitted begins with one. Outside a nowrap element only; cleared, like
   * atomicBreakPending, by the next flushPendingSpace. */
  let zeroWidthBreakPending = false;

  const emitBox = (box: Box, runIndex: number): void => {
    if (pendingPad > 0 || pendingPaintedStart) {
      if (pendingPad > 0) {
        box.width += pendingPad;
        box.padPx = (box.padPx ?? 0) + pendingPad;
      }
      // Every pending side decoration precedes this same first glyph. A
      // painted descendant's own inset may have been recorded before an
      // unpainted padded ancestor closes in the DOM walk, so the complete
      // pending padding is the authoritative border-to-glyph distance.
      const boxHang = !pendingPaintedStart ? 0 : explicitStart
        ? pendingBoxStartProtrusion
        : Math.max(pendingBoxStartProtrusion, pendingPad);
      box.lp = boxHang;
      box.lpFirst = boxHang;
      pendingPad = 0;
      explicitStart = false;
      pendingBoxStartProtrusion = 0;
      pendingPaintedStart = false;
    }
    items.push(box);
    hasBox = true;
    // Emptiness only: UTF-16 length and code-point count are zero together.
    // An atomic box holds no text but does occupy flow, so a space after one
    // is an ordinary word space rather than a collapsed leading one.
    if ((box.flowChars ?? box.text.length) > 0 || box.atomic === true) hasFlowBox = true;
    lastBox = box;
    lastBoxRun = runIndex;
    lastBoxKey = pieceKey;
  };

  const hyphenRp = (run: RunMetrics): number =>
    piecePaintedEnd
      ? 0
      : protrusionHang(
          protrusionTable(opts, run, false),
          measure,
          "-",
          run,
          run.hyphenWidth,
          "r",
        );

  const makeBox = (
    text: string,
    runIndex: number,
    width: number,
    flowText = text,
    flowExclusion?: Exclusion,
  ): Box => {
    const run = runs[runIndex]!;
    let lp = 0;
    let rp = 0;
    let lpFirst = 0;
    if (opts.protrusion !== false && flowText.length > 0) {
      if (!piecePaintedStart) {
        lp = leadingProtrusion(opts, measure, flowText, run, false);
        lpFirst =
          (run.protrusionFirst ?? opts.protrusionFirst) === undefined
            ? lp
            : leadingProtrusion(opts, measure, flowText, run, true);
      }
      if (!piecePaintedEnd) rp = trailingProtrusion(opts, measure, flowText, run);
    }
    let expStretch = 0;
    let expShrink = 0;
    if (opts.expansion !== false) {
      if (run.ratioAtMax > 1) expStretch = width * (run.ratioAtMax - 1);
      if (run.ratioAtMin < 1) expShrink = width * (1 - run.ratioAtMin);
    }
    let trackStretch = 0;
    let trackShrink = 0;
    if (opts.tracking !== false) {
      trackStretch = width * opts.tracking.max;
      trackShrink = width * opts.tracking.shrink;
    }
    // Only a float-excluded box has a flow length of its own; the ordinary
    // case measures nothing (`flowText` IS `text`).
    let boxFlowChars: number | undefined;
    if (flowText !== text) {
      const flowChars = codePointLength(flowText);
      if (flowChars !== codePointLength(text)) boxFlowChars = flowChars;
    }
    return {
      type: ItemType.Box,
      width,
      run: runIndex,
      text,
      flowChars: boxFlowChars,
      flowExclusion,
      lp,
      lpFirst,
      rp,
      hangStretch: 0,
      hangShrink: 0,
      expStretch,
      expShrink,
      trackStretch,
      trackShrink,
    };
  };

  /**
   * Positional, and deliberately NOT an options bag: every break opportunity
   * in the document passes through here, and one uniform object literal keeps
   * the whole penalty stream on a single hidden class. The CJK joints keep
   * their own literal below rather than gaining a parameter here — their extra
   * `cjk` field would otherwise reshape every penalty in the stream.
   */
  const pushPenalty = (
    penalty: number,
    width: number,
    flagged: boolean,
    hyphen: boolean,
    rp: number,
    runIndex: number,
  ): void => {
    items.push({
      type: ItemType.Penalty,
      penalty,
      width,
      flagged,
      hyphen,
      rp,
      run: runIndex,
    } satisfies Penalty);
  };

  /**
   * The break a zero-width space opens: free, unflagged and without width,
   * like a CJK inter-character break, and like one it stands at no source
   * space, so the renderer must not turn it into one. It keeps its own
   * literal for the same reason the CJK joints do (see pushPenalty).
   */
  const pushZeroWidthBreak = (runIndex: number): void => {
    items.push({
      type: ItemType.Penalty,
      penalty: 0,
      width: 0,
      flagged: false,
      hyphen: false,
      rp: 0, // breakRp walks back to the box, whose own rp applies
      run: runIndex,
      zeroWidthSpace: true,
    } satisfies Penalty);
  };

  /**
   * The fragments of the token being emitted, as scratch arrays reused for the
   * whole paragraph. They are safe to reuse because a token is fully planned
   * and then fully emitted before the next one is touched: `pieceCount` is the
   * only live extent, so stale entries past it are unreachable. `pieceAfter`
   * says what follows fragment q — 0 nothing, 1 a hyphenation penalty, 2 an
   * dash penalty, 3 a near-prohibitive dash penalty, 4 a zero-width-space
   * break — and `pieceFromHyphenator` is meaningful only
   * where `pieceAfter` is 1.
   */
  const pieceText: string[] = [];
  const pieceAfter: number[] = [];
  const pieceFromHyphenator: boolean[] = [];
  let pieceCount = 0;
  /** Scratch break offsets for one hyphenated part, reused like the above. */
  const partBreaks: number[] = [];

  /**
   * Split one chunk (no dashes) at soft hyphens or hyphenator
   * points, APPENDING the fragments to the scratch arrays. Returns whether
   * they came from the hyphenator, which decides the penalty's `hyphen` flag
   * (and so whether pass 1 may break there).
   */
  const chunkPieces = (chunk: string, noHyphens: boolean): boolean => {
    if (noHyphens) {
      // CSS hyphens:none — strip soft hyphens instead of honoring them.
      const text = chunk.includes(SOFT_HYPHEN)
        ? chunk.split(SOFT_HYPHEN).join("")
        : chunk;
      if (text.length > 0) pieceText[pieceCount++] = text;
      return false;
    }
    if (chunk.includes(SOFT_HYPHEN)) {
      for (const part of chunk.split(SOFT_HYPHEN)) {
        if (part.length > 0) pieceText[pieceCount++] = part;
      }
      return false;
    }
    // The letter core WORD_CORE finds is a substring of the chunk, so a chunk
    // shorter than the minimum cannot contain a long enough core — a length
    // test settles it before the \p{L}-class regex, which would otherwise be
    // matched against every short token in the document (roughly 40% of
    // English tokens are under five characters).
    if (opts.hyphenate && chunk.length >= MIN_HYPHENATION_LENGTH) {
      const m = WORD_CORE.exec(chunk);
      if (m && m[2]!.length >= MIN_HYPHENATION_LENGTH) {
        const prefix = m[1]!;
        const core = m[2]!;
        const suffix = m[3]!;
        const first = pieceCount;
        // Start of the core text not yet emitted as a fragment.
        let from = 0;
        for (let partStart = 0; partStart < core.length; ) {
          let partEnd = partStart;
          while (partEnd < core.length && !isApostrophe(core.charCodeAt(partEnd))) partEnd++;
          if (partEnd - partStart >= MIN_HYPHENATION_LENGTH) {
            const part =
              partStart === 0 && partEnd === core.length ? core : core.slice(partStart, partEnd);
            partBreaks.length = 0;
            hyphenationBreaks(part, opts.hyphenate, partBreaks);
            // Slice the original (cased, as-written) core at the offsets.
            for (const offset of partBreaks) {
              pieceText[pieceCount++] = core.slice(from, partStart + offset);
              from = partStart + offset;
            }
          }
          partStart = partEnd + 1;
        }
        if (pieceCount > first) {
          pieceText[pieceCount++] = core.slice(from);
          if (prefix.length > 0) pieceText[first] = prefix + pieceText[first]!;
          if (suffix.length > 0) {
            pieceText[pieceCount - 1] = pieceText[pieceCount - 1]! + suffix;
          }
          return true;
        }
      }
    }
    pieceText[pieceCount++] = chunk;
    return false;
  };

  /**
   * Emit the word-space glue a previous whitespace run left pending, knowing
   * the run of the box that will follow it. Two space-position rules live
   * here: a space between two boxes of one nowrap element is unbreakable
   * (penalty ∞ in front — flex intact, break forbidden), and a space at a
   * font-family boundary shrinks only by `boundaryShrink` (rigid by
   * default; see BuildOptions.boundaryShrink).
   *
   * `dashInitial` says the box about to follow this space opens with a dash,
   * which earns the space a steep but finite penalty instead
   * (NEAR_PROHIBITIVE_PENALTY). `fixedSpaceInitial` absolutely forbids a
   * break that would put a fixed-width space at the start of a line. All
   * three prohibitions work the same way: a penalty item in FRONT of the
   * glue, which retires the glue's own break point (the breaker requires a
   * preceding box) and substitutes its own price. Breaking at that penalty
   * discards the glue, so the rare line that pays the dash price still
   * renders its space — segments.ts gives a break at a hand-built pre-glue
   * penalty the "space" joint for exactly this reason.
   */
  const flushPendingSpace = (
    nextRun: number,
    dashInitial = false,
    fixedSpaceInitial = false,
    /** First character of the box about to follow, when it is text. Empty for
     * an atomic object, which has no character to judge. */
    nextInitial = "",
    /** The box about to follow is itself an atomic object. */
    nextAtomic = false,
  ): void => {
    const zeroWidthBreak = zeroWidthBreakPending;
    zeroWidthBreakPending = false;
    if (pendingSpaceRun < 0 && (atomicBreakPending || nextAtomic) && !fixedSpaceInitial) {
      // No space separates this atomic from its neighbor, so the engine's own
      // opportunity here has no glue to stand on. Give it a penalty of its
      // own — unless a nowrap element encloses both sides, or the junction is
      // one the punctuation rules already reserve: a comma after an equation
      // belongs with it exactly as it does after a word, and an opening
      // bracket before one may no more end a line than it may before a dash.
      const last = items[items.length - 1];
      if (
        last?.type === ItemType.Box &&
        !(pieceKey !== undefined && pieceKey === lastBoxKey) &&
        (nextInitial === "" || !NO_LINE_START.test(nextInitial)) &&
        (last.text.length === 0 || !NO_LINE_END.test(lastCodePoint(last.text)))
      ) {
        items.push({
          type: ItemType.Penalty,
          penalty: ATOMIC_BREAK_PENALTY,
          width: 0,
          flagged: false,
          hyphen: false,
          rp: last.rp,
          run: nextRun,
          atomic: true,
        } satisfies Penalty);
      }
    }
    // A zero-width space at a junction with no space opens a break there
    // that no punctuation rule withdraws (LB8 outranks them), unless an
    // atomic junction penalty above already stands at it, a nowrap element
    // encloses both sides, or the break would start a line with a
    // fixed-width space, which this model never does.
    if (
      zeroWidthBreak &&
      pendingSpaceRun < 0 &&
      !fixedSpaceInitial &&
      items[items.length - 1]?.type === ItemType.Box &&
      !(pieceKey !== undefined && pieceKey === lastBoxKey)
    ) {
      pushZeroWidthBreak(nextRun);
    }
    atomicBreakPending = false;
    if (pendingSpaceRun >= 0 && hasBox) {
      const space = runs[pendingSpaceRun]!.space;
      if (
        pendingLeadingSpace ||
        fixedSpaceInitial ||
        (pieceKey !== undefined && pieceKey === lastBoxKey)
      ) {
        pushPenalty(INF_PENALTY, 0, false, false, 0, pendingSpaceRun);
      } else if (dashInitial) {
        pushPenalty(NEAR_PROHIBITIVE_PENALTY, 0, false, false, 0, pendingSpaceRun);
      }
      const boundary =
        lastBoxRun >= 0 && runs[lastBoxRun]!.familyKey !== runs[nextRun]!.familyKey;
      items.push({
        type: ItemType.Glue,
        width: pendingLeadingSpace ? 0 : space.width,
        stretch: pendingLeadingSpace ? 0 : space.stretch,
        stretchFil: 0,
        shrink: pendingLeadingSpace
          ? 0
          : boundary
            ? space.shrink * opts.boundaryShrink
            : space.shrink,
        run: pendingSpaceRun,
        rigid:
          !pendingLeadingSpace && boundary && opts.boundaryShrink < 1 ? true : undefined,
        fixedSpaceInitial: fixedSpaceInitial || undefined,
      } satisfies Glue);
    }
    pendingSpaceRun = -1;
    pendingLeadingSpace = false;
  };

  const pushWord = (
    token: string,
    runIndex: number,
    exclusion: Exclusion | null,
  ): void => {
    const run = runs[runIndex]!;

    // Plan all fragments: dash junctions ("self-made" → "self-" | "made"),
    // then soft-hyphen/hyphenator splits within each chunk.
    pieceCount = 0;
    if (pieceKey !== undefined) {
      // Inside a nowrap element nothing may break, so the token stays one box
      // (soft hyphens stripped like the noHyphens path) with no penalty after.
      chunkPieces(token, true);
      if (pieceCount > 0) pieceAfter[pieceCount - 1] = 0;
    } else {
      const noHyphens = run.noHyphens === true;
      // A zero-width space opens a break after itself (UAX #14 LB8), so the
      // token is planned as segments that each end just after an interior
      // run of them. Each segment keeps its zero-width spaces as box text and
      // is dashed and hyphenated on its own, so no hyphenator ever sees a
      // word that spans one. Runs at the token's edges open no break here:
      // the token's own neighbors decide those (see zeroWidthBreakPending).
      for (let segStart = 0; segStart < token.length; ) {
        const segEnd = zeroWidthSegmentEnd(token, segStart);
        const segment =
          segStart === 0 && segEnd === token.length ? token : token.slice(segStart, segEnd);
        const segmentBoundary = pieceCount - 1;
        const chunks = splitAtDashes(segment);
        for (let c = 0; c < chunks.length; c++) {
          const first = pieceCount;
          const fromHyphenator = chunkPieces(chunks[c]!, noHyphens);
          for (let q = first; q < pieceCount - 1; q++) {
            pieceAfter[q] = 1;
            pieceFromHyphenator[q] = fromHyphenator;
          }
          // A chunk that yielded NO fragments (a lone soft hyphen) has no last
          // fragment to hang the dash penalty on, and must not steal the
          // previous chunk's. A junction the dash rules forbid takes class 0:
          // with no penalty item between the two boxes the breaker has no
          // break point there at all, which is exactly the intent.
          if (pieceCount > first) {
            pieceAfter[pieceCount - 1] =
              c < chunks.length - 1 ? dashJunctionClass(chunks[c]!, chunks[c + 1]!) : 0;
          }
        }
        // The zero-width break joins two segments only when both produced
        // fragments; a segment that was nothing but soft hyphens has no box
        // to break in front of.
        if (segmentBoundary >= 0 && pieceCount - 1 > segmentBoundary) {
          pieceAfter[segmentBoundary] = 4;
        }
        segStart = segEnd;
      }
    }
    // A token with no measurable pieces (e.g. a lone soft hyphen) emits
    // nothing — and must not consume the pending space, or the next word
    // would get a doubled glue.
    if (pieceCount === 0) return;

    // A zero-width space at the very start of the token breaks against the
    // box in front of it when no space separates the two: an element
    // boundary inside a word. The break lands before the zero-width space
    // rather than after it, which nothing can tell apart.
    if (pieceKey === undefined && token.charCodeAt(0) === ZERO_WIDTH_SPACE) {
      zeroWidthBreakPending = true;
    }
    flushPendingSpace(runIndex, isAnyDash(token.charCodeAt(0)), false, firstCodePoint(token));
    zeroWidthBreakPending =
      pieceKey === undefined && token.charCodeAt(token.length - 1) === ZERO_WIDTH_SPACE;

    // The shape almost every prose token has — one unbreakable fragment with
    // nothing withdrawn from flow — is the whole token measured once. The
    // prefix bookkeeping below degenerates to exactly this for it.
    if (pieceCount === 1 && pieceAfter[0] === 0 && exclusion === null) {
      const only = pieceText[0]!;
      emitBox(makeBox(only, runIndex, measure.width(only, run)), runIndex);
      return;
    }

    // Fragment widths are measured incrementally over token prefixes so they
    // sum exactly to the kerned whole-token width: adding break opportunities
    // never perturbs lines that don't use them, and a line broken at a
    // fragment gets exactly the width of its rendered prefix.
    let acc = "";
    let accWidth = 0;
    let tokenOffset = 0;
    for (let q = 0; q < pieceCount; q++) {
      const text = pieceText[q]!;
      acc += text;
      const start = tokenOffset;
      const { flowText, flowExclusion: boxExclusion } = excludeFlow(
        text,
        start,
        exclusion,
      );
      tokenOffset = start + text.length;
      const flowPrefix =
        exclusion === null
          ? acc
          : acc.slice(0, Math.max(0, exclusion.start)) + acc.slice(Math.min(acc.length, exclusion.end));
      const prefixWidth = measure.width(flowPrefix, run);
      const box = makeBox(text, runIndex, prefixWidth - accWidth, flowText, boxExclusion);
      accWidth = prefixWidth;
      emitBox(box, runIndex);
      const after = pieceAfter[q]!;
      if (after === 1) {
        pushPenalty(
          opts.hyphenPenalty,
          run.hyphenWidth,
          true,
          pieceFromHyphenator[q]!,
          hyphenRp(run),
          runIndex,
        );
      } else if (after === 2 || after === 3) {
        // The dash is box text, so the break inherits the box's own
        // right protrusion rather than a materialized hyphen's.
        pushPenalty(
          after === 3 ? NEAR_PROHIBITIVE_PENALTY : opts.exHyphenPenalty,
          0,
          true,
          false,
          box.rp,
          runIndex,
        );
      } else if (after === 4) {
        pushZeroWidthBreak(runIndex);
      }
    }
  };

  /**
   * Emit one atomic object as a rigid box: an equation, an inline-block, any
   * inline-level thing the model places whole. Its width was measured in the
   * author's own layout, and every flex a Box can carry is deliberately zero
   * — protrusion describes glyph shapes, expansion and letterfit reshape
   * glyph runs, and this box has no glyphs to speak for. A line that ends or
   * begins with one therefore sets flush against it, which is what the
   * object's own edge is.
   */
  const pushAtomic = (widthPx: number, runIndex: number): void => {
    // A ZERO-WIDTH object offers no junction of its own, in either
    // direction: it is an out-of-flow subtree carried for its DOM, and there
    // is nothing at it for a line to break around. Offering one would let a
    // line break inside the word an absolutely positioned span sits in.
    // Where such a subtree is the hidden half of a formula — KaTeX emits its
    // MathML that way — the junction beside the VISIBLE half serves both;
    // breaking there leaves the hidden half on the line above, which is a
    // difference nothing can see.
    const occupies = widthPx > 0;
    flushPendingSpace(runIndex, false, false, "", occupies);
    emitBox(
      {
        type: ItemType.Box,
        width: widthPx,
        run: runIndex,
        text: "",
        lp: 0,
        lpFirst: 0,
        rp: 0,
        hangStretch: 0,
        hangShrink: 0,
        expStretch: 0,
        expShrink: 0,
        trackStretch: 0,
        trackShrink: 0,
        atomic: true,
      },
      runIndex,
    );
    // A nowrap element around this object forbids the junction after it, as
    // it forbids every other break between its own boxes.
    atomicBreakPending = occupies && pieceKey === undefined;
  };

  /** Emit one fixed-width CSS other-space separator as source-preserving box
   * text. Under white-space: normal, a trailing run hangs: its characters and
   * advances remain measurable, but the complete run is excluded from line
   * fitting and justification. Unicode forbids a break before a fixed-width
   * separator, so adjacent separators expose one opportunity after the run.
   */
  const pushOtherSpace = (
    separator: string,
    runIndex: number,
    exclusion: Exclusion | null,
  ): void => {
    const run = runs[runIndex]!;
    flushPendingSpace(runIndex, false, true);
    const precedingItem = items[items.length - 1];
    const leadingGlue =
      precedingItem?.type === ItemType.Glue && precedingItem.fixedSpaceInitial === true
        ? precedingItem
        : undefined;
    // The run this separator continues ends either directly behind, or behind
    // the guard penalty and glue that a collapsible space between two fixed
    // separators just flushed (flushPendingSpace always guards a
    // fixedSpaceInitial glue with exactly one penalty in front of it).
    let chainIndex = items.length - 1;
    if (leadingGlue !== undefined) chainIndex -= 2;
    const boundary = items[chainIndex];
    // Discovering another fixed separator removes the provisional boundary.
    // The new last box inherits the complete run's hang width.
    const behindBoundary = items[chainIndex - 1];
    if (
      boundary?.type === ItemType.Penalty &&
      boundary.fixedSpace === true &&
      behindBoundary?.type === ItemType.Box &&
      behindBoundary.otherSpace === true
    ) {
      items.splice(chainIndex, 1);
      chainIndex -= 1;
    }
    const precedingBox = items[chainIndex];
    const { flowText, flowExclusion } = excludeFlow(separator, 0, exclusion);
    const width = measure.width(flowText, run);
    const box = makeBox(separator, runIndex, width, flowText, flowExclusion);
    box.otherSpace = true;
    box.rp =
      width +
      (precedingBox?.type === ItemType.Box && precedingBox.otherSpace === true
        ? precedingBox.rp
        : 0) +
      (leadingGlue?.width ?? 0);
    box.hangStretch =
      (precedingBox?.type === ItemType.Box && precedingBox.otherSpace === true
        ? precedingBox.hangStretch
        : 0) + (leadingGlue?.stretch ?? 0);
    box.hangShrink =
      (precedingBox?.type === ItemType.Box && precedingBox.otherSpace === true
        ? precedingBox.hangShrink
        : 0) + (leadingGlue?.shrink ?? 0);
    emitBox(box, runIndex);
    if (pieceKey === undefined && separator !== "\u2007") {
      items.push({
        type: ItemType.Penalty,
        penalty: FIXED_SPACE_BREAK_PENALTY,
        width: 0,
        flagged: false,
        hyphen: false,
        rp: 0,
        run: runIndex,
        fixedSpace: true,
      } satisfies Penalty);
    }
  };

  /**
   * A token containing CJK text (no whitespace, like every token here):
   * each CJK grapheme cluster becomes its own box, and every legal
   * inter-cluster boundary gets penalty(0) + zero-width stretchable glue —
   * a break opportunity WITHOUT a space, plus the flex Japanese
   * justification distributes between characters. Kinsoku-prohibited
   * boundaries (a line may not start with 。、」ー small kana… nor end
   * with 「（…) keep the glue but carry an infinite penalty; the glue is
   * never breakable on its own because it always follows a penalty (the
   * breaker's glue rule requires a preceding BOX). Embedded non-CJK
   * stretches (Latin words, digits) stay single boxes: hyphenation never
   * runs inside a mixed token, and NO break opportunity is invented inside
   * them — only at their CJK boundaries, where UAX #14 allows one.
   */
  const pushCJKToken = (
    token: string,
    runIndex: number,
    exclusion: Exclusion | null,
  ): void => {
    const run = runs[runIndex]!;
    // Soft hyphens are meaningless between ideographs; strip them (the
    // Latin path likewise drops them from the emitted text).
    const clean = token.split(SOFT_HYPHEN).join("");
    if (clean.length === 0) return;

    // Each CJK cluster is its own group; consecutive non-CJK clusters
    // merge into one opaque group.
    interface Group {
      cjk: boolean;
      text: string;
      flowText: string;
      flowExclusion?: Exclusion;
    }
    const groups: Group[] = [];
    let tokenOffset = 0;
    for (const cluster of graphemes(clean)) {
      const cjk = CJK_CHAR.test(cluster);
      const start = tokenOffset;
      const { flowText, flowExclusion: clusterExclusion } = excludeFlow(
        cluster,
        start,
        exclusion,
      );
      tokenOffset = start + cluster.length;
      const last = groups[groups.length - 1];
      if (!cjk && last !== undefined && !last.cjk) {
        const previousLength = last.text.length;
        last.text += cluster;
        last.flowText += flowText;
        if (clusterExclusion !== undefined) {
          const shifted = {
            start: previousLength + clusterExclusion.start,
            end: previousLength + clusterExclusion.end,
          };
          if (last.flowExclusion === undefined) last.flowExclusion = shifted;
          else last.flowExclusion.end = shifted.end;
        }
      } else groups.push({ cjk, text: cluster, flowText, flowExclusion: clusterExclusion });
    }

    flushPendingSpace(runIndex, isAnyDash(clean.charCodeAt(0)), false, firstCodePoint(clean));

    // Each group is measured in ISOLATION, deliberately unlike pushWord's
    // prefix-incremental scheme: engines disagree on kana kerning between
    // canvas and DOM (Chromium's DOM kerns kana pairs its canvas never
    // measures; WebKit is the inverse), so cross-cluster kerning cannot be
    // modeled consistently. Instead the model assumes NO kerning between
    // clusters — the traditional solid setting (bete-gumi) — and the
    // renderer disables it in the DOM to match (font-kerning: none on
    // CJK-bearing segments; see write.ts).
    let prev: { group: Group; width: number } | null = null;
    for (const group of groups) {
      const width = measure.width(group.flowText, run);
      if (prev !== null) {
        const before = prev.group.cjk
          ? prev.group.text
          : (graphemes(prev.group.text).pop() ?? "");
        const after = group.cjk ? group.text : (graphemes(group.text)[0] ?? "");
        items.push({
          type: ItemType.Penalty,
          // Inside a nowrap element every inter-cluster boundary is
          // break-prohibited; the glue still flexes for justification.
          penalty:
            prev.group.flowText.length > 0 &&
            pieceKey === undefined &&
            cjkBreakAllowed(before, after)
              ? 0
              : INF_PENALTY,
          width: 0,
          flagged: false,
          hyphen: false,
          rp: 0, // breakRp walks back to the box, whose own rp applies
          run: runIndex,
          cjk: true,
        } satisfies Penalty);
        // Glue basis ≈ the em: the neighboring CJK cluster's advance (mean
        // of the two when both are CJK — punctuation and halfwidth kana
        // then flex less, as they should). Never the non-CJK side: a whole
        // Latin word's width would wildly over-flex its two boundaries.
        const basis =
          prev.group.flowText.length === 0
            ? 0
            : prev.group.cjk && group.cjk
            ? (prev.width + width) / 2
            : prev.group.cjk
              ? prev.width
              : width;
        items.push({
          type: ItemType.Glue,
          width: 0,
          stretch: CJK_GLUE_STRETCH * basis,
          stretchFil: 0,
          shrink: CJK_GLUE_SHRINK * basis,
          run: runIndex,
          cjk: true,
        } satisfies Glue);
      }
      emitBox(
        makeBox(group.text, runIndex, width, group.flowText, group.flowExclusion),
        runIndex,
      );
      prev = { group, width };
    }
  };

  for (const piece of texts) {
    const { text, run } = piece;
    pieceKey = piece.atomicKey;
    piecePaintedStart = piece.paintedBox === true || piece.paintedStart === true;
    piecePaintedEnd = piece.paintedBox === true || piece.paintedEnd === true;
    if (piece.startEdge !== undefined) {
      pendingPad += piece.startEdge.advancePx;
      pendingPaintedStart = true;
      explicitStart = true;
      pendingBoxStartProtrusion += opts.protrusion === false ? 0 : piece.startEdge.protrusionPx;
    } else if (piece.padStartPx !== undefined) pendingPad += piece.padStartPx;
    if (
      piece.startEdge === undefined && opts.protrusion !== false &&
      piece.boxStartProtrusionPx !== undefined
    ) {
      pendingPaintedStart = true;
      pendingBoxStartProtrusion += piece.boxStartProtrusionPx;
    }
    if (piece.atomic !== undefined) {
      // An atomic piece carries no text to tokenize; its extras (a padded
      // element opening or closing on it) are handled around this block
      // exactly as they are for text.
      pushAtomic(piece.atomic.widthPx, run);
    }
    // Capturing split groups alternate with text. Separator entries are
    // classified from their first code unit: fixed-width separators are
    // single characters, while document-whitespace runs begin with one of
    // the four characters CSS collapses under white-space: normal.
    const parts = text.split(TEXT_SEPARATOR_SPLIT);
    let pieceOffset = 0;
    for (let pi = 0; pi < parts.length; pi++) {
      const part = parts[pi]!;
      if (part.length === 0) continue;
      const partStart = pieceOffset;
      pieceOffset = partStart + part.length;
      if ((pi & 1) === 1) {
        const separator = part.charCodeAt(0);
        if (
          separator === 0x09 ||
          separator === 0x0a ||
          separator === 0x0d ||
          separator === 0x20
        ) {
          if (hasBox) {
            pendingSpaceRun = run;
            pendingLeadingSpace = !hasFlowBox;
          }
        } else {
          const overlap = clipExclusion(
            piece.flowExclusion,
            partStart,
            part.length,
          );
          pushOtherSpace(part, run, overlap);
        }
        continue;
      }
      const overlap = clipExclusion(piece.flowExclusion, partStart, part.length);
      if (mayBeCJK(part) && CJK_CHAR.test(part)) {
        pushCJKToken(part, run, overlap);
      } else {
        pushWord(part, run, overlap);
      }
    }
    // The element's trailing extras ride its LAST box, wherever the last
    // box-bearing piece was (this piece may end in whitespace, or be
    // whitespace-only). The reader guarantees a padded element contains at
    // least one box-worthy character, so lastBox is that element's. (The
    // cast: lastBox is only ever assigned inside emitBox, which TS's
    // narrowing can't see.)
    const lb = lastBox as Box | null;
    if (piece.endEdge !== undefined && lb !== null) {
      lb.paintedEnd = true;
      lb.width += piece.endEdge.advancePx;
      lb.padPx = (lb.padPx ?? 0) + piece.endEdge.advancePx;
      lb.rp = opts.protrusion === false ? 0 : piece.endEdge.protrusionPx;
    } else if ((piece.padEndPx !== undefined || piece.boxEndProtrusionPx !== undefined) && lb !== null) {
      if (piece.padEndPx !== undefined) {
        lb.width += piece.padEndPx;
        lb.padPx = (lb.padPx ?? 0) + piece.padEndPx;
      }
      if (piece.boxEndProtrusionPx !== undefined) {
        // Presence marks the real close even when the painted box is
        // unpadded (fixed hang 0). Padding accumulated on this same raw run
        // can include unpainted ancestors outside the painter.
        lb.paintedEnd = true;
        lb.rp =
          opts.protrusion === false
            ? 0
            : Math.max(piece.boxEndProtrusionPx, piece.padEndPx ?? 0);
      } else if (lb.paintedEnd === true) {
        // A later whitespace-only run may carry an unpainted ancestor's
        // closing padding while still referring to the painted descendant's
        // last box. Extend that already-established optical inset.
        if (opts.protrusion !== false) lb.rp += piece.padEndPx ?? 0;
      } else {
        // Ordinary padded inline: its decoration, not glyph punctuation,
        // remains the boundary, but no painted-box hanging is requested.
        lb.rp = 0;
      }
    }
  }
  pieceKey = undefined;
  piecePaintedStart = false;
  piecePaintedEnd = false;

  // \penalty10000 \parfillskip \penalty-10000
  pushPenalty(INF_PENALTY, 0, false, false, 0, 0);
  items.push({ type: ItemType.Glue, width: 0, stretch: 0, stretchFil: 1, shrink: 0, run: 0 });
  pushPenalty(-INF_PENALTY, 0, false, false, 0, 0);

  return withSums(items, runs);
}
