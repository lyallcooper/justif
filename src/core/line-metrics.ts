/**
 * What a candidate line measures, read off a paragraph's item stream: its
 * natural width net of protrusion at both ends, its target width, its
 * stretch and shrink pools net of the end box's hang flex, and the
 * paragraph ending's floor solve. The breaker prices lines with these and
 * the layout renders them with the same functions, so the two cannot
 * disagree.
 *
 * `lineMetrics` is the definition. The breaker's inner loop cannot afford
 * to call it, nor even a helper per quantity (TurboFan stops inlining into
 * a function that large, and the calls cost 2-4% of breaker throughput),
 * so it hoists the loads that depend on only one end of the line and
 * evaluates the same expressions on them, written in the same association
 * order. That order is part of the definition: lines sitting on the
 * tolerance boundary flip when the float roundings of a different order
 * land on the other side of it. test/breaker.test.ts recomputes the
 * breaker's demerits from lineMetrics bit for bit to keep the two in step.
 */
import { maxEndingStretch } from "./badness.js";
import {
  type Box,
  type Item,
  ItemType,
  type LineWidths,
  lineWidthAt,
  type ParagraphItems,
} from "./types.js";

/**
 * Right-protrusion credit when a line breaks at item `b`: the materialized
 * hyphen's for width-carrying penalties, otherwise the line's LAST BOX —
 * found by walking back over unbroken penalties and glue, so the paragraph-
 * final box protrudes past the parfillskip tail too (a full last line's
 * period must hang like any other line's).
 *
 * This is the walking form, for callers holding a bare item array. The
 * breaker and layoutLines hold a ParagraphItems and take `breakEndBox` +
 * `rpAt` instead, which is the same rule without the walk.
 */
export function breakRp(items: readonly Item[], b: number): number {
  let endBox: Box | undefined;
  for (let i = b - 1; i >= 0; i--) {
    const prev = items[i]!;
    if (prev.type === ItemType.Box) {
      endBox = prev;
      break;
    }
  }
  return rpAt(items[b]!, endBox);
}

/**
 * The box a break at `b` inherits from — its right protrusion, and the hang
 * flex of any trailing whitespace sequence it absorbed. Undefined only ahead
 * of the paragraph's first box. O(1) through `lastBoxBefore`, which is why
 * the breaker's inner loop resolves the box once and reads all three values
 * off it rather than walking back three times.
 */
export function breakEndBox(para: ParagraphItems, b: number): Box | undefined {
  const i = para.lastBoxBefore[b]!;
  if (i < 0) return undefined;
  const box = para.items[i]!;
  return box.type === ItemType.Box ? box : undefined;
}

/**
 * breakRp's rule, split out so the O(1) and walking forms cannot drift: a
 * width-carrying penalty hangs its own materialized hyphen, everything else
 * hangs the line's last box.
 */
export function rpAt(it: Item, endBox: Box | undefined): number {
  if (it.type === ItemType.Penalty && it.width > 0) return it.rp;
  return endBox === undefined ? 0 : endBox.rp;
}

/**
 * Left-protrusion credit of the item opening line `line` at `start`: a
 * box's `lpFirst` on the paragraph's first line, its `lp` on every later
 * one, and nothing when the line opens on anything but a box.
 */
export function startHang(items: readonly Item[], start: number, line: number): number {
  const it = items[start];
  if (it === undefined || it.type !== ItemType.Box) return 0;
  return line === 0 ? it.lpFirst : it.lp;
}

/**
 * The ending floor's word-glue pool: the line's glue and letterfit stretch
 * (`netB` the cumulative pool at the break less the end box's hang
 * stretch, `netStart` the pool at the line start) less its letterfit share
 * `trackY`. Clamped at 0 because a
 * glue-less ending's sums cancel to a float epsilon of either sign, and a
 * negative pool would flip the floor's badness negative.
 */
export function floorGluePool(netB: number, netStart: number, trackY: number): number {
  return Math.max(0, netB - netStart - trackY);
}

/**
 * The ending floor's recruited flexes: the line's letterfit stretch
 * `trackY` and its expansion stretch, the pools every body line already
 * uses invisibly.
 */
export function floorFlexPool(trackY: number, expB: number, expStart: number): number {
  return trackY + (expB - expStart);
}

/** Everything `lineMetrics` measures about one candidate line. */
export interface LineMetrics {
  /** Target width: the measure of line index `line`. */
  W: number;
  /** Natural width: the content plus a width-carrying break penalty's
   * materialized hyphen, less the protrusion credits that hang past either
   * margin. */
  L: number;
  /** Protrusion credit at the start (`startHang`) and at the end (`rpAt`). */
  leftHang: number;
  rightHang: number;
  /** The box the break inherits from (`breakEndBox`). */
  endBox: Box | undefined;
  /** Glue and letterfit stretch / shrink, net of the end box's hang flex
   * (which belongs to whitespace the box absorbed, and must not flex once
   * it hangs). Unclamped: the hang flex is a subset of the line's own in
   * every stream buildItems produces, so these stay non-negative there. */
  glueY: number;
  glueZ: number;
  /** Expansion stretch / shrink. */
  expY: number;
  expZ: number;
  /** Letterfit stretch, already included in `glueY`. */
  trackY: number;
  /** Infinite (parfillskip) stretch; positive only on the ending. */
  Yfil: number;
  /** Total stretch and shrink the breaker prices the line against. */
  Y: number;
  Z: number;
  /** The ending floor's pools, as `endingFloorRatio` takes them. */
  floorGlue: number;
  floorFlex: number;
}

