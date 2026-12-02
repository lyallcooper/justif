// Column alignment for the flicker view, and the scroll anchoring that keeps
// re-layouts from moving the text the reader is looking at.

import { native, enhanced, panes, nativePane, enhancedPane } from "./dom.js";

/** True while flicker alignment margins are written on the justif
 * layer; lets alignStack skip 300 no-op clears outside flicker. */
let stackAligned = false;
/** Alignable blocks of a column: the deviation overlay appends .gapmark
 * divs as direct article children, which must not shift the pairing. */
const blocksOf = (host) =>
  [...host.children].filter((el) => !el.classList.contains("gapmark"));
/** Each block's own stylesheet margin-bottom (a <pre> differs from a
 * <p>), captured by alignStack while inline margins are cleared. */
const naturalGap = new WeakMap();
/** The browser pane is absolute in flicker mode, so it cannot contribute
 * to document flow. Reserve the taller pane's height explicitly; otherwise
 * a longer browser rendering can continue underneath the fleuron. */
function fitFlickerHeight() {
  panes.style.minHeight = "";
  if (!document.body.classList.contains("flicker-mode")) return;
  const top = panes.getBoundingClientRect().top;
  const bottom = Math.max(
    nativePane.getBoundingClientRect().bottom,
    enhancedPane.getBoundingClientRect().bottom,
  );
  const padding = parseFloat(getComputedStyle(panes).paddingBottom) || 0;
  panes.style.minHeight = Math.ceil(bottom - top + padding) + "px";
}
/**
 * Flicker mode: the BROWSER column is the layout authority. It carries no
 * margins and is never touched; each justif paragraph is pinned (via
 * margin-bottom on the justif layer only) to start exactly where the
 * browser's own rendering starts the corresponding paragraph. Measured on
 * the stress sample: justif never sets a paragraph taller than the
 * browser's (0/301, hyphenation-off and short-ending options included),
 * so the pin is exact; if a taller paragraph ever appears, it pushes the
 * next one down instead of overlapping, and later pairs re-sync as soon
 * as the browser column's slack absorbs the excess.
 */
export function alignStack() {
  const on = document.body.classList.contains("flicker-mode");
  if (!on && !stackAligned && panes.style.minHeight === "") return;
  const eBlocks = blocksOf(enhanced);
  if (!on) {
    for (const b of eBlocks) b.style.marginBottom = "";
    fitFlickerHeight();
    stackAligned = false;
    return;
  }
  // A previous reservation must not prop up the measurement used to
  // calculate its replacement after content or width changes.
  panes.style.minHeight = "";
  const nBlocks = blocksOf(native);
  if (nBlocks.length !== eBlocks.length || eBlocks.length === 0) {
    fitFlickerHeight();
    return;
  }
  stackAligned = true;
  // Clear, then one batched read of pristine geometry (fractional rects:
  // offsetTop/Height round to integers and the drift accumulates). The
  // cleared state also exposes each block's OWN stylesheet gap.
  for (const b of eBlocks) b.style.marginBottom = "";
  for (const b of eBlocks) {
    naturalGap.set(b, parseFloat(getComputedStyle(b).marginBottom) || 0);
  }
  const nTops = nBlocks.map((b) => b.getBoundingClientRect().top);
  const eR = eBlocks.map((b) => b.getBoundingClientRect());
  pinBlocks(eBlocks, eR, nTops, 0, eBlocks.length - 1);
  fitFlickerHeight();
}
/** Writes margin-bottom on justif blocks first..last so each following
 * block starts where the browser starts its counterpart, or after the
 * block's own gap if that is lower. Takes geometry already read, so the
 * writes never force a layout between them. */
function pinBlocks(eBlocks, eRects, nTops, first, last) {
  let eTop = eRects[first].top;
  for (let i = first; i <= last && i + 1 < eBlocks.length; i++) {
    const eBottom = eTop + eRects[i].height;
    const next = Math.max(nTops[i + 1], eBottom + (naturalGap.get(eBlocks[i]) ?? 16));
    eBlocks[i].style.marginBottom = next - eBottom + "px";
    eTop = next;
  }
}

/** Run a layout-mutating fn while keeping the topmost visible paragraph
 * where the user sees it. */
export function withScrollAnchor(fn) {
  // The anchor's TOP must be inside the viewport (a paragraph straddling
  // the top edge shifts everything below it when its own height changes,
  // uncompensated — the "text pops" bug).
  const anchor = [...document.querySelectorAll("#enhanced p")].find((el) => {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.top < innerHeight;
  });
  const before = anchor ? anchor.getBoundingClientRect().top : 0;
  fn();
  if (anchor) {
    const delta = anchor.getBoundingClientRect().top - before;
    if (Math.abs(delta) > 0.5) window.scrollBy(0, delta);
  }
}

let visibleAlignQueued = false;
function alignVisiblePairs() {
  visibleAlignQueued = false;
  if (!document.body.classList.contains("flicker-mode")) return;
  const nBlocks = blocksOf(native);
  const eBlocks = blocksOf(enhanced);
  if (nBlocks.length !== eBlocks.length) {
    fitFlickerHeight();
    return;
  }
  let i0 = -1;
  let i1 = -1;
  const eR = [];
  const nTop = [];
  for (let i = 0; i < eBlocks.length; i++) {
    const r = eBlocks[i].getBoundingClientRect();
    if (r.bottom < -200) continue;
    if (r.top > innerHeight + 200) break;
    if (i0 === -1) i0 = i;
    i1 = i;
    eR[i] = r;
    if (i + 1 < nBlocks.length) nTop[i + 1] = nBlocks[i + 1].getBoundingClientRect().top;
  }
  if (i0 === -1) {
    fitFlickerHeight();
    return;
  }
  pinBlocks(eBlocks, eR, nTop, i0, i1);
  fitFlickerHeight();
  stackAligned = true;
}

/** Re-pins the paragraphs near the viewport once per frame while justif
 * re-lays out in the flicker view. */
export function queueVisibleAlignment() {
  if (
    document.body.classList.contains("flicker-mode") &&
    !visibleAlignQueued
  ) {
    visibleAlignQueued = true;
    // Anchored: the alignment pins enhanced paragraphs to NATIVE
    // tops, and the (hidden) native layer reflows wholesale on every
    // width step — without compensation the visible justif text
    // faithfully follows that invisible bounce (~150px/frame).
    requestAnimationFrame(() => withScrollAnchor(alignVisiblePairs));
  }
}
