/**
 * Geometry shared by the paragraph reader and the measured wrap correction.
 *
 * A fragmented block has one client rect per column/page, while its bounding
 * rect is their union (including the gaps between them). CSS multicolumn
 * fragments have one common inline size; unequal widths belong to a more
 * general paged-fragmentation problem that the line model does not support.
 */

export const FRAGMENT_WIDTH_TOLERANCE_PX = 0.5;

export interface FragmentBoxes {
  ok: true;
  /** Non-zero-width border-box fragments in content order. */
  rects: readonly DOMRect[];
  /**
   * The common fragment content-box width: what lines are set in, so a scroll
   * container's scrollbar gutter is already taken out of it.
   */
  contentWidth: number;
  /**
   * Distance from each fragment's border-box edge to its content-box edge on
   * the physical left and right: border plus padding, plus whatever
   * scrollbar gutter sits on that side.
   */
  insetLeft: number;
  insetRight: number;
}

export interface UnsupportedFragmentBoxes {
  ok: false;
  /**
   * "not rendered" and "zero content width" are deliberately separate answers
   * to the same reading of nothing. An element with NO boxes at all is not
   * being laid out — `display: none`, a closed `<details>`, a detached
   * subtree — and will measure again when it is. An element that HAS boxes
   * and still measures zero has been collapsed while rendered, which is a
   * condition someone has to be told about rather than wait out.
   */
  reason: "not rendered" | "zero content width" | "fragment boxes have unequal widths";
}

export type FragmentBoxResult = FragmentBoxes | UnsupportedFragmentBoxes;

export function fragmentBoxesOf(
  el: HTMLElement,
  style?: CSSStyleDeclaration,
): FragmentBoxResult {
  const view = el.ownerDocument.defaultView;
  if (view === null) return { ok: false, reason: "not rendered" };
  const cs = style ?? view.getComputedStyle(el);
  const all = el.getClientRects();
  if (all.length === 0) return { ok: false, reason: "not rendered" };
  const rects = [...all].filter((rect) => rect.width > 0);
  if (rects.length === 0) return { ok: false, reason: "zero content width" };

  const borderBoxWidth = rects[0]!.width;
  if (
    rects.some(
      (rect) => Math.abs(rect.width - borderBoxWidth) > FRAGMENT_WIDTH_TOLERANCE_PX,
    )
  ) {
    return { ok: false, reason: "fragment boxes have unequal widths" };
  }

  const borderLeft = parseFloat(cs.borderLeftWidth) || 0;
  const borderRight = parseFloat(cs.borderRightWidth) || 0;
  const gutter = scrollbarGutterOf(el, cs, borderLeft, borderRight);
  const insetLeft = borderLeft + (parseFloat(cs.paddingLeft) || 0) + gutter.left;
  const insetRight = borderRight + (parseFloat(cs.paddingRight) || 0) + gutter.right;
  const contentWidth = borderBoxWidth - insetLeft - insetRight;
  return contentWidth > 0
    ? { ok: true, rects, contentWidth, insetLeft, insetRight }
    : { ok: false, reason: "zero content width" };
}

const NON_SCROLLING_OVERFLOW = new Set(["visible", "clip"]);

/**
 * Inline space a scroll container gives to its vertical scrollbar (or to a
 * `scrollbar-gutter` reservation), split by the side it sits on: the line-end
 * side (right in left-to-right content, left in right-to-left), or half on
 * each with `scrollbar-gutter: stable both-edges`. Computed styles do not
 * report a scrollbar's width, but `clientWidth` excludes it where
 * `offsetWidth` does not. Both are rounded to whole pixels; scrollbars and
 * borders are whole pixels too, so their difference is exact. (`clientLeft`
 * would name the side, but WebKit leaves a left scrollbar out of it.)
 */
function scrollbarGutterOf(
  el: HTMLElement,
  cs: CSSStyleDeclaration,
  borderLeft: number,
  borderRight: number,
): { left: number; right: number } {
  if (NON_SCROLLING_OVERFLOW.has(cs.overflowX) && NON_SCROLLING_OVERFLOW.has(cs.overflowY)) {
    return { left: 0, right: 0 };
  }
  const total = Math.round(el.offsetWidth - el.clientWidth - borderLeft - borderRight);
  if (total <= 0) return { left: 0, right: 0 };
  if (cs.getPropertyValue("scrollbar-gutter").includes("both-edges")) {
    return { left: total / 2, right: total / 2 };
  }
  return cs.direction === "rtl" ? { left: total, right: 0 } : { left: 0, right: total };
}
