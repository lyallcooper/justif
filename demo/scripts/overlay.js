// ------------------------------------------------------------------
// Deviation overlay: every space that strays too far from the natural
// space width gets tinted in grayscale. Opacity tracks the magnitude of
// the deviation in either direction. Paragraph-final lines are included:
// a natural ending sits below the tolerance and shows nothing, while a
// stretched one (the lastLineMinWidth floor, lastLineFit coloring) marks
// like any other line.
// ------------------------------------------------------------------

import { $ } from "./dom.js";

// A multiplicative scale treats reciprocal changes equally: 3× natural
// width and ⅓× natural width both reach maximum contrast. Changes within
// a factor of 1.3 remain invisible so ordinary variation does not light up.
const GAP_FACTOR_TOLERANCE = 1.3;
const GAP_FACTOR_FULL_INTENSITY = 3;

// `origin` is read in the same batch as the gap rects (before any DOM
// write), so both live in one coordinate space even if writes shift layout.
export function drawDeviations(article, analysis, origin) {
  for (const el of article.querySelectorAll(".gapmark")) el.remove();
  if (!$("deviation").checked) return;

  const frag = document.createDocumentFragment();
  // Absolute children resolve against the padding box; origin is the
  // border box — offset by the ruler border width when rulers are on.
  const originLeft = origin.left + article.clientLeft;
  const originTop = origin.top + article.clientTop;
  for (const para of analysis.paragraphs) {
    for (const line of para.lines) {
      for (const gap of line.gaps) {
        const ratio = gap.width / gap.natural;
        const rel = ratio - 1;
        const magnitude = ratio > 0 ? Math.max(ratio, 1 / ratio) : Infinity;
        const alpha = Math.min(
          1,
          (magnitude - GAP_FACTOR_TOLERANCE) / (GAP_FACTOR_FULL_INTENSITY - GAP_FACTOR_TOLERANCE),
        );
        if (alpha < 0.05) continue;
        const el = document.createElement("div");
        el.className = "gapmark";
        el.style.left = gap.left - originLeft + "px";
        el.style.top = gap.top - originTop + "px";
        el.style.width = gap.width + "px";
        el.style.height = gap.bottom - gap.top + "px";
        el.style.opacity = alpha.toFixed(3);
        el.title =
          `${rel > 0 ? "+" : ""}${Math.round(rel * 100)}% vs natural space` +
          (gap.through >= 3 ? ` · river of ${gap.through}` : "");
        frag.append(el);
      }
    }
  }
  article.append(frag);
}
