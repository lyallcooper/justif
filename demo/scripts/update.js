// ------------------------------------------------------------------
// Update loop: settle-only — metrics/alignment wait 160ms past the last
// relayout, so drags and justif's async re-layout never share a frame
// with the full-column analysis.
// ------------------------------------------------------------------

import { $, native, enhanced } from "./dom.js";
import { alignStack, withScrollAnchor } from "./alignment.js";
import { analyze } from "./analysis.js";
import { renderMetrics } from "./metrics.js";
import { drawDeviations } from "./overlay.js";

let settleTimer = 0;

function analysisVisible() {
  return !$("dock-body").hidden || $("deviation").checked;
}

let measuringPass = 0;
function updateNow() {
  withScrollAnchor(alignStack);
  if (!analysisVisible()) return;
  // Analysis is deferred a couple of frames and guarded by a pass
  // counter, so a heavy full-column word walk can never land mid-
  // interaction (any new scheduleUpdate supersedes an in-flight pass).
  const pass = ++measuringPass;
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (pass !== measuringPass) return; // superseded by a newer settle
      // One analysis per column plus overlay origins (all reads) inside
      // the window; all DOM writes after it closes.
      const nat = analyze(native);
      const jus = analyze(enhanced);
      const origins = [native, enhanced].map((a) => a.getBoundingClientRect());
      renderMetrics(nat, jus);
      drawDeviations(native, nat, origins[0]);
      drawDeviations(enhanced, jus, origins[1]);
    }),
  );
}

// Metrics and alignment run only once the page has settled: analysis is
// a full-column word walk (hundreds of ms on long samples in WebKit)
// and must never share a frame with a live drag.
export function scheduleUpdate() {
  // Supersede any in-flight deferred analysis pass.
  measuringPass++;
  clearTimeout(settleTimer);
  settleTimer = setTimeout(updateNow, 160);
}
