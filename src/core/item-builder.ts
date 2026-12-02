/**
 * The state buildItems carries from one token to the next while it flattens
 * a paragraph's runs into the Knuth-Plass item stream, and the methods that
 * emit items against it. Every field below used to be a variable captured
 * by one long closure; as fields, each piece of cross-token state is named
 * and documented in one place, and each method reads as a unit.
 */
import { INF_PENALTY } from "./badness.js";
import {
  ATOMIC_BREAK_PENALTY,
  FIXED_SPACE_BREAK_PENALTY,
  isAnyDash,
  JunctionBreak,
  NEAR_PROHIBITIVE_PENALTY,
  NO_LINE_END,
  NO_LINE_START,
} from "./break-rules.js";
import {
  CJK_CHAR,
  CJK_GLUE_SHRINK,
  CJK_GLUE_STRETCH,
  cjkBreakAllowed,
  graphemes,
} from "./cjk.js";
import { clipExclusion, type Exclusion, excludeFlow } from "./flow-exclusion.js";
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
} from "./text-scan.js";
import { TokenPlan } from "./token-plan.js";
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

/** One box-to-be of a CJK token: a CJK grapheme cluster, or a run of
 * consecutive non-CJK clusters merged into one opaque group. */
interface CJKGroup {
  cjk: boolean;
  text: string;
  flowText: string;
  flowExclusion?: Exclusion;
}

export class ItemBuilder {
  readonly items: Item[] = [];

  /** Run of the collapsible whitespace waiting to become glue in front of
   * the next box, or −1 when none is pending. */
  private pendingSpaceRun = -1;
  /** The pending whitespace precedes every box that occupies flow, so it
   * becomes an unbreakable zero-width glue rather than a word space. */
  private pendingLeadingSpace = false;
  private hasBox = false;
  /** Some box so far occupies flow (has text left after a float's exclusion,
   * or is an atomic object). */
  private hasFlowBox = false;

  // Inline box extras, painted-box scopes and no-break scopes
  // (RunText.padStartPx/padEndPx/paintedBox/atomicKey). pendingPad
  // accumulates until the element's first box exists (its own first piece
  // may be whitespace-only); lastBox is patched retroactively when a piece
  // marked padEndPx finishes. At a painted inline's REAL open/close, its
  // side inset replaces glyph protrusion so the enclosed glyph can meet the
  // measure while the decoration itself hangs outside it. Ordinary boxes
  // between those markers retain glyph protrusion at internal line slices.
  private pendingPad = 0;
  private explicitStart = false;
  private lastBox: Box | null = null;
  private lastBoxRun = -1;
  private lastBoxKey: number | undefined = undefined;
  private pieceKey: number | undefined = undefined;
  private piecePaintedStart = false;
  private piecePaintedEnd = false;
  private pendingBoxStartProtrusion = 0;
  private pendingPaintedStart = false;
  /** The last box emitted was an atomic object, so the junction in front of
   * whatever comes next is one the engine would break at (see
   * ATOMIC_BREAK_PENALTY). Cleared by any glue, which carries its own. */
  private atomicBreakPending = false;
  /** A zero-width space stands at the junction in front of whatever box
   * comes next: the last token ended in one, or the token about to be
   * emitted begins with one. Outside a nowrap element only; cleared, like
   * atomicBreakPending, by the next flushPendingSpace. */
  private zeroWidthBreakPending = false;

  /** The fragments of the token pushWord is emitting, reused for every token. */
  private readonly plan = new TokenPlan();

  constructor(
    private readonly runs: readonly RunMetrics[],
    private readonly opts: BuildOptions,
    private readonly measure: Measure,
  ) {}

