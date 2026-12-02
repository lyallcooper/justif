import { $ } from "./dom.js";

// Popovers open in the top layer at the top left (margin: 0); anchor them
// to their (i) buttons instead (clamped to the viewport). This runs on
// beforetoggle, while the popover is still undisplayed, because `toggle`
// fires only after the popover has painted in its default place. Its size
// is measured by displaying it for that one synchronous read: the [popover]
// box is position: fixed and fit-content either way, so it matches.
export function anchorPopovers(pairs) {
  for (const [btnId, popId] of pairs) {
    $(popId).addEventListener("beforetoggle", (e) => {
      if (e.newState !== "open") return;
      const pop = $(popId);
      const r = $(btnId).getBoundingClientRect();
      pop.style.position = "fixed";
      // From the origin, so a previous placement cannot narrow the measure.
      pop.style.left = pop.style.top = "0px";
      pop.style.display = "block";
      const { width, height } = pop.getBoundingClientRect();
      pop.style.display = "";
      const viewport = document.documentElement.clientWidth;
      pop.style.left = Math.max(8, Math.min(r.left, viewport - width - 8)) + "px";
      pop.style.top = Math.max(8, r.top - height - 8) + "px";
    });
  }
}
