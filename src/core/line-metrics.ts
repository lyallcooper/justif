/**
 * What a candidate line measures, read off a paragraph's item stream: the
 * credits a break inherits from the line's last box, and the paragraph
 * ending's floor solve. The breaker prices lines with these and the layout
 * renders them with the same functions, so the two cannot disagree.
 */
import { type Box, type Item, ItemType, type ParagraphItems } from "./types.js";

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
