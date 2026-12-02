// The demo page: restores the saved controls, sets the chosen sample in
// both columns and keeps the justified one in step with every control.

import { justify } from "../../dist/index.js";
import { hyphenateEnUS } from "../../dist/hyphenate/en-us.js";
import { $, native, enhanced } from "./dom.js";
import { hasSample, loadSample } from "./samples.js";
import { PARAM_IDS, restoreSavedParams, saveParams as storeParams, clearSavedParams } from "./state.js";
import {
  DEFAULT_SAMPLE, DEFAULT_FLICKER_MEASURE, defaultMeasureForWindow, defaultViewForWindow,
  storedMeasure,
} from "./defaults.js";
import { syncMeasureLimit, applyMeasure, applyDropCapScale } from "./measure.js";
import {
  SC_FAMILIES, OLDSTYLE_FIGURES, hasRealSmallCaps, syncFamilySelection, loadFontsForState,
} from "./fonts.js";
import { alignStack, queueVisibleAlignment } from "./alignment.js";
import { scheduleUpdate } from "./update.js";
import { hideFlickerHint, showFlickerHintOnce, installHoldToReveal } from "./flicker.js";
import { anchorPopovers } from "./popovers.js";
import { applyTheme } from "./theme.js";
import { renderPlaceholderMetrics } from "./metrics.js";
import { installDock } from "./dock.js";

// The comparison view and the appearance have no form control of their own
// (each is a group of pressed buttons), so they live here and are saved
// alongside the controls under the same keys.
let currentView = "side";
let currentTheme = "system";
const savedParams = restoreSavedParams();

const hasSavedSample =
  typeof savedParams?.sample === "string" && hasSample(savedParams.sample);
if (!hasSavedSample) {
  document.getElementById("sample").value = DEFAULT_SAMPLE;
}
const hasSavedView =
  savedParams?.view === "side" || savedParams?.view === "flicker";
currentView = hasSavedView ? savedParams.view : defaultViewForWindow();
if (["system", "light", "dark"].includes(savedParams?.theme)) currentTheme = savedParams.theme;

const initialView = currentView;
const sideDefault = defaultMeasureForWindow();
const legacyMeasure = storedMeasure(savedParams?.measure);
const viewMeasures = {
  side: storedMeasure(savedParams?.measureByView?.side)
    ?? (initialView === "side" ? legacyMeasure : null)
    ?? sideDefault,
  flicker: storedMeasure(savedParams?.measureByView?.flicker)
    ?? (initialView === "flicker" ? legacyMeasure : null)
    ?? DEFAULT_FLICKER_MEASURE,
};
document.getElementById("measure").value = String(viewMeasures[initialView]);

// The sample both columns show. The menu names it too, except while a newly
// chosen sample is still loading.
let shownSample = null;
function setSample(sample, html) {
  shownSample = sample;
  for (const host of [native, enhanced]) host.innerHTML = html;
  // Fresh markup, so the drop cap's per-element scale has to be set again.
  applyDropCapScale();
}

let controller = null;
/** Headless hooks for the TeX parity tool. */
const TOOL_PARAMS = new URLSearchParams(location.search);
const PULL_OVERRIDE = TOOL_PARAMS.get("pull");
const TABLE_PROTRUSION = TOOL_PARAMS.get("protrusion") === "table";

// ------------------------------------------------------------------
// Controls.
// ------------------------------------------------------------------

let applyGeneration = 0;
// The last-line slider value the controller last laid out with (see
// lastlineLiveApply), so already-applied values are skipped.
let lastlineApplied = null;

/** The controller's reconfigurable settings as the controls hold them. It
 * is a complete set, as applyLayoutOptions() requires: a field left
 * undefined takes the library default. */
function layoutOptions() {
  return {
    protrusion: TABLE_PROTRUSION ? {} : $("protrusion").checked,
    hangingPunctuation: $("hangpunct").value,
    expansion: $("expansion").checked ? undefined : false,
    tracking: $("tracking").checked,
    // Slider = the ending's minimum fraction of the measure (Bringhurst's
    // "at least a third" at 0.33 = the library default; 1 = rectangles
    // where affordable). ALWAYS passed explicitly: 0 must mean OFF, not
    // "fall back to the 0.33 default" — tex-compare's parity pin relies
    // on slider 0 being classic TeX.
    lastLineMinWidth: Number($("lastline").value),
    // eTeX \lastlinefit at full strength: the ending's word spaces adopt
    // the paragraph's mean stretch. Subtle at these measures (hyphenation
    // and expansion keep the body's mean near zero) — most visible with
    // hyphenation off at narrow measures.
    lastLineFit: $("lastlinefit").checked ? 1 : undefined,
    // Library-default spacing; ?pull= is a headless hook for tools
    // (tex-compare pins pull=0 for TeX space semantics — including
    // boundaryShrink 1: TeX shrinks glue wherever it sits, while the
    // library default holds spaces rigid at font-family boundaries).
    spacing:
      PULL_OVERRIDE === null
        ? undefined
        : { stretch: 0.5, shrink: 1 / 3, pull: Number(PULL_OVERRIDE), boundaryShrink: 1 },
  };
}

