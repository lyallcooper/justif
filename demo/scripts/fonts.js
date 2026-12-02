import { FAMILIES } from "../fonts/manifest.js";
import { loadSample } from "./samples.js";

// The typeface menu names each webfont family as a quoted CSS value.
const menuValue = (family) => `'${family}'`;

// Only for the faces that draw small caps as a separate design and have no
// smcp to reach them by (IM Fell and Latin Modern; see tools/fonts/build.py).
export const SC_FAMILIES = Object.fromEntries(
  FAMILIES.filter((family) => family.smallCapsFamily !== null).map((family) => [
    menuValue(family.family),
    `"${family.smallCapsFamily}"`,
  ]),
);
// Faces whose own default figures are wrong for prose; see the
// .oldstyle-figures rule.
export const OLDSTYLE_FIGURES = new Set(
  FAMILIES.filter((family) => family.oldstyleFigures).map((family) => menuValue(family.family)),
);
// Faces that draw their own small caps. Everything else falls to the
// browser's synthesis and gets the .synth-smcp compensation. Only the
// upright face is consulted: Source Serif's italic has none of its own, so
// italic small caps there synthesise uncompensated; no sample sets one.
const SMCP_FAMILIES = new Set(
  FAMILIES.filter((family) => family.smallCaps).map((family) => menuValue(family.family)),
);
/** The font shorthands that select each face of the page's own font. */
export const PAGE_FACES = FAMILIES.filter((family) => family.pageFont).flatMap((family) =>
  family.faces.map((face) => `${face.style} 400 16px ${menuValue(face.family)}`),
);
// The system stacks are whatever the platform has — macOS resolves
// system-ui to a face with real small caps, most others do not — so they are
// probed instead of listed. font-feature-settings applies smcp without ever
// synthesising it, so a width change means the feature is really there. That
// test cannot work for a monospace face, whose advances are all equal by
// construction, which is why the fonts we ship are listed above instead.
const realSmallCaps = new Map();
export function hasRealSmallCaps(family) {
  if (SMCP_FAMILIES.has(family)) return true;
  if (family.startsWith("'")) return false;
  let known = realSmallCaps.get(family);
  if (known === undefined) {
    const widthWith = (features) => {
      const probe = document.createElement("span");
      probe.style.cssText =
        `position:absolute;visibility:hidden;white-space:pre;font:400 40px ${family};` +
        `font-feature-settings:${features}`;
      probe.textContent = "nasa";
      document.body.append(probe);
      const width = probe.getBoundingClientRect().width;
      probe.remove();
      return width;
    };
    known = Math.abs(widthWith("normal") - widthWith('"smcp" 1')) > 0.5;
    realSmallCaps.set(family, known);
  }
  return known;
}
// Main faces whose inline code inherits the body face.
const MONO_BODY = new Set(
  FAMILIES.filter((family) => family.monospace).map((family) => menuValue(family.family)),
);
/** The body classes and custom properties that decide which families the
 * article text is set in. */
export function syncFamilySelection(family) {
  document.body.style.setProperty("--demo-family", family);
  // Monospace main fonts: inline code has nothing to contrast with — inherit.
  document.body.classList.toggle(
    "mono-body",
    MONO_BODY.has(family) || family.startsWith("ui-monospace"),
  );
  // Companion small-caps families: these designs ship true small caps as
  // a separate font rather than an smcp feature.
  const scFamily = SC_FAMILIES[family];
  document.body.classList.toggle("sc-family", scFamily !== undefined);
  if (scFamily !== undefined) document.body.style.setProperty("--sc-family", scFamily);
}

/**
 * The faces a sample sets text in under `family`, as font shorthands
 * mapped to the characters each one draws. They are read from the computed
 * style of every text run in a hidden copy of the sample, under the family
 * selection apply() will make; the page's own selection is put back in the
 * same task, so nothing renders in between.
 */
function facesForSample(html, family) {
  const body = document.body;
  const saved = {
    className: body.className,
    demo: body.style.getPropertyValue("--demo-family"),
    sc: body.style.getPropertyValue("--sc-family"),
  };
  const probe = document.createElement("div");
  probe.className = "article";
  probe.hidden = true;
  probe.innerHTML = html;
  const faces = new Map();
  try {
    syncFamilySelection(family);
    body.append(probe);
    const walker = document.createTreeWalker(probe, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      if (!/\S/.test(node.data)) continue;
      const style = getComputedStyle(node.parentElement);
      const font = `${style.fontStyle} ${style.fontWeight} 16px ${style.fontFamily}`;
      const chars = faces.get(font) ?? new Set();
      for (const char of node.data) if (/\S/.test(char)) chars.add(char);
      faces.set(font, chars);
    }
  } finally {
    probe.remove();
    body.className = saved.className;
    for (const [name, value] of [
      ["--demo-family", saved.demo],
      ["--sc-family", saved.sc],
    ]) {
      if (value === "") body.style.removeProperty(name);
      else body.style.setProperty(name, value);
    }
  }
  return new Map([...faces].map(([font, chars]) => [font, [...chars].join("")]));
}

const fontLoads = new Map();
/**
 * Fetch every face the sample needs under `family` before it can replace
 * the current article text. This keeps both columns on one set of metrics
 * and prevents a second layout when a face finishes decoding. Faces of
 * system families resolve at once, with nothing to fetch. Rejects only when
 * the sample itself cannot be loaded.
 */
export function loadFontsForState(family, sample) {
  const key = `${sample}\n${family}`;
  let pending = fontLoads.get(key);
  if (pending !== undefined) return pending;
  pending = loadSample(sample).then((html) => {
    const requests = [...facesForSample(html, family)].map(([font, text]) =>
      document.fonts.load(font, text),
    );
    return Promise.all(requests).catch((error) => {
      // A failed local asset should leave one stable fallback face, rather
      // than prevent the demo from becoming usable.
      console.warn(`Could not load demo fonts for ${family}`, error);
    });
  });
  fontLoads.set(key, pending);
  return pending;
}
