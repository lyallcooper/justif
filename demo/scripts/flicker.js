// The flicker view's one-time hint and its press-and-hold reveal of the
// browser rendering.

import { $ } from "./dom.js";

let flickerHintShown = false;
let flickerHintTimer = 0;
const FLICKER_HINT_EDGE = 8; // px kept between the toast and the viewport top
export function hideFlickerHint() {
  clearTimeout(flickerHintTimer);
  $("flicker-hint").removeAttribute("data-visible");
  $("flicker-status").textContent = "";
}
// The toast sits above the dock; on a short viewport with the drawer open
// that would be off screen, so lower it just enough to stay visible.
export function placeFlickerHint() {
  const hint = $("flicker-hint");
  hint.style.removeProperty("--hint-shift");
  const top = $("dock").getBoundingClientRect().top + hint.offsetTop;
  if (top < FLICKER_HINT_EDGE) {
    hint.style.setProperty("--hint-shift", FLICKER_HINT_EDGE - top + "px");
  }
}
export function showFlickerHintOnce() {
  if (flickerHintShown) return;
  flickerHintShown = true;
  const hint = $("flicker-hint");
  placeFlickerHint();
  hint.setAttribute("data-visible", "");
  // Announce only the wording that is shown for this input type.
  const hidden = matchMedia("(pointer: coarse)").matches ? "pointer-action" : "touch-action";
  $("flicker-status").textContent = [...hint.childNodes]
    .filter((node) => !node.classList?.contains(hidden))
    .map((node) => node.textContent)
    .join("");
  flickerHintTimer = window.setTimeout(hideFlickerHint, 5000);
}

/** Wires up the hold gestures. `isFlickerView` reports whether the flicker
 * view is the chosen one, which the keyboard hold depends on. */
export function installHoldToReveal(isFlickerView) {
  // Press-and-hold (mouse or touch) anywhere on the comparison shows the
  // browser rendering; interactive elements keep their normal behavior.
  let holdStartedAt = 0;
  let holdEndedAt = 0;
  let heldFor = 0;
  // A touch that starts a scroll begins exactly like a press, and the browser
  // only cancels the pointer once the pan is under way, so swapping layers on
  // touchdown flashed the other rendering on every scroll. Touch and pen
  // presses therefore wait out a tap-length delay (Android's tap timeout and
  // touch slop) and are abandoned if the contact moves first. Mouse presses
  // cannot scroll and still swap at once.
  const TOUCH_HOLD_DELAY = 100;
  const TOUCH_HOLD_SLOP = 8;
  let pendingHold = null;
  const cancelPendingHold = () => {
    if (pendingHold === null) return;
    clearTimeout(pendingHold.timer);
    pendingHold = null;
  };
  const holdStart = (pressedAt) => {
    holdStartedAt = pressedAt;
    document.body.classList.add("show-browser");
  };
  const holdEnd = () => {
    cancelPendingHold();
    if (document.body.classList.contains("show-browser")) {
      holdEndedAt = performance.now();
      heldFor = holdEndedAt - holdStartedAt;
    }
    document.body.classList.remove("show-browser");
  };
  window.addEventListener("pointerdown", (e) => {
    if (!document.body.classList.contains("flicker-mode")) return;
    // Primary button (or touch/pen) only: a right-click must open the
    // context menu over the current layer, not flash the browser layer
    // underneath it.
    if (e.button !== 0) return;
    const t = e.target;
    // Links inside the specimen stay in the hold region (a quick tap still
    // navigates; see the click guard below) — everything else interactive,
    // masthead links included, keeps its normal behavior.
    if (
      t.closest(
        "#dock, .masthead a, select, input, textarea, button, [popover]",
      ) !== null
    ) {
      return;
    }
    e.preventDefault(); // no text-selection drag while comparing
    const pressedAt = performance.now();
    if (e.pointerType !== "touch" && e.pointerType !== "pen") {
      holdStart(pressedAt);
      return;
    }
    cancelPendingHold();
    pendingHold = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      timer: setTimeout(() => {
        pendingHold = null;
        if (document.body.classList.contains("flicker-mode")) holdStart(pressedAt);
      }, TOUCH_HOLD_DELAY),
    };
  });
  window.addEventListener("pointermove", (e) => {
    if (pendingHold === null || e.pointerId !== pendingHold.id) return;
    if (Math.hypot(e.clientX - pendingHold.x, e.clientY - pendingHold.y) > TOUCH_HOLD_SLOP) {
      cancelPendingHold();
    }
  });
  window.addEventListener("pointerup", holdEnd);
  window.addEventListener("pointercancel", holdEnd);
  window.addEventListener("blur", holdEnd);
  // The keyboard equivalent: once the flicker view is showing, holding Space
  // or Enter on its button reveals the browser rendering until the key is
  // released. Both keys would otherwise click the button, which is already
  // pressed, so their default is suppressed.
  const isHoldKey = (e) => e.key === " " || e.key === "Enter";
  $("view-flicker").addEventListener("keydown", (e) => {
    if (!isHoldKey(e) || !isFlickerView()) return;
    e.preventDefault();
    // Not on auto-repeat: an Enter press that switched to the flicker view
    // must not turn into a hold when the key repeats.
    if (!e.repeat) holdStart(performance.now());
  });
  $("view-flicker").addEventListener("keyup", (e) => {
    if (!isHoldKey(e) || !isFlickerView()) return;
    e.preventDefault();
    holdEnd();
  });
  $("view-flicker").addEventListener("blur", holdEnd);
  // A LONG hold that happened to start on a link must not navigate on
  // release; a quick tap (< 250ms) behaves as a normal link click.
  window.addEventListener(
    "click",
    (e) => {
      if (!document.body.classList.contains("flicker-mode")) return;
      if (e.target.closest("a") === null) return;
      if (heldFor > 250 && performance.now() - holdEndedAt < 350) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    },
    true,
  );
  // No context menu from a touch long-press WHILE a hold is active — a
  // menu popping mid-comparison is disruptive. Idle flicker keeps normal
  // right-click behavior (holds only start on the primary button, so a
  // right-click never engages the swap).
  window.addEventListener("contextmenu", (e) => {
    if (!document.body.classList.contains("flicker-mode")) return;
    if (document.body.classList.contains("show-browser")) e.preventDefault();
  });
  // Nor accidental link drags mid-hold.
  document.querySelector(".panes").addEventListener("dragstart", (e) => {
    if (document.body.classList.contains("flicker-mode")) e.preventDefault();
  });
}