/** Re-lay out the current controller under the controls' layout settings,
 * keeping its scan. Sample, typeface and hyphenation changes need apply(). */
function applyLayout() {
  syncHangPunct();
  // No controller means a rebuild is under way; it reads the controls
  // itself when it constructs the next one.
  if (controller === null) return;
  controller.applyLayoutOptions(layoutOptions());
  lastlineApplied = $("lastline").value;
  alignStack();
  scheduleUpdate();
}

async function apply() {
  const generation = ++applyGeneration;
  const family = $("font").value;
  // The regular face too, which the availability probes below measure.
  const regular = document.fonts.load("16px " + family).catch(() => {});
  await Promise.all([loadFontsForState(family, shownSample ?? $("sample").value), regular]);
  if (generation !== applyGeneration || family !== $("font").value) return;

  syncHangPunct();
  applyMeasure();
  syncFamilySelection(family);
  // Before the controller is built: it reads the expansion box.
  syncExpansionAvailability();
  const scFamily = SC_FAMILIES[family];
  document.body.classList.toggle("oldstyle-figures", OLDSTYLE_FIGURES.has(family));
  // A companion caps family is a real design and needs no compensation.
  document.body.classList.toggle(
    "synth-smcp",
    scFamily === undefined && !hasRealSmallCaps(family),
  );

  controller?.destroy();
  controller = justify(enhanced.querySelectorAll("p"), {
    hyphenate: $("hyphenate").checked ? hyphenateEnUS : undefined,
    ...layoutOptions(),
    // justif re-lays out asynchronously (ResizeObserver → rAF); keep the
    // metrics and overlays in sync with every patch.
    onRelayout: () => {
      queueVisibleAlignment();
      scheduleUpdate();
    },
  });
  // Every apply() renders whatever the slider holds right now (the
  // options above read it), whoever triggered the apply — record it so
  // the slider's live path can skip values that already rendered.
  lastlineApplied = $("lastline").value;
  try {
    await controller.ready;
  } catch (error) {
    // A controller-level failure leaves the paragraphs native; the page
    // still has to align and measure whatever is showing.
    console.error(error);
  }
  // Align the flicker stack in the same task the enhancement landed in —
  // before the next paint — so paragraphs start in place instead of
  // shifting down when the settle pass runs.
  alignStack();
  scheduleUpdate();
}

/** Event handlers start async work nobody awaits; log its failures rather
 * than leave them as unhandled rejections. */
function reportFailure(promise) {
  promise.catch((error) => console.error(error));
}

