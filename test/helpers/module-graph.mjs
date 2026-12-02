import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const SPECIFIER =
  /(?:^|;|\n)\s*(?:import|export)\s+(?!type\b)(?:[^;'"]*?\bfrom\s+)?["'](\.{1,2}\/[^"']+)["']/g;

/**
 * The source files `entry` loads at run time, as absolute paths, following
 * relative static imports and re-exports from one TypeScript file to the next.
 * Type-only imports and exports are erased in the build, so they are not
 * followed.
 *
 * @param {string} entry A path relative to the working directory.
 * @returns {Set<string>}
 */
export function runtimeGraph(entry) {
  const seen = new Set();
  const pending = [resolve(entry)];
  while (pending.length > 0) {
    const file = /** @type {string} */ (pending.pop());
    if (seen.has(file)) continue;
    seen.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(SPECIFIER)) {
      const path = /** @type {string} */ (match[1]);
      pending.push(resolve(dirname(file), path.replace(/\.js$/, ".ts")));
    }
  }
  return seen;
}

/**
 * `path`, relative to the working directory, as `runtimeGraph` reports it.
 *
 * @param {string} path
 * @returns {string}
 */
export function sourcePath(path) {
  return resolve(path);
}
