/**
 * Generates src/hyphenation/<id>.ts for every hyph-utf8 entry in
 * src/hyphenation/manifest.ts, from CTAN's hyph-utf8 pattern collection
 * (fetched from the hyphenation/tex-hyphen repo), then runs
 * tools/sync-languages.mjs so that package.json and the drop-in's tag table
 * follow the manifest too.
 *
 * Each generated module carries the source file's own license header:
 * pattern data is NOT relicensed under this package's MIT; it ships under
 * its original terms (all bundled languages use permissive licenses). A
 * manifest entry whose header declares no licence on the permissive list
 * below is an error, and its module is not written.
 *
 * Usage: npm run gen:hyphenation (node tools/gen-hyphenation.mjs)
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LANGUAGES } from "../src/hyphenation/manifest.ts";
import { exportName, syncLanguages } from "./sync-languages.mjs";

const BASE =
  "https://raw.githubusercontent.com/hyphenation/tex-hyphen/master/hyph-utf8/tex/generic/hyph-utf8/patterns/tex/";

const OUT = join(dirname(dirname(fileURLToPath(import.meta.url))), "src", "hyphenation");

/**
 * A language to generate: the manifest's hyph-utf8 entries, flattened.
 *
 * @typedef {{ id: string, name: string, file: string, locale?: string }} Candidate
 */

/** @type {Candidate[]} */
const LANGS = LANGUAGES.flatMap(({ id, name, source }) =>
  source.kind === "hyph-utf8"
    ? [
        {
          id,
          name,
          file: source.file,
          ...(source.locale === undefined ? {} : { locale: source.locale }),
        },
      ]
    : [],
);

/**
 * Web-relevant languages that the licence gate refuses, and so are not in the
 * manifest: hyph-cs.tex is GPL-only and hyph-ro.tex states no licence. They
 * are fetched and checked on every run but never written, so that a run
 * reports it if either is ever relicensed.
 *
 * @type {Candidate[]}
 */
const REFUSED = [
  { id: "cs", file: "hyph-cs", name: "Czech" },
  { id: "ro", file: "hyph-ro", name: "Romanian" },
];

/** Licenses we can redistribute inside an MIT package (with the original
 * notice preserved). Dual licenses qualify if ANY grant is on this list. */
const PERMISSIVE = /\b(mit|bsd|mpl|lppl|apache|public.?domain|unlimited|wtfpl|cc0|isc|x11)\b/i;

/** @param {string} name */
const fetchText = async (name) => {
  const res = await fetch(BASE + name + ".tex");
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return res.text();
};

/**
 * The header is YAML-ish inside % comments; return its plain text.
 *
 * @param {string} tex
 */
const headerOf = (tex) => {
  /** @type {string[]} */
  const lines = [];
  for (const line of tex.split("\n")) {
    if (!line.startsWith("%")) break;
    lines.push(line.replace(/^%\s?/, ""));
  }
  return lines.join("\n");
};

/**
 * The contents of `command{...}`, or null if the command is absent.
 *
 * @param {string} tex
 * @param {string} command
 */
const braceBlock = (tex, command) => {
  const start = tex.indexOf(command + "{");
  if (start === -1) return null;
  let i = start + command.length + 1;
  let depth = 1;
  let out = "";
  for (; i < tex.length && depth > 0; i++) {
    const ch = tex[i];
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    if (depth > 0) out += ch;
  }
  return out;
};

/**
 * Drops TeX comments: from an unescaped `%` to the end of its line.
 *
 * @param {string} s
 */
const stripComments = (s) =>
  s
    .split("\n")
    .map((l) => l.replace(/(?<!\\)%.*$/, ""))
    .join("\n");

/**
 * Sort the patterns and front-code them against their predecessor: each token
 * is one character holding the shared-prefix length (as "0" + n, capped at 31
 * to stay inside a printable run) followed by the rest of the pattern. Sorted
 * neighbours share long prefixes, so this cuts the compressed size of the
 * pattern data by roughly a third. `createHyphenator` reads it as `packed`.
 *
 * @param {string[]} patterns
 */
const packPatterns = (patterns) => {
  /** @type {string[]} */
  const tokens = [];
  let previous = "";
  for (const pattern of [...patterns].sort()) {
    const limit = Math.min(31, previous.length, pattern.length);
    let shared = 0;
    while (shared < limit && previous.charCodeAt(shared) === pattern.charCodeAt(shared)) shared++;
    tokens.push(String.fromCharCode(48 + shared) + pattern.slice(shared));
    previous = pattern;
  }
  return tokens.join(" ");
};

/**
 * The licence a pattern file's header grants, and whether it is one we may
 * redistribute. The licence: block runs until the next top-level header key.
 * Files can be multi-licensed ("available under any of these licences"):
 * we may redistribute under ANY listed grant, so test all of them, plus the
 * free-text all-permissive grants some files use.
 *
 * @param {string} header
 */
const licenceOf = (header) => {
  const licBlock = /licen[cs]e:\s*\n((?:[ \t-].*\n?)*)/i.exec(header)?.[1] ?? "";
  const names = [...licBlock.matchAll(/name:\s*([^\n]+)/g)].map((m) => (m[1] ?? "").trim());
  const licence = names.join(" / ") || licBlock.trim().split("\n")[0] || "unstated";
  const permissive =
    names.some((n) => PERMISSIVE.test(n)) ||
    /freely distributed|permitted in any medium|public domain|unlimited copying/i.test(licBlock);
  return { licence, permissive };
};

