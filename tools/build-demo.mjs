import { parseAsync } from "@babel/core";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const demo = join(root, "demo");
const dist = join(root, "dist");
const output = join(root, "build", "pages");

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  throw new Error(`build-demo: ${message}`);
}

await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await cp(demo, output, {
  recursive: true,
  // Keep the original variable TTFs as source/test fixtures, but deploy only
  // the much smaller WOFF2 web builds referenced by the demo.
  filter: (source) => extname(source) !== ".ttf",
});

// The page and its scripts link into ../dist/ so they run unbuilt from a
// checkout. Deployed, demo/ is the site root and dist/ sits inside it at
// /dist/, where the same relative specifiers resolve to the same files: a
// URL path cannot climb above the root, so the extra ../ is dropped there.
const indexPath = join(output, "index.html");
let html = await readFile(indexPath, "utf8");

const SCRIPT = /<script\b([^>]*)>([\s\S]*?)<\/script>/g;
const MODULEPRELOAD = /<link\s+rel="modulepreload"\s+href="([^"]+)"\s*\/?>/g;
const SOURCE_MAP = /^\/\/# sourceMappingURL=(\S+)\s*$/gm;
const SITE = "https://site.invalid";

// Every module the code can load: static imports, re-exports and dynamic
// imports. A dynamic import of a computed specifier cannot be followed, so
// it fails the build rather than deploy a page missing what it loads.
/**
 * @param {string} code
 * @param {string} file
 * @returns {Promise<Array<{ specifier: string, dynamic: boolean }>>}
 */
async function moduleSpecifiers(code, file) {
  const ast = await parseAsync(code, { sourceType: "module", configFile: false, babelrc: false });
  if (ast === null) fail(`${relative(root, file)} could not be parsed`);
  /** @type {Array<{ specifier: string, dynamic: boolean }>} */
  const found = [];
  /** @param {unknown} node */
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!isAstNode(node)) return;
    if (
      (node.type === "ImportDeclaration" ||
        node.type === "ExportNamedDeclaration" ||
        node.type === "ExportAllDeclaration") &&
      node.source != null
    ) {
      found.push({ specifier: node.source.value, dynamic: false });
    }
    const dynamic =
      node.type === "ImportExpression"
        ? node.source
        : node.type === "CallExpression" && node.callee.type === "Import"
          ? node.arguments[0]
          : undefined;
    if (dynamic !== undefined) {
      if (dynamic.type !== "StringLiteral")
        fail(`${relative(root, file)} has a dynamic import with a computed specifier`);
      found.push({ specifier: dynamic.value, dynamic: true });
    }
    for (const [key, value] of Object.entries(node)) {
      if (key !== "loc" && !key.endsWith("Comments")) visit(value);
    }
  };
  visit(ast.program);
  return found;
}

/**
 * Any object with a string `type` is walked as a Babel node; the walk visits
 * every property, so it also meets locations, comments and plain values.
 *
 * @param {unknown} value
 * @returns {value is import("@babel/core").types.Node}
 */
function isAstNode(value) {
  // Prettier moves the parentheses of a JSDoc cast after typeof, and moves
  // them again on its next run, so this keeps the usual form by hand.
  // prettier-ignore
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (/** @type {{ type?: unknown }} */ (value)).type === "string"
  );
}

/**
 * Where a checkout file is served once deployed: demo/x at /x, dist/x at
 * /dist/x.
 *
 * @param {string} file
 */
function deployedPath(file) {
  const inDist = file.startsWith(dist + sep);
  const base = inDist ? dist : demo;
  if (!inDist && !file.startsWith(demo + sep))
    fail(`${relative(root, file)} is outside demo/ and dist/`);
  return (inDist ? "/dist/" : "/") + relative(base, file).split(sep).join("/");
}

// Resolves a specifier the way the browser would, both in the checkout and
// on the deployed site, and insists the two name the same file.
/**
 * @param {string} specifier
 * @param {string} fromFile
 */
