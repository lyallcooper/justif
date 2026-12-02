// Remember control settings across refreshes. Restore before the first
// setSample()/apply() so the initial render already uses them.
const PARAM_STORE = "justif-demo-params";
export const PARAM_IDS = ["sample", "font", "measure", "hyphenate", "protrusion", "hangpunct",
                          "expansion", "tracking", "lastline", "lastlinefit", "pretty", "blur", "rulers", "deviation"];

/** Puts the saved settings back into their controls and returns everything
 * saved, or null when nothing (readable) was. */
export function restoreSavedParams() {
  let savedParams = null;
  try {
    const saved = JSON.parse(localStorage.getItem(PARAM_STORE) ?? "null");
    if (saved !== null) {
      savedParams = saved;
      // Saves from before the system options carried full cross-browser
      // stacks stored the bare ui-*/system-ui keyword; match it to the
      // option that now starts with it.
      if (/^(ui-serif|system-ui|ui-monospace)$/.test(saved.font ?? "")) {
        const opt = [...document.getElementById("font").options]
          .find((o) => o.value.startsWith(saved.font));
        if (opt !== undefined) saved.font = opt.value;
      }
      // "avoid short last lines" was a checkbox before it became a slider:
      // map old boolean saves onto the equivalent fraction (a non-numeric
      // value would silently snap the range input to its midpoint).
      if (typeof saved.lastline === "boolean") saved.lastline = saved.lastline ? 0.33 : 0;
      // A short-lived development build folded these two controls into one
      // select. Unfold its saved values so local demo settings survive.
      if (typeof saved.protrusion === "string") {
        const unified = saved.protrusion;
        saved.protrusion = unified !== "none";
        saved.hangpunct =
          unified === "hang-punctuation-line-end-only"
            ? "line-end-only"
            : unified === "hang-punctuation-all"
              ? "all-line-edges"
              : "none";
      }
      // Normalize values saved by the released, pre-redesign demo.
      if (saved.hangpunct === "off") saved.hangpunct = "none";
      if (saved.hangpunct === "line-ends") saved.hangpunct = "line-end-only";
      if (saved.hangpunct === "first-line") saved.hangpunct = "first-line-and-line-ends";
      if (saved.hangpunct === "all-lines") saved.hangpunct = "all-line-edges";
      for (const id of PARAM_IDS) {
        const el = document.getElementById(id);
        if (el === null || !(id in saved)) continue;
        if (el.type === "checkbox") el.checked = Boolean(saved[id]);
        else {
          el.value = String(saved[id]);
          // An option that no longer exists leaves a select unselected.
          if (el.tagName === "SELECT" && el.selectedIndex === -1) el.selectedIndex = 0;
        }
      }
    }
  } catch { /* corrupt or unavailable storage: fall through to defaults */ }
  return savedParams;
}

/** Saves every control's value, plus `extra`: the settings that have no
 * form control of their own. */
export function saveParams(extra) {
  const state = {};
  for (const id of PARAM_IDS) {
    const el = document.getElementById(id);
    state[id] = el.type === "checkbox" ? el.checked : el.value;
  }
  Object.assign(state, extra);
  try {
    localStorage.setItem(PARAM_STORE, JSON.stringify(state));
  } catch { /* private mode / quota: settings just won't persist */ }
}

export function clearSavedParams() {
  try {
    localStorage.removeItem(PARAM_STORE);
  } catch { /* nothing to clear */ }
}
