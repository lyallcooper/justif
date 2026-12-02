/**
 * Brings every list of hyphenation languages in line with
 * src/hyphenation/manifest.ts: the `./hyphenate/<id>` entries of package.json
 * `exports`, and src/hyphenation/tags.generated.ts, the drop-in's table of
 * which module hyphenates which BCP 47 tag. tsup.config.ts reads the manifest
 * itself. tools/gen-hyphenation.mjs runs this after writing pattern modules.
 *
 * Usage: node tools/sync-languages.mjs [--check]
 *
 * `--check` changes nothing; it reports every disagreement between the
 * manifest and the files derived from it, including a manifest entry without
 * a module in src/hyphenation/ and a module without an entry, and fails if
 * there is any.
 *
 * Needs a Node that runs TypeScript files directly (22.18 or later), since
 * the manifest is one.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LANGUAGES } from "../src/hyphenation/manifest.ts";

/** @typedef {import("../src/hyphenation/manifest.ts").Language} Language */

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PACKAGE_JSON = join(ROOT, "package.json");
const HYPHENATION = join(ROOT, "src", "hyphenation");
export const TAGS_FILE = join(HYPHENATION, "tags.generated.ts");

/** Modules in src/hyphenation/ that are not languages. */
export const SUPPORT_MODULES = ["liang.ts", "manifest.ts", "tags.generated.ts"];

/** The one export of `justif/hyphenate/` that is not a language. */
const ENGINE_EXPORT = "./hyphenate/liang";

/**
 * The name a language module exports its hyphenator under: "en-gb" gives
 * "hyphenateEnGB", a two-letter region in capitals.
 *
 * @param {string} id
 */
export function exportName(id) {
  const [language = "", ...rest] = id.split("-");
  const parts = rest.map((part) =>
    part.length === 2 ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1),
  );
  return "hyphenate" + language.charAt(0).toUpperCase() + language.slice(1) + parts.join("");
}

/**
 * Everything wrong with the manifest itself.
 *
 * @param {readonly Language[]} languages
 * @returns {string[]}
 */
export function manifestProblems(languages) {
  /** @type {string[]} */
  const problems = [];
  const ids = languages.map((language) => language.id);
  if (ids.join() !== [...ids].sort().join()) problems.push("entries are not in id order");
  if (new Set(ids).size !== ids.length) problems.push("an id is listed twice");
  /**
   * Per primary subtag: the entry that is its default, if any, and the entry
   * each of its regions goes to.
   *
   * @type {Map<string, { fallback: string | null, regions: Map<string, string> }>}
   */
  const claims = new Map();
  for (const { id, name, source, subtags, regions, samples } of languages) {
    // Language and region subtags: the ids double as module file names, so
    // nothing else (such as "liang" or "manifest") can pass for one.
    if (!/^[a-z]{2,3}(?:-[a-z]{2}|-\d{3})?$/.test(id)) problems.push(`${id}: not a language id`);
    if (name.trim() === "") problems.push(`${id}: no name`);
    if (source.kind === "hyph-utf8" && !/^hyph-[a-z0-9-]+$/.test(source.file)) {
      problems.push(`${id}: ${source.file} is not a hyph-utf8 pattern file name`);
    }
    if (subtags.length === 0) problems.push(`${id}: no subtags`);
    for (const subtag of subtags) {
      if (!/^[a-z]{2,3}$/.test(subtag))
        problems.push(`${id}: ${subtag} is not a primary language subtag`);
      const claim = claims.get(subtag) ?? { fallback: null, regions: new Map() };
      claims.set(subtag, claim);
      if (regions === undefined) {
        if (claim.fallback !== null)
          problems.push(`${subtag} is the default of both ${claim.fallback} and ${id}`);
        claim.fallback = id;
        continue;
      }
      if (regions.length === 0) problems.push(`${id}: an empty regions list; leave it out instead`);
      for (const region of regions) {
        if (!/^(?:[a-z]{2}|\d{3})$/.test(region))
          problems.push(`${id}: ${region} is not a region subtag`);
        const other = claim.regions.get(region);
        if (other !== undefined)
          problems.push(`${subtag}-${region} goes to both ${other} and ${id}`);
        claim.regions.set(region, id);
      }
    }
    if (!samples.some((sample) => sample.includes("-")))
      problems.push(`${id}: no sample with a break`);
    for (const sample of samples) {
      if (sample !== sample.toLowerCase() || sample.split("-").includes("")) {
        problems.push(
          `${id}: "${sample}" is not a lowercase word with single hyphens between parts`,
        );
      }
    }
  }
  return problems;
}

/**
 * The package.json `exports` map with its language entries replaced by the
 * manifest's: one block, in manifest order, right after the pattern engine's
 * own entry. Every other entry keeps its place, so anything under
 * `./hyphenate/` that is not a language must be the engine.
 *
 * @param {Record<string, unknown>} exports
 * @param {readonly Language[]} languages
 * @returns {Record<string, unknown>}
 */
export function syncedExports(exports, languages) {
  if (!(ENGINE_EXPORT in exports)) throw new Error(`package.json exports has no ${ENGINE_EXPORT}`);
  /** @type {Record<string, unknown>} */
  const synced = {};
  for (const [subpath, target] of Object.entries(exports)) {
    if (subpath.startsWith("./hyphenate/") && subpath !== ENGINE_EXPORT) continue;
    synced[subpath] = target;
    if (subpath !== ENGINE_EXPORT) continue;
    for (const { id } of languages) {
      synced[`./hyphenate/${id}`] = {
        types: `./dist/hyphenate/${id}.d.ts`,
        default: `./dist/hyphenate/${id}.js`,
      };
    }
  }
  return synced;
}