function moduleFile(specifier, fromFile) {
  const from = relative(root, fromFile);
  if (!/^\.{1,2}\//.test(specifier))
    fail(
      `${from} imports "${specifier}", which only relative paths into demo/ or dist/ can satisfy`,
    );
  const file = fileURLToPath(new URL(specifier, pathToFileURL(fromFile)));
  if (!file.startsWith(dist + sep) && !file.startsWith(demo + sep))
    fail(`${from} imports "${specifier}", outside demo/ and dist/`);
  if (!existsSync(file))
    fail(
      `${from} imports "${specifier}", but ${relative(root, file)} does not exist${file.startsWith(dist + sep) ? "; run npm run build first" : ""}`,
    );
  const deployed = new URL(specifier, SITE + deployedPath(fromFile)).pathname;
  if (deployed !== deployedPath(file))
    fail(
      `${from} imports "${specifier}", which the deployed site would serve from ${deployed} rather than ${deployedPath(file)}`,
    );
  return file;
}

const pageFile = join(demo, "index.html");
/** @type {Array<{ file: string, dynamic: boolean }>} */
const queue = [];
/** @type {Set<string>} */
const linked = new Set();
for (const [, attributes = "", body = ""] of html.matchAll(SCRIPT)) {
  if (!/\btype="module"/.test(attributes)) continue;
  const src = /\bsrc="([^"]+)"/.exec(attributes)?.[1];
  if (src !== undefined) {
    const file = moduleFile(src, pageFile);
    linked.add(file);
    queue.push({ file, dynamic: false });
  } else {
    for (const { specifier, dynamic } of await moduleSpecifiers(body, pageFile)) {
      queue.push({ file: moduleFile(specifier, pageFile), dynamic });
    }
  }
}
for (const [, href = ""] of html.matchAll(MODULEPRELOAD)) {
  const file = moduleFile(href, pageFile);
  linked.add(file);
  queue.push({ file, dynamic: false });
}
if (queue.length === 0) fail("the page loads no modules");

// Each module the page can reach, and whether it is reached by static
// imports alone. Only those are preloaded: a dynamic import is there to
// fetch its module later, or never.
/** @type {Map<string, { code: string, dynamic: boolean }>} */
const reached = new Map();
while (queue.length > 0) {
  const next = queue.shift();
  if (next === undefined) continue;
  const seen = reached.get(next.file);
  if (seen !== undefined) {
    if (seen.dynamic && !next.dynamic) {
      seen.dynamic = false;
      for (const { specifier, dynamic } of await moduleSpecifiers(seen.code, next.file)) {
        if (!dynamic) queue.push({ file: moduleFile(specifier, next.file), dynamic: false });
      }
    }
    continue;
  }
  const code = await readFile(next.file, "utf8");
  reached.set(next.file, { code, dynamic: next.dynamic });
  for (const { specifier, dynamic } of await moduleSpecifiers(code, next.file)) {
    queue.push({ file: moduleFile(specifier, next.file), dynamic: next.dynamic || dynamic });
  }
}

// demo/ was copied whole; dist/ contributes only the modules the page uses.
for (const [file, { code }] of reached) {
  if (!file.startsWith(dist + sep)) continue;
  const target = join(output, "dist", relative(dist, file));
  await mkdir(dirname(target), { recursive: true });
  // Ship each source map the code points at; drop the pointer where the map
  // is missing, so devtools never requests a file the site cannot serve.
  /** @type {Set<string>} */
  const maps = new Set();
  const shipped = code.replace(
    SOURCE_MAP,
    (/** @type {string} */ line, /** @type {string} */ url) => {
      const map = fileURLToPath(new URL(url, pathToFileURL(file)));
      if (!existsSync(map) || !map.startsWith(dist + sep)) return "";
      maps.add(map);
      return line;
    },
  );
  await writeFile(target, shipped);
  for (const map of maps) await cp(map, join(output, "dist", relative(dist, map)));
}

