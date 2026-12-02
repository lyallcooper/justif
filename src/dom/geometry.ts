/**
 * Geometry shared by the paragraph reader and the measured wrap correction.
 *
 * A fragmented block has one client rect per column/page, while its bounding
 * rect is their union (including the gaps between them). CSS multicolumn
 * fragments have one common inline size; unequal widths belong to a more
 * general paged-fragmentation problem that the line model does not support.
 *
 * Two coordinate spaces meet here. Client rects are in the viewport's pixels,
 * after every ancestor `transform` and `zoom`; the line model is in the
 * paragraph's own CSS pixels, the ones its computed styles, canvas text
 * widths and ResizeObserver sizes are all in. Under a uniform scale the two
 * differ by one factor, which is reported alongside the rects; any other
 * transform has no single factor and the paragraph is not measured at all.
 */

export const FRAGMENT_WIDTH_TOLERANCE_PX = 0.5;

export interface FragmentBoxes {
  ok: true;
  /** Non-zero-width border-box fragments in content order, as client rects. */
  rects: readonly DOMRect[];
  /**
   * The common fragment content-box width in the paragraph's CSS pixels: what
   * lines are set in, so a scroll container's scrollbar gutter is already
   * taken out of it.
   */
  contentWidth: number;
  /**
   * Distance from each fragment's border-box edge to its content-box edge on
   * the physical left and right, in client-rect pixels: border plus padding,
   * plus whatever scrollbar gutter sits on that side.
   */
  insetLeft: number;
  insetRight: number;
  /** Client-rect pixels per CSS pixel of the paragraph: 1 unless it or an
   * ancestor is scaled or zoomed. */
  scale: number;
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
  reason:
    | "not rendered"
    | "zero content width"
    | "fragment boxes have unequal widths"
    | typeof NON_UNIFORM_TRANSFORM
    | typeof UNREADABLE_SCALE;
}

export type FragmentBoxResult = FragmentBoxes | UnsupportedFragmentBoxes;

const NON_UNIFORM_TRANSFORM = "rotated, skewed or unevenly scaled by a transform";
const UNREADABLE_SCALE = "transformed or zoomed box whose layout width cannot be read";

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
  const scale = rectScaleOf(el, cs, borderBoxWidth, insetLeft + insetRight, rects.length > 1);
  if (typeof scale === "string") return { ok: false, reason: scale };
  const contentWidth = borderBoxWidth / scale - insetLeft - insetRight;
  return contentWidth > 0
    ? {
        ok: true,
        rects,
        contentWidth,
        insetLeft: insetLeft * scale,
        insetRight: insetRight * scale,
        scale,
      }
    : { ok: false, reason: "zero content width" };
}

/**
 * Client-rect pixels per CSS pixel for a block whose client rect is
 * `rectWidth` wide and whose border, padding and scrollbar gutter add up to
 * `insets` CSS pixels, or why there is no single such factor.
 *
 * The computed width (with the insets, for `content-box`) and `offsetWidth`
 * are both layout widths, untouched by transforms and zoom; a client rect
 * matching either is unscaled, which settles every ordinary paragraph. The
 * computed width is exact and is one fragment's width; `offsetWidth` is
 * rounded, and in Chromium a fragmented box's does not match its fragments,
 * so it is only consulted for an unfragmented box. Otherwise the factor is the
 * client rect over the computed width, once the box's ancestry has been
 * checked for anything other than a uniform scale: a rotated or skewed box's
 * client rect is the bounding box of a parallelogram, with no relation to
 * the length of a line.
 */
function rectScaleOf(
  el: HTMLElement,
  cs: CSSStyleDeclaration,
  rectWidth: number,
  insets: number,
  fragmented: boolean,
): number | typeof NON_UNIFORM_TRANSFORM | typeof UNREADABLE_SCALE {
  const width = parseFloat(cs.width);
  const local = cs.boxSizing === "border-box" ? width : width + insets;
  if (Math.abs(rectWidth - local) < FRAGMENT_WIDTH_TOLERANCE_PX) return 1;
  if (!fragmented && Math.abs(rectWidth - el.offsetWidth) < 1) return 1;
  if (!uniformlyScaled(el)) return NON_UNIFORM_TRANSFORM;
  if (!(local > 0) || (!fragmented && Math.abs(local - el.offsetWidth) >= 1)) {
    return UNREADABLE_SCALE;
  }
  return rectWidth / local;
}

/**
 * Whether nothing from this element up through its flat-tree ancestors turns
 * its boxes other than by a uniform scale and a translation. `zoom` is
 * uniform by definition; `transform`, `scale` and `rotate` are each read
 * because the individual properties do not appear in computed `transform`.
 * Any 3D transform counts as non-uniform: a perspective projection scales
 * each point by its own depth.
 */
function uniformlyScaled(el: Element): boolean {
  const view = el.ownerDocument.defaultView;
  if (view === null) return false;
  for (let node: Element | null = el; node !== null; node = flatTreeParent(node)) {
    const style = view.getComputedStyle(node);
    const transform = style.transform;
    if (transform !== "" && transform !== "none") {
      if (!transform.startsWith("matrix(")) return false;
      const [a = 0, b = 0, c = 0, d = 0] = transform.slice(7, -1).split(",").map(parseFloat);
      if (!(a > 0) || Math.abs(b) > 1e-6 || Math.abs(c) > 1e-6) return false;
      if (Math.abs(a - d) > 1e-6 * a) return false;
    }
    const scale = style.getPropertyValue("scale");
    if (scale !== "" && scale !== "none") {
      const [x = 0, y = x] = scale.split(" ").map(parseFloat);
      if (!(x > 0) || Math.abs(x - y) > 1e-6 * x) return false;
    }
    const rotate = style.getPropertyValue("rotate");
    if (rotate !== "" && rotate !== "none") return false;
  }
  return true;
}

function flatTreeParent(el: Element): Element | null {
  if (el.assignedSlot !== null) return el.assignedSlot;
  if (el.parentElement !== null) return el.parentElement;
  const parent = el.parentNode;
  return parent !== null && parent.nodeType === 11 /* DOCUMENT_FRAGMENT_NODE */
    ? (parent as ShadowRoot).host
    : null;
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