for (const lang of REFUSED) {
  const { licence, permissive } = licenceOf(headerOf(await fetchText(lang.file)));
  console.log(
    permissive
      ? `${lang.id}: ${lang.file}.tex now grants "${licence}", which passes the licence gate; review it and add ${lang.id} to the manifest to ship it`
      : `SKIP ${lang.id}: licence "${licence}" not on the permissive list`,
  );
}

await mkdir(OUT, { recursive: true });
/** @type {string[]} */
const refused = [];
let written = 0;
/** Languages that delegate to a shared patterns file (nb/nn -> hyph-no)
 * become re-exports of the first module generated from that file, so the
 * manifest must list the one that holds the data first (it is in id order). */
/** @type {Map<string, Candidate>} */
const bySource = new Map();
for (const lang of LANGS) {
  let tex = await fetchText(lang.file);
  // Everything but the header is read with comments removed first, so a
  // commented-out `\input` is not followed and a brace inside a comment
  // cannot unbalance the block extraction below.
  let body = stripComments(tex);
  // Some files delegate to a shared one (e.g. hyph-nb -> hyph-no).
  const inputFile = /\\input\s+(hyph-[a-z-]+)\.tex/.exec(body)?.[1];
  let header = headerOf(tex);
  const sourceKey = inputFile ?? lang.file;
  const shared = bySource.get(sourceKey);
  if (shared !== undefined) {
    const src = `/**
 * ${lang.name} hyphenation patterns — identical data to ${shared.name}
 * (both are generated from CTAN hyph-utf8's ${sourceKey}.tex); this module
 * re-exports it under the ${lang.id} name. See ${shared.id}.ts for the
 * pattern data and its license.
 */
export { ${exportName(shared.id)} as ${exportName(lang.id)} } from "./${shared.id}.js";
`;
    await writeFile(join(OUT, `${lang.id}.ts`), src);
    written++;
    console.log(`${lang.id}: re-export of ${shared.id} (${sourceKey}.tex)`);
    continue;
  }
  if (inputFile !== undefined) {
    tex = await fetchText(inputFile);
    body = stripComments(tex);
    header += "\n\n(patterns shared via " + inputFile + ".tex:)\n\n" + headerOf(tex);
  }

  const { licence, permissive } = licenceOf(header);
  if (!permissive) {
    refused.push(
      `${lang.id}: licence "${licence}" is not on the permissive list; remove it from the manifest`,
    );
    continue;
  }
  const minsBlock = /typesetting:\s*\n\s*left:\s*(\d+)\s*\n\s*right:\s*(\d+)/.exec(header);
  if (minsBlock === null) throw new Error(`${lang.id}: no typesetting hyphenmins in header`);
  const [leftmin, rightmin] = [Number(minsBlock[1]), Number(minsBlock[2])];
  // The file's own top-level `version:` key. Nested keys, such as a
  // licence's `version: 1`, are indented and must not match.
  const version = /^version:\s*([^\n]+)/m.exec(header)?.[1]?.trim() ?? "unknown";

  const patterns = (braceBlock(body, "\\patterns") ?? "").split(/\s+/).filter(Boolean);
  if (patterns.length < 50) throw new Error(`${lang.id}: only ${patterns.length} patterns`);
  const exceptionsRaw = braceBlock(body, "\\hyphenation");
  const exceptions = exceptionsRaw === null ? [] : exceptionsRaw.split(/\s+/).filter(Boolean);

  const doc = header
    .split("\n")
    .map((l) => " * " + l)
    .join("\n");
  const src = `/**
 * ${lang.name} hyphenation patterns, generated from CTAN hyph-utf8
 * (${lang.file}.tex, version ${version}) by tools/gen-hyphenation.mjs.
 * DO NOT EDIT — regenerate instead.
 *
 * The pattern data below is NOT covered by this package's MIT license;
 * it is redistributed under its original terms, reproduced here:
 *
${doc}
 */
import { createHyphenator } from "./liang.js";

/** The patterns, sorted and front-coded; see \`packed\` in liang.ts. */
const packed =
  ${JSON.stringify(packPatterns(patterns))};

const exceptions = ${JSON.stringify(exceptions.join(" "))};

/** \`hyphenate\` function for ${lang.name} (leftmin ${leftmin}, rightmin ${rightmin}),
 * for the \`hyphenate\` option of justify(). Compiles lazily on first use. */
export const ${exportName(lang.id)}: (word: string) => string[] = createHyphenator({
  packed,
  exceptions,
  leftmin: ${leftmin},
  rightmin: ${rightmin},
${lang.locale === undefined ? "" : `  locale: ${JSON.stringify(lang.locale)},\n`}});
`;
  await writeFile(join(OUT, `${lang.id}.ts`), src);
  bySource.set(sourceKey, lang);
  written++;
  console.log(
    `${lang.id}: ${patterns.length} patterns, ${exceptions.length} exceptions, mins ${leftmin}/${rightmin}, ${licence}, ${Math.round(src.length / 1024)} KB`,
  );
}
console.log(`\n${written}/${LANGS.length} generated`);

const problems = [...refused, ...syncLanguages({ write: true })];
for (const problem of problems) console.error(problem);
if (problems.length > 0) process.exitCode = 1;