/**
 * The source of tags.generated.ts.
 *
 * @param {readonly Language[]} languages
 */
export function tagsSource(languages) {
  /** @type {Array<[string, string]>} */
  const bySubtag = [];
  /** @type {Map<string, Array<[string, string]>>} */
  const byRegion = new Map();
  for (const { id, subtags, regions } of languages) {
    for (const subtag of subtags) {
      if (regions === undefined) {
        bySubtag.push([subtag, id]);
        continue;
      }
      const table = byRegion.get(subtag) ?? [];
      byRegion.set(subtag, table);
      for (const region of regions) table.push([region, id]);
    }
  }
  /** @param {Array<[string, string]>} pairs */
  const entries = (pairs) =>
    pairs
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, value]) => `[${JSON.stringify(key)}, ${JSON.stringify(value)}]`);
  const regional = [...byRegion]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(
      ([subtag, pairs]) =>
        `  [\n    ${JSON.stringify(subtag)},\n    new Map([\n${entries(pairs)
          .map((entry) => `      ${entry},\n`)
          .join("")}    ]),\n  ],\n`,
    )
    .join("");
  return `// Generated from manifest.ts by tools/sync-languages.mjs. Do not edit;
// change the manifest and run \`npm run sync:languages\`.
//
// The drop-in's routing from a paragraph's language to a bundled module,
// reduced to two lookup tables so that dist/auto.js carries these rather than
// the whole manifest.

/** Primary language subtag to module id, where no regional entry applies. */
export const MODULE_BY_SUBTAG: ReadonlyMap<string, string> = new Map([
${entries(bySubtag)
  .map((entry) => `  ${entry},\n`)
  .join("")}]);

/** Primary language subtag to region subtag to module id. */
export const MODULE_BY_REGION: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
${regional}]);
`;
}

/**
 * Language modules in a src/hyphenation/ listing that the manifest lacks,
 * and manifest entries the listing lacks.
 *
 * @param {readonly string[]} files
 * @param {readonly Language[]} languages
 */
export function moduleFileProblems(files, languages) {
  const modules = new Set(
    files
      .filter((file) => file.endsWith(".ts") && !SUPPORT_MODULES.includes(file))
      .map((file) => file.slice(0, -".ts".length)),
  );
  const ids = new Set(languages.map((language) => language.id));
  return [
    ...[...ids].filter((id) => !modules.has(id)).map((id) => `src/hyphenation/${id}.ts is missing`),
    ...[...modules]
      .filter((id) => !ids.has(id))
      .map((id) => `src/hyphenation/${id}.ts has no manifest entry`),
  ];
}

/**
 * The fields of package.json this script and its tests read; the rest is
 * carried through untouched.
 *
 * @typedef {{
 *   exports: Record<string, unknown>,
 *   typesVersions?: Record<string, Record<string, string[]>>,
 * } & Record<string, unknown>} PackageJson
 */

/**
 * package.json as written, and parsed.
 *
 * @returns {{ text: string, json: PackageJson }}
 */
export function readPackageJson() {
  const text = readFileSync(PACKAGE_JSON, "utf8");
  return { text, json: JSON.parse(text) };
}

/**
 * Checks every derived list against the manifest, or (with `write`) rewrites
 * the ones this script owns first. Returns what is still wrong.
 *
 * @param {{ write: boolean }} options
 */
export function syncLanguages({ write }) {
  const problems = manifestProblems(LANGUAGES);
  if (problems.length > 0) return problems.map((problem) => `manifest: ${problem}`);

  const { text: packageText, json: packageJson } = readPackageJson();
  packageJson.exports = syncedExports(packageJson.exports, LANGUAGES);
  const packageSynced = JSON.stringify(packageJson, null, 2) + "\n";
  if (packageSynced !== packageText) {
    if (write) writeFileSync(PACKAGE_JSON, packageSynced);
    else problems.push("package.json exports do not match the manifest");
  }

  const tags = tagsSource(LANGUAGES);
  let tagsText = "";
  try {
    tagsText = readFileSync(TAGS_FILE, "utf8");
  } catch {
    // Missing: written below, or reported as stale.
  }
  if (tags !== tagsText) {
    if (write) writeFileSync(TAGS_FILE, tags);
    else problems.push("src/hyphenation/tags.generated.ts does not match the manifest");
  }

  problems.push(...moduleFileProblems(readdirSync(HYPHENATION), LANGUAGES));
  return problems;
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  if (args.some((argument) => argument !== "--check")) {
    console.error("Usage: node tools/sync-languages.mjs [--check]");
    process.exitCode = 1;
  } else {
    const check = args.includes("--check");
    const problems = syncLanguages({ write: !check });
    for (const problem of problems) console.error(problem);
    if (problems.length > 0) {
      if (check)
        console.error(
          "Run `npm run sync:languages` (or `npm run gen:hyphenation` for new patterns).",
        );
      process.exitCode = 1;
    } else {
      console.log(
        `${LANGUAGES.length} hyphenation languages; package.json and tags.generated.ts match the manifest`,
      );
    }
  }
}
