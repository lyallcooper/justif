import { caseTransformedText } from "../core/types.js";

/**
 * Cached text measurement at font-stretch 100%. Ordinary runs use canvas;
 * variants and OpenType features canvas cannot express use batched DOM
 * probes. See calibrate.ts for expansion widths.
 */

export interface FontSpec {
  style: string;
  weight: string;
  sizePx: number;
  family: string;
  letterSpacingPx: number;
  wordSpacingPx: number;
  /**
   * The first letter- or word-spacing declaration whose computed value is not
   * a plain length, as `property: value`; "" when both are. A percentage (or a
   * calc() holding one) stays a percentage in the computed value, so there is
   * no pixel figure to read, and the two spacing fields above hold 0 for it.
   * Such a spec is unsupported (see `unsupportedSpecReason`), and the value is
   * part of the key so that changing it is still a styling change.
   */
  unresolvedSpacing: string;
  /** The author's own font-stretch, e.g. "100%". */
  stretch: string;
  /**
   * Computed `font-size-adjust` ("none" default). The browser renders each
   * font of the stack at the size that gives it the requested aspect, while
   * canvas only knows the nominal `sizePx`, so anything other than "none"
   * forces DOM measurement: a probe carrying the property scales every face
   * exactly as the run does, fallbacks included.
   */
  sizeAdjust: string;
  /** Computed font-variation-settings ("normal" when unset). */
  variationSettings: string;
  /** Every computed font-variant longhand. These participate in the cache
   * key because OpenType substitutions can change glyph advances. */
  variantAlternates: string;
  variantCaps: string;
  variantEastAsian: string;
  variantEmoji: string;
  /** Computed `hyphens` ("manual" default); "none" suppresses hyphenation
   * in this run. Not part of the cache key — it doesn't affect widths. */
  hyphens: string;
  /** Computed font-variant-ligatures. */
  ligatures: string;
  /** Computed font-feature-settings. */
  featureSettings: string;
  /** Computed font-variant-numeric. */
  numeric: string;
  variantPosition: string;
  /**
   * Computed `text-transform` ("none" default). Part of the cache key, and
   * enough on its own to force DOM measurement: canvas has no equivalent, but
   * a probe carrying the property renders exactly what the run will.
   *
   * Nothing here ever maps the text itself. The probe is fed SOURCE text and
   * returns the width of its rendered form, so a mapping that changes length
   * (`ß`→`SS`, `ﬁ`→`FI`) never reaches the item model, whose offsets stay
   * source offsets. Locale-sensitive casing (Turkish dotted İ, Greek
   * uppercase without accents) comes out right because the probe also
   * carries the run's `lang`.
   */
  textTransform: string;
  /**
   * The run's content language (its nearest `lang` attribute) when it has a
   * `text-transform`, else null. Part of the cache key and set on the probe:
   * engines case-map by the content language, and a probe left to inherit
   * the body's would measure `ά` uppercased to `Ά` in a Greek run that
   * renders `Α`. Case mapping is all it answers for: the language glyphs
   * are shaped in, transform or not, is `locale`.
   */
  lang: string | null;
  /**
   * Computed `font-kerning` ("auto" default). Part of the cache key: turning
   * kerning off changes the advance of every kerned pair. Applied as canvas
   * context state where the engine has `fontKerning`; where it does not, any
   * value but "auto" forces DOM measurement instead.
   */
  kerning: string;
  /**
   * Computed `text-rendering` ("auto" default; engines serialize it in lower
   * case). Part of the cache key: `optimizeSpeed` turns kerning and, in
   * WebKit, ligatures off. Applied as canvas context state where the engine has
   * `textRendering`; where it does not, `optimizeSpeed` forces DOM measurement.
   * The other values measure as `auto` does in both engines, so they stay on
   * canvas there, since many pages set `optimizeLegibility` on the body.
   */
  textRendering: string;
  /**
   * Computed direction, applied as canvas context state so RTL words are
   * shaped under the same base direction the DOM renders them with.
   * Deliberately NOT part of the cache key: measureText advances are
   * direction-independent in every engine — words are measured whole, so
   * Arabic joining and bidi-neutral reordering are internal to the string
   * and cannot change its total advance (verified empirically across
   * chromium/firefox/webkit for pointed Hebrew, joined Arabic, digits and
   * mirrored brackets; enforced by an e2e guard test).
   */
  direction: "ltr" | "rtl";
  /**
   * The language the run is shaped in, lower-cased: the engine's own computed
   * `-webkit-locale`, which follows `lang` attributes and a document's
   * `Content-Language` default. "" when there is none, or the engine does not
   * expose it. Part of the cache key, because fonts tailor glyphs by language
   * through OpenType `locl`: a Turkish lookup keeps `f` and `i` apart, so a
   * Turkish line of fi-words is several percent wider than an English one in
   * the same face, and Catalan `l·l` is narrower.
   */
  locale: string;
  /**
   * Canonical cache key. Two specs sharing it must be interchangeable for
   * EVERY measurement: the reader can hand out either one (a paragraph holds
   * separate entries for runs differing only in `hyphens`, and the per-key
   * measure map keeps one of them). So a field left out of this key may not be
   * read by anything that measures — `direction` qualifies only because
   * advances are direction-independent AND a paragraph's direction is uniform
   * (mixed-direction content bails in read.ts).
   */
  key: string;
  /**
   * Precomputed `requiresDomMeasurement` verdict. It is a pure function of
   * the variant/feature fields (and, for kerning, of what this engine's canvas
   * supports), and it was being recomputed — eight string
   * comparisons — on every single width lookup (tens of thousands per cold
   * enhance). Read it through `requiresDomMeasurement` rather than directly.
   */
  needsDomMeasurement: boolean;
}

