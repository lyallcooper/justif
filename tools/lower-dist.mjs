/**
 * Rewrites destructuring out of the built dist so bundlers targeting
 * Safari 14-class environments never have to lower it themselves.
 *
 * Why: esbuild's compat data marks ALL destructuring as broken below
 * Safari 14.1 and REFUSES to transform it ("not supported yet") — and the
 * older esbuilds bundled in Vite 6 / Astro 5 (whose default build.target
 * includes `safari14`) shipped the broken transform instead, silently
 * corrupting the library in production builds: justif initialized cleanly
 * and managed zero paragraphs. Pre-lowering with Babel's (correct)
 * destructuring transform gives those pipelines nothing to touch.
 *
 * The esbuild verification pass below is the regression gate: every dist
 * file must transform cleanly at Vite 6's default target list. Once that
 * compatibility lowering is complete, the browser-facing auto.js bundle is
 * minified in place so the documented drop-in URL stays small without
 * introducing a second release artifact or URL.
 */
import { transformAsync } from "@babel/core";
import { readdirSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { transform as esbuildTransform } from "esbuild";
import { minify as terserMinify } from "terser";
import { assertOnlyRenamed } from "./assert-only-renamed.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, "dist");

const files = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (name.endsWith(".js")) files.push(path);
  }
})(dist);

// Vite 6's default `build.target` ("modules"). `safari14` is the member
// whose esbuild feature flags matter here.
const VERIFY_TARGET = ["es2020", "edge88", "firefox78", "chrome87", "safari14"];

// Babel reprints every file it is given, so a changed output says nothing
// about whether anything was lowered. This records, before the transforms
// run, whether a file has any syntax the two plugins rewrite: binding
// patterns, parameter defaults and rest elements.
let hasLowerableSyntax = false;
/** @returns {import("@babel/core").PluginObject} */
const detectLowerableSyntax = () => ({
  pre(file) {
    hasLowerableSyntax = false;
    file.path.traverse({
      "Pattern|RestElement"(path) {
        hasLowerableSyntax = true;
        path.stop();
      },
    });
  },
});

