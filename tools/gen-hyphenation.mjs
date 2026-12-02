/**
 * Generates src/hyphenation/<lang>.ts modules from CTAN's hyph-utf8
 * pattern collection (fetched from the hyphenation/tex-hyphen repo).
 *
 * Each generated module carries the source file's own license header —
 * pattern data is NOT relicensed under this package's MIT; it ships under
 * its original terms (all bundled languages use permissive licenses).
 * Languages whose header declares a copyleft-only license are refused.
 *
 * Usage: node tools/gen-hyphenation.mjs
 */
import { mkdir, writeFile } from "node:fs/promises";

const BASE =
  "https://raw.githubusercontent.com/hyphenation/tex-hyphen/master/hyph-utf8/tex/generic/hyph-utf8/patterns/tex/";

/**
 * Web-relevant languages, each generated only if its licence passes the
 * gate below. Czech and Romanian stay listed so the gate keeps reporting on
 * them, but neither ships: hyph-cs.tex is GPL-only and hyph-ro.tex states
 * no licence, so both are refused (`SKIP`) on every run. en-us is not
 * generated here: src/hyphenation/en-us.ts carries Knuth's frozen hyphen.tex
 * (not part of hyph-utf8), packed the same way as these.
 *
 * `locale` is set only for a language that lowercases differently from
 * Unicode's default (Turkish has dotless and dotted i); its module passes it
 * to createHyphenator, which folds words with that language's rules.
 */
const LANGS = [
  { id: "ca", file: "hyph-ca", name: "Catalan" },
  { id: "cs", file: "hyph-cs", name: "Czech" }, // refused: GPL only
  { id: "da", file: "hyph-da", name: "Danish" },
  { id: "de", file: "hyph-de-1996", name: "German (reformed orthography)" },
  { id: "el", file: "hyph-el-monoton", name: "Greek (monotonic)" },
  { id: "en-gb", file: "hyph-en-gb", name: "British English" },
  { id: "es", file: "hyph-es", name: "Spanish" },
  { id: "fi", file: "hyph-fi", name: "Finnish" },
  { id: "fr", file: "hyph-fr", name: "French" },
  { id: "hr", file: "hyph-hr", name: "Croatian" },
  { id: "hu", file: "hyph-hu", name: "Hungarian" },
  { id: "it", file: "hyph-it", name: "Italian" },
  { id: "nb", file: "hyph-nb", name: "Norwegian Bokmål" },
  { id: "nl", file: "hyph-nl", name: "Dutch" },
  { id: "nn", file: "hyph-nn", name: "Norwegian Nynorsk" },
  { id: "pl", file: "hyph-pl", name: "Polish" },
  { id: "pt", file: "hyph-pt", name: "Portuguese" },
  { id: "ro", file: "hyph-ro", name: "Romanian" }, // refused: no licence stated
  { id: "ru", file: "hyph-ru", name: "Russian" },
  { id: "sk", file: "hyph-sk", name: "Slovak" },
  { id: "sl", file: "hyph-sl", name: "Slovenian" },
  { id: "sv", file: "hyph-sv", name: "Swedish" },
  { id: "tr", file: "hyph-tr", name: "Turkish", locale: "tr" },
  { id: "uk", file: "hyph-uk", name: "Ukrainian" },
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
 * The export-name suffix for a language id: "en-gb" becomes "EnGB".
 *
 * @param {string} id
 */
const camel = (id) =>
  id
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + (part === "gb" || part === "us" ? part.slice(1).toUpperCase() : part.slice(1)))
    .join("");

await mkdir("src/hyphenation", { recursive: true });
const generated = [];
/** Languages that delegate to a shared patterns file (nb/nn -> hyph-no)
 * become re-exports of the first module generated from that file. */
/** @type {Map<string, (typeof LANGS)[number]>} */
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
export { hyphenate${camel(shared.id)} as hyphenate${camel(lang.id)} } from "./${shared.id}.js";
`;
    await writeFile(`src/hyphenation/${lang.id}.ts`, src);
    generated.push({ ...lang, sharedWith: shared.id });
    console.log(`${lang.id}: re-export of ${shared.id} (${sourceKey}.tex)`);
    continue;
  }
  if (inputFile !== undefined) {
    tex = await fetchText(inputFile);
    body = stripComments(tex);
    header += "\n\n(patterns shared via " + inputFile + ".tex:)\n\n" + headerOf(tex);
  }

  // The licence: block runs until the next top-level header key. Files can
  // be multi-licensed ("available under any of these licences") — we may
  // redistribute under ANY listed grant, so test all of them, plus the
  // free-text all-permissive grants some files use.
  const licBlock =
    /licen[cs]e:\s*\n((?:[ \t-].*\n?)*)/i.exec(header)?.[1] ?? "";
  const names = [...licBlock.matchAll(/name:\s*([^\n]+)/g)].map((m) => (m[1] ?? "").trim());
  const licence = names.join(" / ") || licBlock.trim().split("\n")[0] || "unstated";
  const allPermissive =
    names.some((n) => PERMISSIVE.test(n)) ||
    /freely distributed|permitted in any medium|public domain|unlimited copying/i.test(licBlock);
  if (!allPermissive) {
    console.log(`SKIP ${lang.id}: licence "${licence}" not on the permissive list`);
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
export const hyphenate${camel(lang.id)}: (word: string) => string[] = createHyphenator({
  packed,
  exceptions,
  leftmin: ${leftmin},
  rightmin: ${rightmin},
${lang.locale === undefined ? "" : `  locale: ${JSON.stringify(lang.locale)},\n`}});
`;
  await writeFile(`src/hyphenation/${lang.id}.ts`, src);
  bySource.set(sourceKey, lang);
  generated.push({ ...lang, leftmin, rightmin, patterns: patterns.length, exceptions: exceptions.length, licence, kb: Math.round(src.length / 1024) });
  console.log(
    `${lang.id}: ${patterns.length} patterns, ${exceptions.length} exceptions, mins ${leftmin}/${rightmin}, ${licence}, ${Math.round(src.length / 1024)} KB`,
  );
}
console.log(`\n${generated.length}/${LANGS.length} generated`);
