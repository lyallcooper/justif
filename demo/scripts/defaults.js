import { enhanced, panes } from "./dom.js";

// Fresh loads use Alice. If side-by-side would make each column narrower
// than 12em, start in the full-width 19em flicker comparison; roomier
// layouts start side-by-side at up to 13em. Saved preferences still win.
//
// The layout CSS is in rem, which follows the browser's font-size setting,
// while the measure is in article ems; both are read rather than assumed.
// Widths come from the root's clientWidth, which unlike innerWidth leaves
// out a classic scrollbar.
export const remPx = () => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
export const articleEmPx = () => parseFloat(getComputedStyle(enhanced).fontSize) || 16;
function sideMeasureCapacityForWindow() {
  const gap = parseFloat(getComputedStyle(panes).columnGap) || 0;
  const padding = 2 * 1.5 * remPx(); // side-by-side .panes padding
  return (document.documentElement.clientWidth - padding - gap) / 2 / articleEmPx();
}
function usesMobileDefaults() {
  return sideMeasureCapacityForWindow() < 12;
}
export function defaultMeasureForWindow() {
  if (usesMobileDefaults()) return 10;
  return Math.min(13, Math.floor(sideMeasureCapacityForWindow() / 0.5) * 0.5);
}
export function defaultViewForWindow() {
  return usesMobileDefaults() ? "flicker" : "side";
}
export const DEFAULT_SAMPLE = "aliceExcerpt";
export const DEFAULT_FLICKER_MEASURE = 19;
export function storedMeasure(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(10, Math.min(36, number)) : null;
}