// Preload every module the page imports statically, so the scripts' own
// imports and shared chunks are fetched alongside the entry point instead
// of one level of the graph at a time.
const preloads = [...reached]
  .filter(([file, { dynamic }]) => !dynamic && !linked.has(file))
  // Written as the checkout's page would name them, like the links already
  // there: ../dist/ for the library, ./ for the demo's own scripts.
  .map(
    ([file]) =>
      `<link rel="modulepreload" href="${file.startsWith(dist + sep) ? ".." : "."}${deployedPath(file)}" />`,
  );
const lastPreload = [...html.matchAll(MODULEPRELOAD)].at(-1);
if (lastPreload === undefined)
  fail("the page has no modulepreload link to place the module graph's preloads after");
const insertAt = lastPreload.index + lastPreload[0].length;
html =
  html.slice(0, insertAt) + preloads.map((link) => "\n" + link).join("") + html.slice(insertAt);
await writeFile(indexPath, html);

// Stylesheets are inlined, because a linked one costs a round trip before
// the first paint and the page's own sheets are small. A relative url()
// is rebased from the sheet's directory onto the page's.
const STYLESHEET = /<link\s+rel="stylesheet"\s+href="([^"]+)"\s*\/?>/g;
/** @type {string[]} */
const inlined = [];
for (const [link, href = ""] of [...html.matchAll(STYLESHEET)]) {
  if (!/^\.\//.test(href))
    fail(`the page links the stylesheet "${href}"; only ./ paths inside demo/ are inlined`);
  const sheet = fileURLToPath(new URL(href, pathToFileURL(pageFile)));
  if (!sheet.startsWith(demo + sep) || !existsSync(sheet))
    fail(`the page links the stylesheet "${href}", which is not a file in demo/`);
  const sheetUrl = SITE + deployedPath(sheet);
  const css = (await readFile(sheet, "utf8")).replace(
    /url\("([^"]+)"\)/g,
    (/** @type {string} */ _, /** @type {string} */ ref) => {
      if (!/^\.{1,2}\//.test(ref))
        fail(
          `${relative(root, sheet)} refers to url("${ref}"); only relative paths can be rebased`,
        );
      const target = new URL(ref, sheetUrl).pathname;
      if (!existsSync(join(output, target)))
        fail(
          `${relative(root, sheet)} refers to url("${ref}"), which the deployed site would not serve`,
        );
      return `url(".${target}")`;
    },
  );
  if (/@import\b/.test(css))
    fail(`${relative(root, sheet)} uses @import, which inlining would not follow`);
  html = html.replace(link, () => `<style>\n${css}</style>`);
  await rm(join(output, relative(demo, sheet)));
  inlined.push(deployedPath(sheet));
}
await writeFile(indexPath, html);

// Inline scripts run under the Content-Security-Policy by hash, computed
// from the page exactly as deployed.
const hashes = [...html.matchAll(SCRIPT)]
  .filter(([, attributes = ""]) => !/\bsrc=/.test(attributes))
  .map(
    ([, , body = ""]) => `'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`,
  );
const headersPath = join(output, "_headers");
const headers = await readFile(headersPath, "utf8");
const PLACEHOLDER = "'inline-script-hashes'";
if (headers.split(PLACEHOLDER).length !== 2)
  fail(`_headers must name ${PLACEHOLDER} exactly once in its Content-Security-Policy`);
await writeFile(headersPath, headers.replace(PLACEHOLDER, hashes.join(" ")));

console.log(`Cloudflare Pages demo built at ${output}`);
console.log(
  `  modules: ${[...reached].map(([file, { dynamic }]) => deployedPath(file) + (dynamic ? " (on demand)" : "")).join(", ")}`,
);
console.log(`  stylesheets inlined: ${inlined.join(", ")}`);
console.log(`  inline scripts hashed: ${hashes.length}`);