/** A computed spacing value in px, or null when it is not a plain length. */
function spacingPx(value: string): number | null {
  if (value === "" || value === "normal") return 0;
  return /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?(?:px)?$/i.test(value) ? parseFloat(value) : null;
}

/** A computed `-webkit-locale` as a language tag: Chromium serializes it as a
 * quoted string, WebKit bare, and both say "auto" when there is none. */
function localeOf(value: string): string {
  const tag = value.replace(/^["']|["']$/g, "").toLowerCase();
  return tag === "auto" ? "" : tag;
}

/** `style` as a FontSpec; `el`, the element it was computed for, supplies
 * the content language a `text-transform` maps case by. */
export function fontSpecOf(style: CSSStyleDeclaration, el?: Element): FontSpec {
  const letterSpacing = spacingPx(style.letterSpacing);
  const wordSpacing = spacingPx(style.wordSpacing);
  const computed = (property: string, fallback = "normal"): string =>
    style.getPropertyValue(property).trim() || fallback;
  const spec: FontSpec = {
    style: style.fontStyle,
    weight: style.fontWeight,
    sizePx: parseFloat(style.fontSize) || 16,
    family: style.fontFamily,
    letterSpacingPx: letterSpacing ?? 0,
    wordSpacingPx: wordSpacing ?? 0,
    unresolvedSpacing:
      letterSpacing === null
        ? `letter-spacing: ${style.letterSpacing}`
        : wordSpacing === null
          ? `word-spacing: ${style.wordSpacing}`
          : "",
    stretch: style.fontStretch || "100%",
    // Unsupported engines compute nothing, and render unadjusted too.
    sizeAdjust: computed("font-size-adjust", "none"),
    variationSettings: style.fontVariationSettings || "normal",
    variantAlternates: computed("font-variant-alternates"),
    variantCaps: computed("font-variant-caps"),
    variantEastAsian: computed("font-variant-east-asian"),
    // font-variant-emoji is newer than the other longhands and is absent
    // from older CSSStyleDeclaration typings/engines. An unsupported
    // property computes to the same effective initial value.
    variantEmoji: computed("font-variant-emoji"),
    hyphens:
      style.hyphens ||
      (style as CSSStyleDeclaration & { webkitHyphens?: string }).webkitHyphens ||
      "manual",
    ligatures: computed("font-variant-ligatures"),
    featureSettings: computed("font-feature-settings"),
    numeric: computed("font-variant-numeric"),
    variantPosition: computed("font-variant-position"),
    textTransform: computed("text-transform", "none"),
    lang: null,
    kerning: computed("font-kerning", "auto"),
    textRendering: computed("text-rendering", "auto").toLowerCase(),
    direction: style.direction === "rtl" ? "rtl" : "ltr",
    locale: localeOf(computed("-webkit-locale", "auto")),
    key: "",
    needsDomMeasurement: false,
  };
  if (spec.textTransform !== "none" && el !== undefined) {
    spec.lang = el.closest("[lang]")?.getAttribute("lang") ?? null;
  }
  spec.key = [
    spec.style,
    spec.weight,
    spec.sizePx,
    spec.family,
    spec.letterSpacingPx,
    spec.wordSpacingPx,
    spec.unresolvedSpacing,
    spec.stretch,
    spec.sizeAdjust,
    spec.variationSettings,
    spec.variantAlternates,
    spec.variantCaps,
    spec.variantEastAsian,
    spec.variantEmoji,
    spec.ligatures,
    spec.featureSettings,
    spec.numeric,
    spec.variantPosition,
    spec.textTransform,
    // `lang=""` (declared unknown) is not the same as no attribute at all.
    spec.lang === null ? "" : `lang=${spec.lang}`,
    spec.kerning,
    spec.textRendering,
    spec.locale,
  ].join("|");
  spec.needsDomMeasurement =
    (spec.kerning !== "auto" && !canvasHas("fontKerning")) ||
    (spec.textRendering === "optimizespeed" && !canvasHas("textRendering")) ||
    spec.textTransform !== "none" ||
    spec.sizeAdjust !== "none" ||
    spec.variantCaps !== "normal" ||
    spec.variantAlternates !== "normal" ||
    spec.variantEastAsian !== "normal" ||
    spec.variantEmoji !== "normal" ||
    spec.ligatures !== "normal" ||
    spec.featureSettings !== "normal" ||
    spec.numeric !== "normal" ||
    spec.variantPosition !== "normal";
  return spec;
}

/** The canvas shorthand accepts style/weight/size/family only. */
export function ctxFontOf(spec: FontSpec): string {
  const style = spec.style === "normal" ? "" : spec.style + " ";
  const weight = spec.weight === "400" || spec.weight === "normal" ? "" : spec.weight + " ";
  return `${style}${weight}${spec.sizePx}px ${spec.family}`;
}

type MeasureCtx = CanvasRenderingContext2D;

let sharedCtx: MeasureCtx | null = null;
/** The spec key and direction (which the key leaves out, see FontSpec) each
 * context was last set up for, so repeated lookups under one spec skip it. */
let contextSpecs = new WeakMap<MeasureCtx, string>();

/**
 * Contexts whose font was resolved in a language, for engines whose canvas
 * has no `lang` (WebKit). There a context takes its language from its canvas
 * element, only while that element is in a document, and only when `font` is
 * assigned: the assignment captures it, and it survives detaching the canvas
 * and every later state write except a different `font`. So each context here
 * holds one language and one font shorthand for good. Few pages use more than
 * a handful of either; the cap only bounds a pathological one.
 */
const localeContexts = new Map<string, MeasureCtx>();
const MAX_LOCALE_CONTEXTS = 32;

/** The context to measure `spec` with, set up for it. */
function contextFor(spec: FontSpec): MeasureCtx {
  const shared = getCtx();
  const body = typeof document === "undefined" ? null : document.body;
  if (spec.locale === "" || "lang" in shared || body === null) {
    setFont(shared, spec);
    return shared;
  }
  const font = ctxFontOf(spec);
  const id = `${spec.locale}|${font}`;
  let ctx = localeContexts.get(id);
  if (ctx === undefined) {
    if (localeContexts.size >= MAX_LOCALE_CONTEXTS) {
      localeContexts.delete(localeContexts.keys().next().value!);
    }
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 0;
    canvas.lang = spec.locale;
    canvas.style.cssText = "position:absolute;visibility:hidden;pointer-events:none";
    const created = canvas.getContext("2d");
    if (created === null) throw new Error("justif: no 2d canvas context");
    ctx = created;
    body.append(canvas);
    try {
      ctx.font = font;
    } finally {
      canvas.remove();
    }
    localeContexts.set(id, ctx);
  }
  // Assigns the same shorthand again, which leaves the captured language be.
  setFont(ctx, spec);
  return ctx;
}

function getCtx(): MeasureCtx {
  if (sharedCtx === null) {
    // Prefer a regular canvas: Firefox's OffscreenCanvas 2D context desyncs
    // its font state after fontVariantCaps changes — resetting it back to
    // "normal" (and reassigning .font) leaves SHAPING in small-caps while
    // the getters read normal, silently inflating every subsequent
    // measurement by the small-caps delta. Element-backed contexts behave
    // correctly in every engine; OffscreenCanvas is only the no-DOM fallback.
    const canvas =
      typeof document !== "undefined"
        ? document.createElement("canvas")
        : new OffscreenCanvas(0, 0);
    sharedCtx = (canvas as HTMLCanvasElement).getContext("2d") as unknown as MeasureCtx;
    if (sharedCtx === null) throw new Error("justif: no 2d canvas context");
  }
  return sharedCtx;
}

const canvasSupport = new Map<string, boolean>();

/** Whether the measuring canvas has a text-state property (`fontKerning` and
 * `textRendering` are both absent in WebKit). */
function canvasHas(property: "fontKerning" | "textRendering"): boolean {
  let has = canvasSupport.get(property);
  if (has === undefined) {
    has = property in getCtx();
    canvasSupport.set(property, has);
  }
  return has;
}

/** CSS `text-rendering` values (as computed, lower case) by their canvas
 * spelling, which is case-sensitive. */
const CANVAS_TEXT_RENDERING: Record<string, CanvasTextRendering> = {
  auto: "auto",
  optimizespeed: "optimizeSpeed",
  optimizelegibility: "optimizeLegibility",
  geometricprecision: "geometricPrecision",
};

/** Dedicated context for raw font-string probes (font readiness / change
 * detection). Separate from the shared measuring context on purpose:
 * probes set `ctx.font` from a bare shorthand, which would silently
 * desync setFont's per-context memoization and skip its caps/spacing
 * resets. Element-backed for the same Firefox reason as getCtx. */
let probeCtx: MeasureCtx | null = null;

/**
 * Canvas advance of `text` under a raw ctx-font shorthand, uncached.
 * Measured in chunks so a pathologically large sample (thousands of
 * distinct ideographs) never becomes one giant shaping call; the chunk
 * edge steps over a high surrogate rather than splitting a pair.
 */
export function probeAdvance(font: string, text: string): number {
  if (probeCtx === null) {
    const canvas =
      typeof document !== "undefined"
        ? document.createElement("canvas")
        : new OffscreenCanvas(0, 0);
    probeCtx = (canvas as HTMLCanvasElement).getContext("2d") as unknown as MeasureCtx;
    if (probeCtx === null) throw new Error("justif: no 2d canvas context");
  }
  probeCtx.font = font;
  let width = 0;
  for (let at = 0; at < text.length; ) {
    let end = Math.min(text.length, at + 2048);
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff && end < text.length) end++;
    width += probeCtx.measureText(text.slice(at, end)).width;
    at = end;
  }
  return width;
}

function setFont(ctx: MeasureCtx, spec: FontSpec): void {
  const setup = `${spec.key}|${spec.direction}`;
  if (contextSpecs.get(ctx) === setup) return;
  // Base direction for shaping; the default "inherit" would follow the
  // (detached) canvas element rather than the run being measured.
  if ("direction" in ctx) ctx.direction = spec.direction;
  // Language for shaping, likewise ("inherit" is the unlabelled default).
  // Engines without the property get a context of their own per language
  // (see `contextFor`).
  if ("lang" in ctx) (ctx as { lang: string }).lang = spec.locale || "inherit";
  ctx.font = ctxFontOf(spec);
  if ("letterSpacing" in ctx) ctx.letterSpacing = spec.letterSpacingPx + "px";
  if ("wordSpacing" in ctx) ctx.wordSpacing = spec.wordSpacingPx + "px";
  // Explicit for every spec, so one run's choice never leaks into the next.
  // Without the property a non-auto spec never reaches here (it takes the DOM
  // path), and canvas kerns as `auto` does.
  if ("fontKerning" in ctx) ctx.fontKerning = spec.kerning as CanvasFontKerning;
  if ("textRendering" in ctx) {
    ctx.textRendering = CANVAS_TEXT_RENDERING[spec.textRendering] ?? "auto";
  }
  // Always reset caps state. Engines differ on whether assigning the font
  // shorthand also resets this longhand, so relying on either retained or
  // reset state would make the next measurement engine-dependent. Canvas
  // never MEASURES caps variants — those runs take the DOM path (see
  // requiresDomMeasurement) — so the explicit value is always `normal`.
  if ("fontVariantCaps" in ctx) {
    (ctx as { fontVariantCaps: string }).fontVariantCaps = "normal";
  }
  contextSpecs.set(ctx, setup);
}

/** Apply every width-affecting font property represented by FontSpec to a
 * DOM probe. The low-level feature setting is deliberately written after
 * the font-variant longhands, matching the cascade already computed on the
 * source run and OpenType's feature resolution order. */
export function applyFontSpec(el: HTMLElement, spec: FontSpec): void {
  el.style.fontStyle = spec.style;
  el.style.fontWeight = spec.weight;
  el.style.fontSize = spec.sizePx + "px";
  el.style.fontFamily = spec.family;
  el.style.letterSpacing = spec.letterSpacingPx + "px";
  el.style.wordSpacing = spec.wordSpacingPx + "px";
  el.style.direction = spec.direction;
  // Probes sit under the body, whose language need not be the run's.
  if (spec.locale !== "") el.lang = spec.locale;
  el.style.fontStretch = spec.stretch;
  el.style.setProperty("font-size-adjust", spec.sizeAdjust);
  el.style.setProperty("font-kerning", spec.kerning);
  el.style.setProperty("text-rendering", spec.textRendering);
  el.style.fontVariationSettings = spec.variationSettings;
  // Not a font property: it decides which glyphs get shaped at all, so the
  // probe renders the run's actual text rather than its source.
  el.style.setProperty("text-transform", spec.textTransform);
  // The language that transform maps case by (see FontSpec.lang).
  if (spec.lang !== null) el.lang = spec.lang;
  el.style.setProperty("font-variant-alternates", spec.variantAlternates);
  el.style.setProperty("font-variant-caps", spec.variantCaps);
  el.style.setProperty("font-variant-east-asian", spec.variantEastAsian);
  el.style.setProperty("font-variant-emoji", spec.variantEmoji);
  el.style.setProperty("font-variant-ligatures", spec.ligatures);
  el.style.setProperty("font-variant-numeric", spec.numeric);
  el.style.setProperty("font-variant-position", spec.variantPosition);
  el.style.setProperty("font-feature-settings", spec.featureSettings);
}

/** True when the run needs the DOM shaper rather than canvas measureText.
 * A `text-transform` always takes the DOM probe: canvas measures the string it
 * is handed, and the run renders a different one. Caps variants always do too,
 * because canvas fontVariantCaps support is port-dependent — absent in Mac
 * WebKit, present-but-divergent from DOM
 * shaping in GTK WebKit (Playwright's Linux build measured all-small-caps
 * ~11px/line apart), and Firefox's OffscreenCanvas has desynced its caps
 * state before. A styled DOM probe shapes with exactly the engine that
 * renders. Every other variant/feature value likewise, any
 * `font-size-adjust`, which canvas cannot apply at all, a non-auto
 * `font-kerning` on engines whose canvas has no `fontKerning`, and
 * `text-rendering: optimizeSpeed` on engines whose canvas has no
 * `textRendering`. */
export function requiresDomMeasurement(spec: FontSpec): boolean {
  return spec.needsDomMeasurement;
}

/** Paragraphs whose styling neither measurement path can reproduce bail. */
export function supportsSpec(spec: FontSpec): boolean {
  return unsupportedSpecReason(spec) === null;
}

/** Why `supportsSpec` rejects `spec`, as an `onSkip` reason; null when it
 * does not. */
export function unsupportedSpecReason(spec: FontSpec): string | null {
  // Canvas measures at default stretch with no variation settings: an
  // author-condensed/expanded or variation-pinned run is still outside the
  // expansion model: our per-line font-stretch would overwrite it.
  if (spec.stretch !== "100%" && spec.stretch !== "normal") {
    return `author font-stretch: ${spec.stretch} on a run`;
  }
  if (spec.variationSettings !== "normal") return "font-variation-settings on a run";
  // The writer emits spacing as px on every segment, so a value with no px
  // figure cannot be reproduced; and a percentage's basis has differed
  // between engines (the font size per CSS Text 4, the space's advance in
  // older implementations).
  if (spec.unresolvedSpacing !== "") return `${spec.unresolvedSpacing} on a run`;
  return null;
}

const widthCache = new Map<string, Map<string, number>>();
const domWidthCache = new Map<string, Map<string, number>>();
/**
 * Ceiling on cached measurements, across every font. Word widths repay their
 * entry many times over, but hyphenation measures each fragment over token
 * PREFIXES ("beau", "beauti", …) and those strings are typically used once —
 * a 15k-word document caches ~26k entries, and nothing evicts them while the
 * fonts stay settled. Trimming keeps a long-lived single-page app from
 * growing without bound; these are pure caches, so a dropped entry only costs
 * one re-measurement and can never change a width.
 */
const MAX_CACHED_WIDTHS = 150_000;
let cachedWidths = 0;
/**
 * Set while a DOM-probe flush is writing its results. Trimming deletes emptied
 * per-font maps, and the flush creates its maps up front and fills them one
 * probe at a time, so a trim in the middle would pull a map out from under the
 * writes still due to it. The flush trims once it is done instead.
 */
let trimDeferred = false;

/** Drop the oldest half of every per-font map (Map preserves insertion
 * order, so this is an approximate FIFO — cheap, and it keeps the entries
 * most likely to recur). */
function trimWidthCaches(): void {
  for (const cache of [widthCache, domWidthCache]) {
    for (const [key, perFont] of cache) {
      // A map of one entry halves to zero: without this the counter stays
      // pinned over the cap and every later measurement re-walks every font.
      const drop = perFont.size >> 1;
      if (drop === 0) {
        if (perFont.size === 0) cache.delete(key);
        continue;
      }
      let dropped = 0;
      for (const text of perFont.keys()) {
        if (dropped >= drop) break;
        perFont.delete(text);
        dropped++;
      }
      cachedWidths -= dropped;
    }
  }
}

function noteCachedWidth(): void {
  if (++cachedWidths > MAX_CACHED_WIDTHS && !trimDeferred) trimWidthCaches();
}
const pendingDomWidths = new Map<string, { spec: FontSpec; texts: Set<string> }>();
let collectingDomWidths = false;
let segmenter: Intl.Segmenter | null | undefined;

function graphemeCount(text: string): number {
  if (segmenter === undefined) {
    segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter() : null;
  }
  if (segmenter === null) return Array.from(text).length;
  let n = 0;
  for (const _ of segmenter.segment(text)) n++;
  return n;
}

/** Canvas advance under `spec`. Used directly for ordinary runs and as a
 * throwaway estimate while discovering all strings a DOM-measured
 * paragraph will need. */
function measureCanvasWidth(text: string, spec: FontSpec): number {
  let perFont = widthCache.get(spec.key);
  if (perFont === undefined) {
    perFont = new Map();
    widthCache.set(spec.key, perFont);
  }
  const hit = perFont.get(text);
  if (hit !== undefined) return hit;

  const ctx = contextFor(spec);
  let width = ctx.measureText(text).width;
  if (!("letterSpacing" in ctx)) {
    // Arithmetic fallback (pre-2025 Safari): CSS adds tracking after every
    // grapheme and word-spacing to every space.
    if (spec.letterSpacingPx !== 0) width += spec.letterSpacingPx * graphemeCount(text);
    if (spec.wordSpacingPx !== 0) {
      let spaces = 0;
      for (const ch of text) if (ch === " " || ch === "\u00A0") spaces++;
      width += spec.wordSpacingPx * spaces;
    }
  }
  perFont.set(text, width);
  noteCachedWidth();
  return width;
}

function cachedDomWidth(text: string, spec: FontSpec): number | undefined {
  return domWidthCache.get(spec.key)?.get(text);
}

function queueDomWidth(text: string, spec: FontSpec): void {
  let pending = pendingDomWidths.get(spec.key);
  if (pending === undefined) {
    pending = { spec, texts: new Set() };
    pendingDomWidths.set(spec.key, pending);
  }
  pending.texts.add(text);
}

/**
 * Styling for an off-screen measuring host appended to `document.body`.
 *
 * A probe inherits from the body, not from the run it stands in for, so
 * `applyFontSpec` writes everything that sets a run's advance. What it does
 * not write must not reach the probe either: an inherited `text-indent` or
 * `hanging-punctuation` acts on the first line of every block, which each probe
 * is, and a vertical `writing-mode` would turn its width into its height. None
 * of them changes the advance of a run inside a paragraph, so the host resets
 * them.
 */
export const PROBE_HOST_CSS =
  "position:absolute;left:-100000px;top:0;visibility:hidden;pointer-events:none;" +
  "white-space:pre;width:max-content;contain:layout style paint;" +
  "text-indent:0;hanging-punctuation:none;writing-mode:horizontal-tb;";

/** Measure all queued variant-bearing strings in one DOM layout. */
function flushDomWidths(): void {
  if (pendingDomWidths.size === 0) return;
  if (typeof document === "undefined" || document.body === null) {
    pendingDomWidths.clear();
    return;
  }

  const host = document.createElement("div");
  host.style.cssText = PROBE_HOST_CSS;
  const probes: Array<{ span: HTMLSpanElement; text: string; perFont: Map<string, number> }> = [];

  trimDeferred = true;
  try {
    for (const { spec, texts } of pendingDomWidths.values()) {
      let perFont = domWidthCache.get(spec.key);
      if (perFont === undefined) {
        perFont = new Map();
        domWidthCache.set(spec.key, perFont);
      }
      for (const text of texts) {
        if (perFont.has(text)) continue;
        if (text.length === 0) {
          perFont.set(text, 0);
          noteCachedWidth();
          continue;
        }
        const span = document.createElement("span");
        applyFontSpec(span, spec);
        span.style.display = "block";
        span.style.width = "max-content";
        span.style.whiteSpace = "pre";
        span.textContent = text;
        host.append(span);
        probes.push({ span, text, perFont });
      }
    }
    pendingDomWidths.clear();
    document.body.append(host);
    try {
      // Appending every probe before the first read lets the engine shape and
      // lay them out as one batch rather than forcing a layout per word.
      for (const { span, text, perFont } of probes) {
        perFont.set(text, span.getBoundingClientRect().width);
        noteCachedWidth();
      }
    } finally {
      host.remove();
    }
  } finally {
    trimDeferred = false;
  }
  if (cachedWidths > MAX_CACHED_WIDTHS) trimWidthCaches();
}

/**
 * Run a discovery pass, then resolve all DOM-only measurements together.
 * The callback's results are intentionally disposable: uncached variant
 * widths use canvas estimates during discovery and become exact only after
 * this function returns.
 */
export function collectDomMeasurements<T>(work: () => T): T {
  if (collectingDomWidths) return work();
  collectingDomWidths = true;
  try {
    return work();
  } finally {
    collectingDomWidths = false;
    flushDomWidths();
  }
}

/** Strings looked up through the DOM path, per spec. */
export type DomTexts = Map<FontSpec, Set<string>>;

/** Where `measureExactly` is logging DOM-path lookups, or null. */
let domTextLog: DomTexts | null = null;
/** Set when a lookup during discovery answered with a canvas estimate. */
let servedEstimate = false;

/**
 * Run `work` and return a result built from exact widths only, together with
 * every string it looked up through the DOM path.
 *
 * `work` runs first as a discovery pass. When every DOM-only width it asked
 * for was already cached, nothing in it was estimated and that result is the
 * answer. Otherwise the strings it missed are probed as one batch and `work`
 * runs again against them, so a build costs one pass whenever its widths are
 * known — after a warm-up, or a re-layout under unchanged fonts — and never
 * pays a forced layout per missing string. `work` must be repeatable.
 *
 * Inside an enclosing discovery pass the result is that pass's to discard,
 * so `work` runs once and is returned as it is.
 */
export function measureExactly<T>(work: () => T): { result: T; texts: DomTexts } {
  const outer = domTextLog;
  const texts: DomTexts = new Map();
  domTextLog = texts;
  try {
    if (collectingDomWidths) return { result: work(), texts };
    servedEstimate = false;
    const first = collectDomMeasurements(work);
    if (!servedEstimate) return { result: first, texts };
    texts.clear();
    // Not collecting now: anything still missing resolves on the spot.
    return { result: work(), texts };
  } finally {
    domTextLog = outer;
  }
}

/** Queue every string in `texts` that is not cached, for the enclosing
 * `collectDomMeasurements` to probe in its batch. */
export function queueDomTexts(texts: DomTexts): void {
  for (const [spec, strings] of texts) {
    for (const text of strings) {
      if (cachedDomWidth(text, spec) === undefined) queueDomWidth(text, spec);
    }
  }
}

/** Advance of `text` under `spec` at font-stretch 100%, CSS px. */
export function measureWidth(text: string, spec: FontSpec): number {
  if (!requiresDomMeasurement(spec)) return measureCanvasWidth(text, spec);

  if (domTextLog !== null) {
    let strings = domTextLog.get(spec);
    if (strings === undefined) {
      strings = new Set();
      domTextLog.set(spec, strings);
    }
    strings.add(text);
  }
  const hit = cachedDomWidth(text, spec);
  if (hit !== undefined) return hit;
  queueDomWidth(text, spec);
  if (collectingDomWidths) {
    servedEstimate = true;
    return measureCanvasWidth(text, spec);
  }

  // A correctly integrated paragraph will have discovered this string in a
  // batch. Keep the primitive safe for direct callers and unusual late
  // paths by resolving a cache miss immediately.
  flushDomWidths();
  return cachedDomWidth(text, spec) ?? measureCanvasWidth(text, spec);
}

const bearingCache = new Map<string, Map<string, { l: number; r: number }>>();

/**
 * Source text → what `spec` renders for it. Only the context-free case
 * mappings are ever set on a spec that reaches here (see
 * `supportedTextTransform` in read.ts), so this is the complete mapping.
 *
 * Callers never need this for WIDTH — the probe carries the property and
 * measures source text directly. It exists for the two questions the rendered
 * string does answer: which glyph a protrusion code should be looked up under,
 * and whether the mapping changes LENGTH, which decides whether source offsets
 * still index the glyph run.
 */
export function transformedText(text: string, spec: FontSpec): string {
  return caseTransformedText(text, spec.textTransform, spec.lang);
}

/**
 * Side bearings of `ch`: distance from each edge of the advance box to the
 * glyph's ink (clamped ≥ 0 when ink spills past the box, as with italics).
 * Used to stop protrusion at the ink edge for monospace runs.
 */
export function measureInkBearings(ch: string, spec: FontSpec): { l: number; r: number } {
  let perFont = bearingCache.get(spec.key);
  if (perFont === undefined) {
    perFont = new Map();
    bearingCache.set(spec.key, perFont);
  }
  const hit = perFont.get(ch);
  if (hit !== undefined) return hit;

  const ctx = contextFor(spec);
  // Bearings belong to the glyph that RENDERS, and canvas has no
  // text-transform to apply — so map the character before measuring it.
  // Cached under the source character, which is safe because the transform
  // is part of `spec.key` and so of this cache's per-font bucket.
  const m = ctx.measureText(transformedText(ch, spec));
  // actualBoundingBoxLeft is positive when ink extends LEFT of the origin,
  // so the left bearing (origin → ink) is its negation.
  let bearings = {
    l: Math.max(0, -m.actualBoundingBoxLeft),
    r: Math.max(0, m.width - m.actualBoundingBoxRight),
  };
  if (spec.sizeAdjust !== "none") {
    // Canvas drew the glyph at the nominal size and the run renders it at the
    // adjusted one. Bearings scale with the size exactly as the advance does,
    // so the ratio of the rendered advance to the canvas one rescales them;
    // the letter-spacing both advances carry is not part of the glyph.
    const rendered = measureWidth(ch, spec);
    // Mid-discovery that is only an estimate: answer, but cache nothing.
    if (cachedDomWidth(ch, spec) === undefined) return bearings;
    const tracking = "letterSpacing" in ctx ? spec.letterSpacingPx : 0;
    const glyph = m.width - tracking;
    if (glyph > 0) {
      const scale = (rendered - spec.letterSpacingPx) / glyph;
      bearings = { l: bearings.l * scale, r: Math.max(0, (bearings.r - tracking) * scale + tracking) };
    }
  }
  perFont.set(ch, bearings);
  return bearings;
}

/** True when the font is fixed-pitch (every glyph shares one advance). */
export function isMonospace(spec: FontSpec): boolean {
  return Math.abs(measureWidth("i", spec) - measureWidth("M", spec)) < 0.01;
}

/** Drop cached measurements (call when webfonts finish loading). */
export function clearMeasureCache(): void {
  widthCache.clear();
  domWidthCache.clear();
  cachedWidths = 0;
  pendingDomWidths.clear();
  bearingCache.clear();
  contextSpecs = new WeakMap();
  // These never get their font assigned again, so none resolved before a
  // face loaded is kept past the caches it filled.
  localeContexts.clear();
}