/** A LineMetrics to fill, created with every field so all share one shape. */
export function blankLineMetrics(): LineMetrics {
  return {
    W: 0,
    L: 0,
    leftHang: 0,
    rightHang: 0,
    endBox: undefined,
    glueY: 0,
    glueZ: 0,
    expY: 0,
    expZ: 0,
    trackY: 0,
    Yfil: 0,
    Y: 0,
    Z: 0,
    floorGlue: 0,
    floorFlex: 0,
  };
}

/**
 * The definition of what the line items[start..b), broken at `b` and set
 * as line index `line`, measures. The breaker's inner loop evaluates these
 * expressions on hoisted loads (see the module comment); layoutLines, the
 * ending comparison and the tests call this. Fills and returns `into` when
 * given, so a caller measuring every line of a paragraph allocates once.
 */
export function lineMetrics(
  para: ParagraphItems,
  widths: LineWidths,
  start: number,
  b: number,
  line: number,
  into?: LineMetrics,
): LineMetrics {
  const { items, cumW, cumY, cumYfil, cumZ, cumExpY, cumExpZ, cumTrackY } = para;
  const it = items[b]!;
  const endBox = breakEndBox(para, b);
  const leftHang = startHang(items, start, line);
  const rightHang = rpAt(it, endBox);
  const penWidth = it.type === ItemType.Penalty ? it.width : 0;
  // The breaker hoists these per breakpoint.
  const wB = cumW[b]!;
  const yB = cumY[b]! - (endBox?.hangStretch ?? 0);
  const zB = cumZ[b]! - (endBox?.hangShrink ?? 0);
  const eyB = cumExpY[b]!;
  const ezB = cumExpZ[b]!;
  const trackY = cumTrackY[b]! - cumTrackY[start]!;
  const m = into ?? blankLineMetrics();
  m.W = lineWidthAt(widths, line);
  m.L = wB - cumW[start]! + penWidth - leftHang - rightHang;
  m.leftHang = leftHang;
  m.rightHang = rightHang;
  m.endBox = endBox;
  m.glueY = yB - cumY[start]!;
  m.glueZ = zB - cumZ[start]!;
  m.expY = eyB - cumExpY[start]!;
  m.expZ = ezB - cumExpZ[start]!;
  m.trackY = trackY;
  m.Yfil = cumYfil[b]! - cumYfil[start]!;
  m.Y = yB - cumY[start]! + (eyB - cumExpY[start]!);
  m.Z = zB - cumZ[start]! + (ezB - cumExpZ[start]!);
  m.floorGlue = floorGluePool(yB, cumY[start]!, trackY);
  m.floorFlex = floorFlexPool(trackY, eyB, cumExpY[start]!);
  return m;
}

/**
 * The lastLineMinWidth floor's stretch solve: distributes the `need` px
 * to the threshold over the ending's own pools — word glue plus the
 * RECRUITED flexes, letterfit tracking and wdth expansion (`flexY`,
 * their summed budgets). Body lines use those flexes invisibly on every
 * line; an ending whose author asked for width may use them too. One
 * pooled ratio, with the flexes saturating at their full budgets (ratio
 * 1, like body-line tracking saturation) while glue may continue to
 * `maxRatio` (maxEndingStretch). Returns the GLUE ratio that reaches the
 * threshold — the flexes ride at min(ratio, min(maxRatio, 1)) — or null
 * when the ending is unreachable and renders natural: all or nothing, a
 * line both stretched and still short reads worse than a ragged one.
 * Shared by the breaker's ending cost and the layout floor so pricing
 * and rendering can never disagree about reachability.
 */
export function endingFloorRatio(
  need: number,
  glueY: number,
  flexY: number,
  maxRatio: number,
): number | null {
  if (need <= 0) return 0;
  const flexCap = Math.min(maxRatio, 1);
  if (!(need <= glueY * maxRatio + flexY * flexCap)) return null;
  const pooled = need / (glueY + flexY);
  if (pooled <= flexCap) return pooled;
  return glueY > 0 ? (need - flexY * flexCap) / glueY : flexCap;
}

/**
 * The width a paragraph's final line items[start..b), set as line index
 * `line`, will RENDER at under the layout floor: its natural width, plus
 * the stretch to the lastLineMinWidth threshold when that is reachable
 * within maxEndingStretch(minWidth) — the same arithmetic as layoutLines'
 * fil branch, so the breaker's fallback comparison judges solutions by
 * what actually appears on the page.
 */
export function renderedEndingWidth(
  para: ParagraphItems,
  widths: LineWidths,
  start: number,
  b: number,
  line: number,
  minWidth: number,
): number {
  const { cumW, cumY } = para;
  const m = lineMetrics(para, widths, start, b, line);
  const L = cumW[b]! - cumW[start]! - m.leftHang - m.rightHang;
  const need = minWidth * m.W - L;
  if (need <= 0) return L;
  const glueOnly = Math.max(
    0,
    cumY[b]! - cumY[start]! - m.trackY - (m.endBox?.hangStretch ?? 0),
  );
  return endingFloorRatio(need, glueOnly, m.floorFlex, maxEndingStretch(minWidth)) !== null
    ? L + need
    : L;
}
