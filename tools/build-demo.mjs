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

// The page links into ../dist/ so it runs unbuilt from a checkout. Deployed,
// the page sits at the site root, where the same specifiers resolve to /dist/.
const indexPath = join(output, "index.html");
let html = await readFile(indexPath, "utf8");

const SCRIPT = /<script\b([^>]*)>([\s\S]*?)<\/script>/g;
const MODULEPRELOAD = /<link\s+rel="modulepreload"\s+href="([^"]+)"\s*\/?>/g;
const SOURCE_MAP = /^\/\/# sourceMappingURL=(\S+)\s*$/gm;

// Every module the code can load: static imports, re-exports and dynamic
// imports. A dynamic import of a computed specifier cannot be followed, so
// it fails the build rather than deploy a page missing what it loads.
/**
 * @param {string} code
 * @param {string} file
 * @returns {Promise<string[]>}
 */
async function moduleSpecifiers(code, file) {
  const ast = await parseAsync(code, { sourceType: "module", configFile: false, babelrc: false });
  if (ast === null) fail(`${relative(root, file)} could not be parsed`);
  /** @type {string[]} */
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
      found.push(node.source.value);
    }
    const dynamic =
      node.type === "ImportExpression" ? node.source
      : node.type === "CallExpression" && node.callee.type === "Import" ? node.arguments[0]
      : undefined;
    if (dynamic !== undefined) {
      if (dynamic.type !== "StringLiteral") fail(`${relative(root, file)} has a dynamic import with a computed specifier`);
      found.push(dynamic.value);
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
  return value !== null && typeof value === "object" && typeof (/** @type {{ type?: unknown }} */ (value)).type === "string";
}

// Resolves a specifier the way the browser would and maps it into dist/.
/**
 * @param {string} specifier
 * @param {string} fromFile
 */
function distFile(specifier, fromFile) {
  if (!/^\.{1,2}\//.test(specifier)) fail(`${relative(root, fromFile)} imports "${specifier}", which only relative paths into dist/ can satisfy`);
  const file = fileURLToPath(new URL(specifier, pathToFileURL(fromFile)));
  if (!file.startsWith(dist + sep)) fail(`${relative(root, fromFile)} imports "${specifier}", outside dist/`);
  if (!existsSync(file)) fail(`${relative(root, fromFile)} imports "${specifier}", but ${relative(root, file)} does not exist; run npm run build first`);
  return file;
}

const pageFile = join(demo, "index.html");
/** @type {string[]} */
const entries = [];
for (const [, attributes = "", body = ""] of html.matchAll(SCRIPT)) {
  if (/\btype="module"/.test(attributes)) entries.push(...(await moduleSpecifiers(body, pageFile)));
}
/** @type {Set<string>} */
const preloaded = new Set();
for (const [, href = ""] of html.matchAll(MODULEPRELOAD)) {
  entries.push(href);
  preloaded.add(distFile(href, pageFile));
}
if (entries.length === 0) fail("the page imports nothing from dist/");

/** @type {Map<string, string>} */
const reached = new Map();
const queue = entries.map((specifier) => distFile(specifier, pageFile));
while (queue.length > 0) {
  const file = queue.shift();
  if (file === undefined || reached.has(file)) continue;
  const code = await readFile(file, "utf8");
  reached.set(file, code);
  for (const specifier of await moduleSpecifiers(code, file)) queue.push(distFile(specifier, file));
}

for (const [file, code] of reached) {
  const target = join(output, "dist", relative(dist, file));
  await mkdir(dirname(target), { recursive: true });
  // Ship each source map the code points at; drop the pointer where the map
  // is missing, so devtools never requests a file the site cannot serve.
  /** @type {Set<string>} */
  const maps = new Set();
  const shipped = code.replace(SOURCE_MAP, (/** @type {string} */ line, /** @type {string} */ url) => {
    const map = fileURLToPath(new URL(url, pathToFileURL(file)));
    if (!existsSync(map) || !map.startsWith(dist + sep)) return "";
    maps.add(map);
    return line;
  });
  await writeFile(target, shipped);
  for (const map of maps) await cp(map, join(output, "dist", relative(dist, map)));
}

// Preload every module in the graph, so shared chunks are fetched alongside
// the entry points instead of after they have been parsed.
const preloads = [...reached.keys()]
  .filter((file) => !preloaded.has(file))
  .map((file) => `<link rel="modulepreload" href="../dist/${relative(dist, file).split(sep).join("/")}" />`);
const lastPreload = [...html.matchAll(MODULEPRELOAD)].at(-1);
if (lastPreload === undefined) fail("the page has no modulepreload link to place the module graph's preloads after");
const insertAt = lastPreload.index + lastPreload[0].length;
html = html.slice(0, insertAt) + preloads.map((link) => "\n" + link).join("") + html.slice(insertAt);
await writeFile(indexPath, html);

// Inline scripts run under the Content-Security-Policy by hash, computed
// from the page exactly as deployed.
const hashes = [...html.matchAll(SCRIPT)]
  .filter(([, attributes = ""]) => !/\bsrc=/.test(attributes))
  .map(([, , body = ""]) => `'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`);
const headersPath = join(output, "_headers");
const headers = await readFile(headersPath, "utf8");
const PLACEHOLDER = "'inline-script-hashes'";
if (headers.split(PLACEHOLDER).length !== 2) fail(`_headers must name ${PLACEHOLDER} exactly once in its Content-Security-Policy`);
await writeFile(headersPath, headers.replace(PLACEHOLDER, hashes.join(" ")));

console.log(`Cloudflare Pages demo built at ${output}`);
console.log(`  modules: ${[...reached.keys()].map((file) => relative(dist, file)).join(", ")}`);
console.log(`  inline scripts hashed: ${hashes.length}`);