// tsup ends every file it writes a sourcemap for with the same
// `//# sourceMappingURL=` line twice; Babel keeps comments, so both would
// survive into the published file.
const DUPLICATE_SOURCE_MAP_URL = /(\n\/\/# sourceMappingURL=[^\n]*)(?:\1)+$/;

let lowered = 0;
for (const path of files) {
  const source = readFileSync(path, "utf8");
  const mapPath = path + ".map";
  const hasMap = existsSync(mapPath);
  const transformed = await transformAsync(source, {
    configFile: false,
    babelrc: false,
    compact: false,
    // `iterableIsArray` reads array patterns by index instead of via the
    // iterator protocol — every array pattern in this codebase destructures
    // a real array (Map entries, Object.entries pairs).
    assumptions: { iterableIsArray: true, objectRestNoSymbols: true, ignoreFunctionLength: true },
    plugins: [
      detectLowerableSyntax,
      "@babel/plugin-transform-destructuring",
      "@babel/plugin-transform-parameters",
    ],
    inputSourceMap: hasMap ? JSON.parse(readFileSync(mapPath, "utf8")) : undefined,
    sourceMaps: hasMap,
  });
  if (transformed?.code == null)
    throw new Error(`lower-dist: Babel produced no output for ${path}`);
  const result = { ...transformed, code: transformed.code.replace(DUPLICATE_SOURCE_MAP_URL, "$1") };
  if (hasLowerableSyntax) lowered++;
  if (result.code !== source) writeFileSync(path, result.code);
  // A file Babel reprinted unchanged keeps tsup's map, which also names it.
  if (hasMap && result.map && transformed.code !== source) {
    writeFileSync(mapPath, JSON.stringify(result.map));
  }

  // Gate: the file must now pass the exact transform Vite 6 defaults run.
  try {
    await esbuildTransform(result.code, { target: VERIFY_TARGET, format: "esm", loader: "js" });
  } catch (error) {
    throw new Error(`lower-dist: ${path} still fails Vite-default lowering:\n${error}`);
  }

  // Gate: regex syntax newer than the target. Neither Babel nor esbuild can
  // lower regex features — esbuild passes them through without a word (its
  // compat data doesn't cover them) — and they are SYNTAX: an engine that
  // doesn't know the construct fails to parse the whole file, taking any
  // bundle this ships inside down with it. Nothing degrades gracefully, so
  // this is a hard build failure. Lookbehind assertions are Safari 16.4+; the
  // pattern deliberately does not match ES2018 named groups (`(?<name>`),
  // which every target engine supports. Watch for the `v` flag (Safari 17+)
  // too — it isn't checked here because a regex literal's flags can't be told
  // from a division by a variable named `v` without a real parser.
  const lookbehind = /\(\?<[=!]/.exec(result.code);
  if (lookbehind !== null) {
    throw new Error(
      `lower-dist: ${path} contains a regex lookbehind assertion (Safari 16.4+), ` +
        `outside ${VERIFY_TARGET.join(",")} and impossible to transpile — rewrite ` +
        `it without the construct (near: ${JSON.stringify(
          result.code.slice(Math.max(0, lookbehind.index - 40), lookbehind.index + 40),
        )})`,
    );
  }
}

console.log(
  `dist lowered for ${VERIFY_TARGET.join(",")} (${lowered}/${files.length} files had destructuring or parameter syntax to rewrite)`,
);

// auto.js is loaded directly by browsers rather than passed through an
// application's bundler, so it is the one entry that needs to ship minified.
// Minify only after Babel has lowered destructuring: doing this in tsup would
// make Babel expand the bundle again during the compatibility pass above.
const autoPath = join(dist, "auto.js");
const autoSource = readFileSync(autoPath, "utf8");
const minifiedAuto = await esbuildTransform(autoSource, {
  target: VERIFY_TARGET,
  format: "esm",
  loader: "js",
  // Browsers decode module scripts as UTF-8. Keep their punctuation and CJK
  // characters literal so each one doesn't need a six-byte Unicode escape.
  charset: "utf8",
  minify: true,
});

// Then rename its bindings again, with terser's mangler. esbuild gives the
// most-used bindings the shortest names, which is the smallest raw output but
// not the most compressible: terser draws names from an alphabet ordered by
// the output's own character frequencies and reuses the same few names in
// scope after scope, which makes this bundle about 3.5% smaller under gzip and
// brotli at the same raw size. Its compressor stays off, so the only change to
// esbuild's output is how local and top-level bindings are spelled, which
// esbuild has already rewritten anyway; assertOnlyRenamed holds it to that.
const renamedAuto = await terserMinify(minifiedAuto.code, {
  module: true,
  ecma: 2020,
  compress: false,
  mangle: { toplevel: true },
  format: {
    // Keep UTF-8 literals, as esbuild's `charset` does above.
    ascii_only: false,
    // Keep legal comments, as esbuild does by default.
    comments: "some",
    // esbuild leaves a key quoted when its letters are newer than ES5's
    // Unicode tables (`"ȷ"` among protrusion.ts's base letters). Terser would
    // unquote it by its own, newer tables, and a key some engine does not
    // read as an identifier is a syntax error that takes the whole file down.
    keep_quoted_props: true,
  },
});
if (renamedAuto.code === undefined)
  throw new Error("lower-dist: terser produced no output for auto.js");
try {
  assertOnlyRenamed(minifiedAuto.code, renamedAuto.code);
} catch (error) {
  throw new Error(`lower-dist: renaming auto.js's bindings: ${error}`);
}

const sourceBytes = Buffer.byteLength(autoSource);
const minifiedBytes = Buffer.byteLength(renamedAuto.code);
if (minifiedBytes >= sourceBytes) {
  throw new Error(
    `lower-dist: minifying auto.js did not reduce its size (${sourceBytes} -> ${minifiedBytes} bytes)`,
  );
}
writeFileSync(autoPath, renamedAuto.code);
console.log(
  `dist/auto.js minified (${(sourceBytes / 1024).toFixed(1)} KiB -> ${(minifiedBytes / 1024).toFixed(1)} KiB)`,
);