  /**
   * Tokenizes one RunText and emits its items, applying the inline-element
   * extras it opens and closes around them.
   */
  addPiece(piece: RunText): void {
    const { text, run } = piece;
    const opts = this.opts;
    this.pieceKey = piece.atomicKey;
    this.piecePaintedStart = piece.paintedBox === true || piece.paintedStart === true;
    this.piecePaintedEnd = piece.paintedBox === true || piece.paintedEnd === true;
    if (piece.startEdge !== undefined) {
      this.pendingPad += piece.startEdge.advancePx;
      this.pendingPaintedStart = true;
      this.explicitStart = true;
      this.pendingBoxStartProtrusion +=
        opts.protrusion === false ? 0 : piece.startEdge.protrusionPx;
    } else if (piece.padStartPx !== undefined) this.pendingPad += piece.padStartPx;
    if (
      piece.startEdge === undefined && opts.protrusion !== false &&
      piece.boxStartProtrusionPx !== undefined
    ) {
      this.pendingPaintedStart = true;
      this.pendingBoxStartProtrusion += piece.boxStartProtrusionPx;
    }
    if (piece.atomic !== undefined) {
      // An atomic piece carries no text to tokenize; its extras (a padded
      // element opening or closing on it) are handled around this block
      // exactly as they are for text.
      this.pushAtomic(piece.atomic.widthPx, run);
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
          if (this.hasBox) {
            this.pendingSpaceRun = run;
            this.pendingLeadingSpace = !this.hasFlowBox;
          }
        } else {
          const overlap = clipExclusion(
            piece.flowExclusion,
            partStart,
            part.length,
          );
          this.pushOtherSpace(part, run, overlap);
        }
        continue;
      }
      const overlap = clipExclusion(piece.flowExclusion, partStart, part.length);
      if (mayBeCJK(part) && CJK_CHAR.test(part)) {
        this.pushCJKToken(part, run, overlap);
      } else {
        this.pushWord(part, run, overlap);
      }
    }
    // The element's trailing extras ride its LAST box, wherever the last
    // box-bearing piece was (this piece may end in whitespace, or be
    // whitespace-only). The reader guarantees a padded element contains at
    // least one box-worthy character, so lastBox is that element's.
    const lb = this.lastBox;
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

  /** Ends the stream with the parfillskip tail and attaches its sums. */
  finish(): ParagraphItems {
    // \penalty10000 \parfillskip \penalty-10000
    this.pushPenalty(INF_PENALTY, 0, false, false, 0, 0);
    this.items.push({
      type: ItemType.Glue,
      width: 0,
      stretch: 0,
      stretchFil: 1,
      shrink: 0,
      run: 0,
    });
    this.pushPenalty(-INF_PENALTY, 0, false, false, 0, 0);

    return withSums(this.items, this.runs);
  }

  private emitBox(box: Box, runIndex: number): void {
    if (this.pendingPad > 0 || this.pendingPaintedStart) {
      const pendingPad = this.pendingPad;
      if (pendingPad > 0) {
        box.width += pendingPad;
        box.padPx = (box.padPx ?? 0) + pendingPad;
      }
      // Every pending side decoration precedes this same first glyph. A
      // painted descendant's own inset may have been recorded before an
      // unpainted padded ancestor closes in the DOM walk, so the complete
      // pending padding is the authoritative border-to-glyph distance.
      const boxHang = !this.pendingPaintedStart ? 0 : this.explicitStart
        ? this.pendingBoxStartProtrusion
        : Math.max(this.pendingBoxStartProtrusion, pendingPad);
      box.lp = boxHang;
      box.lpFirst = boxHang;
      this.pendingPad = 0;
      this.explicitStart = false;
      this.pendingBoxStartProtrusion = 0;
      this.pendingPaintedStart = false;
    }
    this.items.push(box);
    this.hasBox = true;
    // Emptiness only: UTF-16 length and code-point count are zero together.
    // An atomic box holds no text but does occupy flow, so a space after one
    // is an ordinary word space rather than a collapsed leading one.
    if ((box.flowChars ?? box.text.length) > 0 || box.atomic === true) this.hasFlowBox = true;
    this.lastBox = box;
    this.lastBoxRun = runIndex;
    this.lastBoxKey = this.pieceKey;
  }

  private hyphenRp(run: RunMetrics): number {
    return this.piecePaintedEnd
      ? 0
      : protrusionHang(
          protrusionTable(this.opts, run, false),
          this.measure,
          "-",
          run,
          run.hyphenWidth,
          "r",
        );
  }

  private makeBox(
    text: string,
    runIndex: number,
    width: number,
    flowText = text,
    flowExclusion?: Exclusion,
  ): Box {
    const { opts, measure } = this;
    const run = this.runs[runIndex]!;
    let lp = 0;
    let rp = 0;
    let lpFirst = 0;
    if (opts.protrusion !== false && flowText.length > 0) {
      if (!this.piecePaintedStart) {
        lp = leadingProtrusion(opts, measure, flowText, run, false);
        lpFirst =
          (run.protrusionFirst ?? opts.protrusionFirst) === undefined
            ? lp
            : leadingProtrusion(opts, measure, flowText, run, true);
      }
      if (!this.piecePaintedEnd) rp = trailingProtrusion(opts, measure, flowText, run);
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
  }

  /**
   * Positional, and deliberately NOT an options bag: every break opportunity
   * in the document passes through here, and one uniform object literal keeps
   * the whole penalty stream on a single hidden class. The CJK joints keep
   * their own literal below rather than gaining a parameter here — their extra
   * `cjk` field would otherwise reshape every penalty in the stream.
   */
  private pushPenalty(
    penalty: number,
    width: number,
    flagged: boolean,
    hyphen: boolean,
    rp: number,
    runIndex: number,
  ): void {
    this.items.push({
      type: ItemType.Penalty,
      penalty,
      width,
      flagged,
      hyphen,
      rp,
      run: runIndex,
    } satisfies Penalty);
  }

  /**
   * The break a zero-width space opens: free, unflagged and without width,
   * like a CJK inter-character break, and like one it stands at no source
   * space, so the renderer must not turn it into one. It keeps its own
   * literal for the same reason the CJK joints do (see pushPenalty).
   */
  private pushZeroWidthBreak(runIndex: number): void {
    this.items.push({
      type: ItemType.Penalty,
      penalty: 0,
      width: 0,
      flagged: false,
      hyphen: false,
      rp: 0, // breakRp walks back to the box, whose own rp applies
      run: runIndex,
      zeroWidthSpace: true,
    } satisfies Penalty);
  }

  /** The box about to be emitted and the last one emitted share a nowrap
   * element, so no break may separate them. */
  private insideNowrap(): boolean {
    return this.pieceKey !== undefined && this.pieceKey === this.lastBoxKey;
  }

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
  private flushPendingSpace(
    nextRun: number,
    dashInitial = false,
    fixedSpaceInitial = false,
    /** First character of the box about to follow, when it is text. Empty for
     * an atomic object, which has no character to judge. */
    nextInitial = "",
    /** The box about to follow is itself an atomic object. */
    nextAtomic = false,
  ): void {
    const { items, runs, opts } = this;
    const pendingSpaceRun = this.pendingSpaceRun;
    const pendingLeadingSpace = this.pendingLeadingSpace;
    const zeroWidthBreak = this.zeroWidthBreakPending;
    this.zeroWidthBreakPending = false;
    if (pendingSpaceRun < 0 && (this.atomicBreakPending || nextAtomic) && !fixedSpaceInitial) {
      // No space separates this atomic from its neighbor, so the engine's own
      // opportunity here has no glue to stand on. Give it a penalty of its
      // own — unless a nowrap element encloses both sides, or the junction is
      // one the punctuation rules already reserve: a comma after an equation
      // belongs with it exactly as it does after a word, and an opening
      // bracket before one may no more end a line than it may before a dash.
      const last = items[items.length - 1];
      if (
        last?.type === ItemType.Box &&
        !this.insideNowrap() &&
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
      !this.insideNowrap()
    ) {
      this.pushZeroWidthBreak(nextRun);
    }
    this.atomicBreakPending = false;
    if (pendingSpaceRun >= 0 && this.hasBox) {
      const space = runs[pendingSpaceRun]!.space;
      if (pendingLeadingSpace || fixedSpaceInitial || this.insideNowrap()) {
        this.pushPenalty(INF_PENALTY, 0, false, false, 0, pendingSpaceRun);
      } else if (dashInitial) {
        this.pushPenalty(NEAR_PROHIBITIVE_PENALTY, 0, false, false, 0, pendingSpaceRun);
      }
      const boundary =
        this.lastBoxRun >= 0 && runs[this.lastBoxRun]!.familyKey !== runs[nextRun]!.familyKey;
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
    this.pendingSpaceRun = -1;
    this.pendingLeadingSpace = false;
  }

  private pushWord(token: string, runIndex: number, exclusion: Exclusion | null): void {
    const { opts, measure, plan } = this;
    const run = this.runs[runIndex]!;
    const nowrap = this.pieceKey !== undefined;

    plan.plan(token, nowrap, run.noHyphens === true, opts.hyphenate);
    const { text: pieceText, after: pieceAfter, fromHyphenator: pieceFromHyphenator } = plan;
    const pieceCount = plan.count;
    // A token with no measurable pieces (e.g. a lone soft hyphen) emits
    // nothing — and must not consume the pending space, or the next word
    // would get a doubled glue.
    if (pieceCount === 0) return;

    // A zero-width space at the very start of the token breaks against the
    // box in front of it when no space separates the two: an element
    // boundary inside a word. The break lands before the zero-width space
    // rather than after it, which nothing can tell apart.
    if (!nowrap && token.charCodeAt(0) === ZERO_WIDTH_SPACE) {
      this.zeroWidthBreakPending = true;
    }
    this.flushPendingSpace(
      runIndex,
      isAnyDash(token.charCodeAt(0)),
      false,
      firstCodePoint(token),
    );
    this.zeroWidthBreakPending =
      !nowrap && token.charCodeAt(token.length - 1) === ZERO_WIDTH_SPACE;

    // The shape almost every prose token has — one unbreakable fragment with
    // nothing withdrawn from flow — is the whole token measured once. The
    // prefix bookkeeping below degenerates to exactly this for it.
    if (pieceCount === 1 && pieceAfter[0] === JunctionBreak.None && exclusion === null) {
      const only = pieceText[0]!;
      this.emitBox(this.makeBox(only, runIndex, measure.width(only, run)), runIndex);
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
      const box = this.makeBox(text, runIndex, prefixWidth - accWidth, flowText, boxExclusion);
      accWidth = prefixWidth;
      this.emitBox(box, runIndex);
      const after = pieceAfter[q]!;
      if (after === JunctionBreak.Hyphen) {
        this.pushPenalty(
          opts.hyphenPenalty,
          run.hyphenWidth,
          true,
          pieceFromHyphenator[q]!,
          this.hyphenRp(run),
          runIndex,
        );
      } else if (after === JunctionBreak.Dash || after === JunctionBreak.NearProhibitiveDash) {
        // The dash is box text, so the break inherits the box's own
        // right protrusion rather than a materialized hyphen's.
        this.pushPenalty(
          after === JunctionBreak.NearProhibitiveDash
            ? NEAR_PROHIBITIVE_PENALTY
            : opts.exHyphenPenalty,
          0,
          true,
          false,
          box.rp,
          runIndex,
        );
      } else if (after === JunctionBreak.ZeroWidthSpace) {
        this.pushZeroWidthBreak(runIndex);
      }
    }
  }

  /**
   * Emit one atomic object as a rigid box: an equation, an inline-block, any
   * inline-level thing the model places whole. Its width was measured in the
   * author's own layout, and every flex a Box can carry is deliberately zero
   * — protrusion describes glyph shapes, expansion and letterfit reshape
   * glyph runs, and this box has no glyphs to speak for. A line that ends or
   * begins with one therefore sets flush against it, which is what the
   * object's own edge is.
   */
  private pushAtomic(widthPx: number, runIndex: number): void {
    // A ZERO-WIDTH object offers no junction of its own, in either
    // direction: it is an out-of-flow subtree carried for its DOM, and there
    // is nothing at it for a line to break around. Offering one would let a
    // line break inside the word an absolutely positioned span sits in.
    // Where such a subtree is the hidden half of a formula — KaTeX emits its
    // MathML that way — the junction beside the VISIBLE half serves both;
    // breaking there leaves the hidden half on the line above, which is a
    // difference nothing can see.
    const occupies = widthPx > 0;
    this.flushPendingSpace(runIndex, false, false, "", occupies);
    this.emitBox(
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
    this.atomicBreakPending = occupies && this.pieceKey === undefined;
  }

  /** Emit one fixed-width CSS other-space separator as source-preserving box
   * text. Under white-space: normal, a trailing run hangs: its characters and
   * advances remain measurable, but the complete run is excluded from line
   * fitting and justification. Unicode forbids a break before a fixed-width
   * separator, so adjacent separators expose one opportunity after the run.
   */
  private pushOtherSpace(
    separator: string,
    runIndex: number,
    exclusion: Exclusion | null,
  ): void {
    const items = this.items;
    const run = this.runs[runIndex]!;
    this.flushPendingSpace(runIndex, false, true);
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
    const width = this.measure.width(flowText, run);
    const box = this.makeBox(separator, runIndex, width, flowText, flowExclusion);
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
    this.emitBox(box, runIndex);
    if (this.pieceKey === undefined && separator !== " ") {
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
  }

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
  private pushCJKToken(
    token: string,
    runIndex: number,
    exclusion: Exclusion | null,
  ): void {
    const items = this.items;
    const run = this.runs[runIndex]!;
    // Soft hyphens are meaningless between ideographs; strip them (the
    // Latin path likewise drops them from the emitted text).
    const clean = token.split(SOFT_HYPHEN).join("");
    if (clean.length === 0) return;

    const groups = cjkGroups(clean, exclusion);

    this.flushPendingSpace(
      runIndex,
      isAnyDash(clean.charCodeAt(0)),
      false,
      firstCodePoint(clean),
    );

    // Each group is measured in ISOLATION, deliberately unlike pushWord's
    // prefix-incremental scheme: engines disagree on kana kerning between
    // canvas and DOM (Chromium's DOM kerns kana pairs its canvas never
    // measures; WebKit is the inverse), so cross-cluster kerning cannot be
    // modeled consistently. Instead the model assumes NO kerning between
    // clusters — the traditional solid setting (bete-gumi) — and the
    // renderer disables it in the DOM to match (font-kerning: none on
    // CJK-bearing segments; see write.ts).
    let prev: { group: CJKGroup; width: number } | null = null;
    for (const group of groups) {
      const width = this.measure.width(group.flowText, run);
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
            this.pieceKey === undefined &&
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
      this.emitBox(
        this.makeBox(group.text, runIndex, width, group.flowText, group.flowExclusion),
        runIndex,
      );
      prev = { group, width };
    }
  }
}

/**
 * Each CJK cluster of `clean` is its own group; consecutive non-CJK clusters
 * merge into one opaque group. Every group carries the text that stays in
 * flow once `exclusion` (relative to `clean`) is removed.
 */
function cjkGroups(clean: string, exclusion: Exclusion | null): CJKGroup[] {
  const groups: CJKGroup[] = [];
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
  return groups;
}
