// The width control: the measure both articles are set to, the most the
// window can fit, and the drop cap's size, which steps with the measure.

import { $ } from "./dom.js";
import { remPx, articleEmPx } from "./defaults.js";

export function syncMeasureLimit(preferredMeasure) {
  const slider = $("measure");
  // Mirror the .article CSS clamp, min(measure, 100vw − 2.75rem), less any
  // classic scrollbar: 100vw counts one, but the page cannot use it.
  const usable = document.documentElement.clientWidth - 2.75 * remPx();
  const availEm = Math.min(36, Math.floor(usable / articleEmPx() / 0.5) * 0.5);
  slider.max = String(availEm);
  if (preferredMeasure !== undefined) slider.value = String(preferredMeasure);
  const limited = availEm < 36;
  $("width-info").hidden = !limited;
  if (limited) {
    $("width-note").textContent =
      "Your window can fit at most " + availEm + "em of column. The slider usually goes to 36em.";
  }
  if (parseFloat(slider.value) > availEm) {
    slider.value = String(availEm);
    applyMeasure();
  }
}

export function applyMeasure() {
  // Width goes directly on the two articles, NOT via a body-level custom
  // property: changing an inherited custom property on <body> invalidates
  // the computed style of every element that can see it — with the long
  // sample that is tens of thousands of segment spans, and WebKit paid
  // ~100ms of style recalc per slider step before layout even began.
  const measure = parseFloat($("measure").value);
  const width = `min(${measure}em, calc(100vw - 2.75rem))`;
  for (const article of document.querySelectorAll(".article")) {
    article.style.width = width;
    article.classList.toggle("narrow-float-cards", measure < 16);
  }
  $("measure-out").textContent = $("measure").value + "em";
  $("measure").setAttribute("aria-valuetext", $("measure").value + " em");
  applyDropCapScale();
}

/* How many article lines the specimen's initial sinks. Stepped, never
   scaled: a drop cap belongs on the grid, and a float ending mid-line makes
   engines disagree about the last one (see .dropcap-group).

   The float is 0.85em wide per group em, so three lines take 4.3em of the
   measure, four 5.7em, five 7.2em. These thresholds deliberately favour the
   larger initial: each step is allowed to reach about a third of the measure
   at its narrow end, where a more cautious set would hold it near a fifth.
   An ornamented initial is the point of the specimen, so it earns the room. */
function dropCapLines(measureEm) {
  if (measureEm < 18) return 3;
  if (measureEm < 24) return 4;
  return 5;
}

export function applyDropCapScale() {
  // syncMeasureLimit() caps the slider at what the window can fit, so the
  // slider value is already the measure the article actually gets.
  const lines = String(dropCapLines(parseFloat($("measure").value)));
  // Inherited from <body>, NOT written onto the groups: the justified
  // column renders a clone of the authored float, so a value set on the
  // group in the live DOM is thrown away by the next re-justify (see
  // .dropcap-group). An inherited custom property invalidates the computed
  // style of every element that can see it — which is why the measure
  // itself goes straight onto the articles — but this one is a step, not a
  // scale: skipping the write when the count is unchanged leaves at most
  // two of them in a full slider drag.
  if (document.body.style.getPropertyValue("--dropcap-lines") === lines) return;
  document.body.style.setProperty("--dropcap-lines", lines);
}
