/**
 * The benchmarked code, bundled the way it ships. Vitest loads each source
 * module separately and turns every imported binding into a property read
 * on a module object, so a call that crosses a module boundary costs a
 * lookup that no shipped build has: tsup bundles the core into one scope,
 * where the same call is direct. Timing the sources as Vitest loads them
 * would therefore charge the engine for how its code is split into files.
 * Bundling entry.ts with esbuild at the shipped target, then importing the
 * single result, times what users run.
 */
import { build } from "esbuild";

const result = await build({
  entryPoints: [decodeURIComponent(new URL("./entry.ts", import.meta.url).pathname)],
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2020",
  write: false,
  logLevel: "warning",
});
const source = result.outputFiles[0]!.text;

export const bundled: typeof import("./entry.js") = await import(
  /* @vite-ignore */ `data:text/javascript;charset=utf-8,${encodeURIComponent(source)}`
);