// The hyphenator is fixed for a controller's lifetime, and a new typeface
// needs its fonts loaded and its body classes set, so both rebuild.
for (const id of ["font", "hyphenate"]) {
  $(id).addEventListener("change", () => reportFailure(apply()));
}
for (const id of ["protrusion", "hangpunct", "expansion", "tracking", "lastlinefit"]) {
  $(id).addEventListener("change", applyLayout);
}
// Live readout for the last-line slider.
function syncLastLineOut() {
  const v = Number($("lastline").value);
  $("lastline-out").textContent = v > 0 ? String(v) : "off";
  $("lastline").setAttribute("aria-valuetext", v > 0 ? String(v) : "off");
}
// The text re-justifies LIVE while the slider drags, at most once a frame:
// drag events within a frame coalesce to the latest value, and a value
// that already rendered is skipped, so the trailing "change" costs
// nothing. "change" routes here too because programmatic pins set value +
// change without any input event (tools/tex-compare.mjs).
let lastlineFrame = 0;
function lastlineLiveApply() {
  if (lastlineFrame !== 0) return;
  lastlineFrame = requestAnimationFrame(() => {
    lastlineFrame = 0;
    if ($("lastline").value !== lastlineApplied) applyLayout();
  });
}
for (const event of ["input", "change"]) {
  $("lastline").addEventListener(event, () => {
    syncLastLineOut();
    lastlineLiveApply();
  });
}
// Hanging punctuation is independent of optical protrusion: with protrusion
// off and hanging on, ordinary glyphs sit flush and only the marks hang.
function syncHangPunct() {
  const mode = $("hangpunct").value;
  document.body.classList.toggle(
    "native-hang-end",
    mode === "line-end-only",
  );
  document.body.classList.toggle(
    "native-hang-first",
    mode === "first-line-and-line-ends",
  );
  document.body.classList.toggle(
    "native-hang-all",
    mode === "all-line-edges",
  );
}
// New content needs a fresh controller: the old one is torn down before
// the markup it manages is replaced. Shared by the sample menu and reset.
let sampleGeneration = 0;
async function changeSample() {
  const generation = ++sampleGeneration;
  const sample = $("sample").value;
  let html;
  try {
    [html] = await Promise.all([loadSample(sample), loadFontsForState($("font").value, sample)]);
  } catch (error) {
    if (generation !== sampleGeneration) return;
    // The text never arrived, so the columns still show the previous one;
    // the menu and the saved settings go back to naming it.
    $("sample").value = shownSample;
    saveParams();
    throw error;
  }
  if (generation !== sampleGeneration) return;
  controller?.destroy();
  controller = null;
  setSample(sample, html);
  await apply();
}
$("sample").addEventListener("change", () => reportFailure(changeSample()));
function syncBrowserLabel() {
  $("browser-label").textContent = $("pretty").checked ? "Browser (+ pretty)" : "Browser";
}
$("pretty").addEventListener("change", () => {
  native.classList.toggle("pretty", $("pretty").checked);
  syncBrowserLabel();
  scheduleUpdate();
});
$("rulers").addEventListener("change", () => {
  document.body.classList.toggle("rulers", $("rulers").checked);
  scheduleUpdate();
});
$("deviation").addEventListener("change", () => {
  scheduleUpdate();
});
$("blur").addEventListener("change", () => {
  document.body.classList.toggle("blur-mode", $("blur").checked);
});
function setTheme(value) {
  currentTheme = applyTheme(value);
}
for (const theme of ["system", "light", "dark"]) {
  $("theme-" + theme).addEventListener("click", () => {
    setTheme(theme);
    saveParams();
  });
}
function setView(v) {
  currentView = v;
  syncMeasureLimit(viewMeasures[v]);
  applyMeasure();
  document.body.classList.toggle("flicker-mode", v === "flicker");
  if (v !== "flicker") document.body.classList.remove("show-browser");
  if (v === "flicker") showFlickerHintOnce();
  else hideFlickerHint();
  $("view-side").setAttribute("aria-pressed", String(v === "side"));
  $("view-flicker").setAttribute("aria-pressed", String(v === "flicker"));
  // Synchronous: entering flicker paints aligned on the first frame
  // (leaving clears the stacking margins the same way).
  alignStack();
  scheduleUpdate();
}
for (const [btn, v] of [["view-side", "side"], ["view-flicker", "flicker"]]) {
  $(btn).addEventListener("click", () => {
    if (currentView === v) return;
    setView(v);
    saveParams();
  });
}
installHoldToReveal(() => currentView === "flicker");
// Width changes exercise the ResizeObserver fast path — no re-justify;
// metrics and overlays recalculate live with the drag.
$("measure").addEventListener("input", () => {
  viewMeasures[currentView] = Number($("measure").value);
  applyMeasure();
  scheduleUpdate();
});
window.addEventListener("resize", () => {
  syncMeasureLimit(viewMeasures[currentView]);
  applyMeasure();
  scheduleUpdate();
});
// (No scroll handling needed: nothing is layout-skipped, so the
// geometry the flicker alignment pinned to is stable while scrolling.)
syncMeasureLimit(viewMeasures[initialView]);

