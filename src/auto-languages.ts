/**
 * Which hyphenation patterns a paragraph's language wants, and how to get them.
 *
 * Three answers, and the difference between them is what decides whether a
 * group can be enhanced synchronously. American or generic English and
 * unlabeled content use the inlined en-US patterns and cost no request;
 * another bundled language (British English included) costs one dynamic import
 * of a sibling file; a language justif does not bundle, or one declared
 * unknown, gets no hyphenation at all, because wrong-language hyphenation is
 * worse than none.
 *
 * Only `auto.ts` imports this; it is bundled into the drop-in rather than
 * shipped as its own file.
 */

import { hyphenateEnUS } from "./hyphenation/en-us.js";

/** A word splitter, in the shape `justify()`'s `hyphenate` option takes. */
export type Hyphenate = (word: string) => string[];

/** Languages with a bundled pattern module (dist/hyphenate/<id>.js). */
const BUNDLED = new Set([
  "ca", "da", "de", "el", "es", "fi", "fr", "hr", "hu", "it",
  "nb", "nl", "nn", "pl", "pt", "ru", "sk", "sl", "sv", "tr", "uk",
]);

/**
 * Regions whose English follows British rather than American spelling and
 * word division, and so gets the en-GB patterns: the United Kingdom (and the
 * common non-standard `UK`), Ireland, and the Commonwealth countries with an
 * English publishing tradition of their own that follows British practice,
 * plus CLDR's International (001) and European (150) English. Canada is
 * absent on purpose: its spelling is mixed and its word division American.
 * Any region not listed, or none, keeps the American default.
 */
const BRITISH_REGIONS = new Set([
  "gb", "uk", "ie", "au", "nz", "in", "za", "sg", "hk", "mt", "pk", "ng", "ke",
  "001", "150",
]);

/**
 * A tag's region subtag, if it has one: the first subtag after the language
 * that is two letters or three digits, reached only past three-letter
 * extended-language and four-letter script subtags. Anything else — a
 * variant, an extension, private use — means the tag has no region, since
 * the region would have come first.
 */
function regionOf(subtags: readonly string[]): string | undefined {
  for (const subtag of subtags.slice(1)) {
    if (/^(?:[a-z]{2}|\d{3})$/.test(subtag)) return subtag;
    if (!/^[a-z]{3,4}$/.test(subtag)) return undefined;
  }
  return undefined;
}

/**
 * BCP 47 tag → bundled module id. "en-us" means the inlined en-US
 * hyphenator; null means hyphenation off (unbundled or unknown language).
 *
 * `lang` is the nearest `lang` attribute's value, or null where no element
 * carries one. The two are different answers: unlabeled content defaults to
 * American English, the pragmatic drop-in choice, while an explicitly empty
 * value is HTML's way of saying the language is unknown, which no patterns
 * fit.
 */
export function moduleFor(lang: string | null): string | null {
  if (lang === null) return "en-us";
  const subtags = lang.trim().toLowerCase().split(/[-_]/);
  const primary = subtags[0]!;
  if (primary === "") return null;
  if (primary === "en") {
    const region = regionOf(subtags);
    return region !== undefined && BRITISH_REGIONS.has(region) ? "en-gb" : "en-us";
  }
  if (primary === "no") return "nb"; // plain "no" → Bokmål patterns
  return BUNDLED.has(primary) ? primary : null;
}

/** How a group gets its hyphenator — and whether it has to wait for one. */
export interface Hyphenation {
  /** What to enhance with right now: the inlined en-US hyphenator, or
   * undefined for a language with no bundled patterns (spacing only).
   * Present, possibly undefined, exactly when `load` is absent. */
  hyphenate?: Hyphenate;
  /** Present only for a bundled pattern module, which nothing — not even a
   * render-blocking script tag — can supply without a fetch. Resolves
   * undefined if the load fails, which is spacing only. */
  load?: () => Promise<Hyphenate | undefined>;
}

/** `debug` reports a pattern module that fails to load, which otherwise falls
 * back to spacing only without a word. */
export function hyphenationFor(id: string | null, debug = false): Hyphenation {
  if (id === null) return {};
  if (id === "en-us") return { hyphenate: hyphenateEnUS };
  return { load: () => loadPatterns(id, debug) };
}

async function tryImport(specifier: string, debug: boolean): Promise<Hyphenate | undefined> {
  try {
    const m = (await import(specifier)) as Record<string, Hyphenate>;
    // Each language module has exactly one export: its hyphenate function.
    return Object.values(m)[0];
  } catch (error) {
    if (debug) {
      console.warn(
        `justif: could not load hyphenation patterns from ${specifier}; justifying with spacing only`,
        error,
      );
    }
    return undefined;
  }
}

async function loadPatterns(id: string, debug: boolean): Promise<Hyphenate | undefined> {
  // Resolved relative to the DROP-IN BUNDLE this file is compiled into —
  // dist/auto.js, so dist/hyphenate/<id>.js — present wherever the whole
  // package is served (npm CDNs, node_modules). The specifier is built as a
  // plain variable so bundlers (esbuild included) keep the import dynamic
  // instead of trying to glob-resolve it.
  // Bare package CDN URLs (https://cdn.jsdelivr.net/npm/justif) serve this
  // module in place WITHOUT redirecting to its file path, so a sibling-
  // relative import would resolve a directory too high (/npm/hyphenate/…).
  // There the module's own URL *is* the package root — checked FIRST (by
  // the URL not looking like a .js file) so the common case never logs a
  // 404 in the adopter's console.
  const base = import.meta.url.replace(/[?#].*$/, "");
  if (!/\.[cm]?js$/.test(base)) {
    return tryImport(base + "/dist/hyphenate/" + id + ".js", debug);
  }
  return tryImport("./hyphenate/" + id + ".js", debug); // undefined → spacing only
}
