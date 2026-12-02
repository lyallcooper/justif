import { $ } from "./dom.js";
import { placeFlickerHint } from "./flicker.js";
import { scheduleUpdate } from "./update.js";

// Bottom dock: collapsed by default, no persistence. Reserve its measured
// height in the document while open so the fixed drawer cannot cover the
// end of the sample text.
export function installDock() {
  const dock = $("dock");
  function syncDockSpace() {
    // Keyboard focus scrolled into view must land above the fixed dock.
    const height = dock.getBoundingClientRect().height;
    document.documentElement.style.scrollPaddingBottom = `${height}px`;
    if ($("flicker-hint").hasAttribute("data-visible")) placeFlickerHint();
    if ($("dock-body").hidden) {
      document.body.style.removeProperty("--dock-height");
      return;
    }
    document.body.style.setProperty("--dock-height", `${height}px`);
  }
  new ResizeObserver(syncDockSpace).observe(dock);

  $("dock-toggle").addEventListener("click", () => {
    const body = $("dock-body");
    body.hidden = !body.hidden;
    const expanded = !body.hidden;
    // Set the measured height before applying the open class. This avoids a
    // transient zero-height reservation that can clamp scroll at the bottom
    // of the document for one layout.
    if (expanded) {
      syncDockSpace();
      document.body.classList.add("dock-open");
    } else {
      document.body.classList.remove("dock-open");
      syncDockSpace();
    }
    $("dock-toggle").setAttribute("aria-expanded", String(expanded));
    $("dock-arrow").textContent = expanded ? "▾" : "▴";
    // Analysis is skipped while the dock is closed — refresh on reveal.
    if (expanded) scheduleUpdate();
  });
}
