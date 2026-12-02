import { defineConfig, type Options } from "tsup";
import { LANGUAGES } from "./src/hyphenation/manifest.js";

const shared = {
  format: ["esm"],
  dts: true,
  target: "es2020",
  treeshake: true,
} satisfies Options;

export default defineConfig([
  {
    ...shared,
    entry: {
      index: "src/index.ts",
      core: "src/core.ts",
      "hyphenate/liang": "src/hyphenation/liang.ts",
    },
    sourcemap: true,
    // NOT tsup's `clean`: with several config blocks in flight, it has been seen
    // deleting a sibling block's finished output — twice in three CI runs, as a
    // missing `dist/hyphenate/en-us.d.ts`. The `prebuild` script empties dist
    // once, before any of this starts.
    clean: false,
  },
  {
    // The drop-in script: fully self-contained (own config block, single
    // entry, so nothing chunk-splits — one file works from any CDN/static
    // host with zero companion requests). tools/lower-dist.mjs minifies this
    // bundle after its compatibility transforms have run.
    ...shared,
    entry: { auto: "src/auto.ts" },
    // The bundled declarations keep the `Window` augmentation but none of the
    // imports or exports that made src/auto.ts a module, and `declare global`
    // is an error outside one. The empty export restores module status.
    dts: { footer: "export {};" },
    sourcemap: false,
    clean: false,
  },
  {
    // Language pattern modules: generated data (tools/gen-hyphenation.mjs)
    // — sourcemaps would double the package size for nothing.
    ...shared,
    // One per manifest entry. The manifest itself is never an entry: it would
    // emit dist/hyphenate/manifest.d.ts, which the `hyphenate/*` typesVersions
    // wildcard would then expose to node10 resolution.
    entry: Object.fromEntries(
      LANGUAGES.map(({ id }) => [`hyphenate/${id}`, `src/hyphenation/${id}.ts`]),
    ),
    sourcemap: false,
    clean: false,
  },
]);