// Expansion needs a responsive variable-width (wdth) axis; gray the
// toggle out (with an explanation) for fonts that lack one, probed the
// same way the library calibrates: measure at two font-stretch values.
// The box shows what is in effect, so it is unchecked while unavailable;
// the reader's own choice is kept, saved and restored with the next font
// that has the axis. The family's regular face must already be loaded.
let expansionChosen = $("expansion").checked;
$("expansion").addEventListener("change", () => {
  expansionChosen = $("expansion").checked;
});
function syncExpansionAvailability() {
  const family = $("font").value;
  const span = document.createElement("span");
  span.style.cssText =
    "position:absolute;visibility:hidden;white-space:pre;font-size:16px;font-family:" + family;
  span.textContent = "Sphinx of black quartz, judge my vow";
  document.body.append(span);
  const base = span.getBoundingClientRect().width;
  span.style.fontStretch = "125%";
  const wide = span.getBoundingClientRect().width;
  span.remove();
  const supported = Math.abs(wide - base) > 0.5;
  $("expansion").disabled = !supported;
  $("expansion").checked = supported && expansionChosen;
  $("expansion-info").hidden = supported;
  if (!supported) {
    const name = $("font").selectedOptions[0].textContent.trim();
    $("expansion-note").textContent =
      name + " has no variable-width (wdth) axis, so glyph expansion has no effect in this font.";
  }
}

anchorPopovers([
  ["expansion-info", "expansion-note"],
  ["width-info", "width-note"],
]);

$("reset").addEventListener("click", () => {
  clearSavedParams();
  for (const id of PARAM_IDS) {
    const el = $(id);
    if (el.type === "checkbox") el.checked = el.defaultChecked;
    else if (el.tagName === "SELECT") {
      const def = [...el.options].find((o) => o.defaultSelected) ?? el.options[0];
      el.value = def.value;
    } else {
      el.value = el.defaultValue;
    }
  }
  expansionChosen = $("expansion").checked;
  // Fully fresh-load semantics: window-derived defaults, not static ones.
  $("sample").value = DEFAULT_SAMPLE;
  viewMeasures.side = defaultMeasureForWindow();
  viewMeasures.flicker = DEFAULT_FLICKER_MEASURE;
  currentView = defaultViewForWindow();
  currentTheme = "system";
  syncSideEffects(); // applies the view's measure and the theme
  reportFailure(changeSample());
});

function saveParams() {
  storeParams({
    // What the reader chose, not what the current font allows.
    expansion: expansionChosen,
    view: currentView,
    theme: currentTheme,
    measureByView: { ...viewMeasures },
  });
}
for (const id of PARAM_IDS) {
  $(id).addEventListener("change", saveParams);
  $(id).addEventListener("input", saveParams);
}

// Side effects of control state that only change handlers normally set;
// run after persistence restore and after reset.
function syncSideEffects() {
  syncHangPunct();
  syncLastLineOut();
  native.classList.toggle("pretty", $("pretty").checked);
  document.body.classList.toggle("blur-mode", $("blur").checked);
  setView(currentView);
  setTheme(currentTheme);
  syncBrowserLabel();
  document.body.classList.toggle("rulers", $("rulers").checked);
}
// An engine without text-wrap: pretty would ignore it, so the box cannot
// claim to apply it.
if (!CSS.supports("text-wrap", "pretty")) {
  $("pretty").checked = false;
  $("pretty").disabled = true;
}
syncSideEffects();

renderPlaceholderMetrics();

installDock();

/** Loads the sample and the faces it is set in. A saved sample that cannot
 * be fetched gives way to the default one for this visit, without
 * overwriting the saved choice. */
async function loadInitialSample() {
  const sample = $("sample").value;
  try {
    const [html] = await Promise.all([loadSample(sample), loadFontsForState($("font").value, sample)]);
    return [sample, html];
  } catch (error) {
    if (sample === DEFAULT_SAMPLE) throw error;
    console.error(error);
    $("sample").value = DEFAULT_SAMPLE;
    const [html] = await Promise.all([
      loadSample(DEFAULT_SAMPLE),
      loadFontsForState($("font").value, DEFAULT_SAMPLE),
    ]);
    return [DEFAULT_SAMPLE, html];
  }
}

async function initialize() {
  // The page's own text is set in Junicode's two (preloaded) files.
  const ui = ["normal 400 16px 'Junicode'", "italic 400 16px 'Junicode'"];
  const uiLoad = Promise.all(ui.map((font) => document.fonts.load(font)))
    .catch((error) => console.warn("Could not load the page font", error));
  const [[sample, html]] = await Promise.all([loadInitialSample(), uiLoad]);
  setSample(sample, html);
  await apply();
  clearTimeout(window.fontGateTimeout);
  document.documentElement.classList.remove("fonts-loading");
}
initialize().catch((error) => {
  clearTimeout(window.fontGateTimeout);
  document.documentElement.classList.remove("fonts-loading");
  console.error(error);
});
