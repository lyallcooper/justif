import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

/**
 * The parts of one `npm pack --json` result this script reads. It is parsed
 * from npm's output, so every field is checked before it is trusted.
 *
 * @typedef {object} PackResult
 * @property {string} [name]
 * @property {string} [version]
 * @property {string} [filename]
 * @property {string} [integrity]
 * @property {Array<{ path: string }>} [files]
 */

/**
 * The package.json fields the published artifact is checked against.
 *
 * @typedef {object} PackageJson
 * @property {string} name
 * @property {string} version
 * @property {string} [types]
 * @property {string} [unpkg]
 * @property {string} [jsdelivr]
 * @property {Record<string, unknown>} [exports]
 * @property {TypesVersions} [typesVersions]
 * @property {boolean | string[]} [sideEffects]
 */

/**
 * `typesVersions`: TypeScript version range to subpath patterns to targets.
 *
 * @typedef {Record<string, Record<string, string[]>>} TypesVersions
 */

/**
 * @param {PackResult | null | undefined} packResult
 * @param {PackageJson} packageJson
 */
export function validatePackResult(packResult, packageJson) {
  if (!packResult || !Array.isArray(packResult.files)) {
    throw new Error("npm pack did not return a package file list");
  }
  if (packResult.name !== packageJson.name) {
    throw new Error(
      `Packed name ${packResult.name} does not match ${packageJson.name}`,
    );
  }
  if (packResult.version !== packageJson.version) {
    throw new Error(
      `Packed version ${packResult.version} does not match ${packageJson.version}`,
    );
  }
  if (!packResult.filename || !packResult.integrity) {
    throw new Error("npm pack did not report a filename and integrity");
  }

  const files = new Set(
    packResult.files.map((file) => normalizePackagePath(file.path)),
  );
  for (const required of ["package.json", "README.md", "LICENSE"]) {
    if (!files.has(required)) {
      throw new Error(`Packed artifact is missing ${required}`);
    }
  }

  const targets = collectPublishedTargets(packageJson);
  for (const target of targets) {
    if (!files.has(target)) {
      throw new Error(`Packed artifact is missing published target ${target}`);
    }
  }

  for (const problem of legacyTypeResolutionProblems(packageJson)) {
    throw new Error(problem);
  }

  for (const problem of unexportedModuleProblems(files, packageJson)) {
    throw new Error(problem);
  }

  // Bundlers drop an import of any file not listed here, so a stale entry
  // silently empties `import "justif/auto"` in an application bundle.
  if (Array.isArray(packageJson.sideEffects)) {
    for (const entry of packageJson.sideEffects) {
      if (!/[*?[{]/.test(entry) && !files.has(normalizePackagePath(entry))) {
        throw new Error(`sideEffects lists ${entry}, which is not in the artifact`);
      }
    }
  }

  const forbidden = [...files].filter((file) =>
    ["src/", "test/", "test-e2e/", "tools/", ".github/"].some((prefix) =>
      file.startsWith(prefix),
    ),
  );
  if (forbidden.length > 0) {
    throw new Error(`Packed artifact contains private source: ${forbidden[0]}`);
  }

  return {
    filename: packResult.filename,
    integrity: packResult.integrity,
    fileCount: files.size,
  };
}

/**
 * TypeScript's `node10` resolution ignores `exports`: it finds the root
 * entry's declarations through `types` and every subpath's through
 * `typesVersions`. Both must lead to the declarations `exports` names, or
 * those consumers type-check against the wrong file or none at all.
 *
 * @param {Pick<PackageJson, "exports" | "types" | "typesVersions">} packageJson
 */
export function legacyTypeResolutionProblems(packageJson) {
  /** @type {string[]} */
  const problems = [];
  for (const [subpath, target] of Object.entries(packageJson.exports ?? {})) {
    const types =
      target && typeof target === "object" && "types" in target && typeof target.types === "string"
        ? normalizePackagePath(target.types)
        : null;
    if (types === null) continue;
    const legacy =
      subpath === "."
        ? typeof packageJson.types === "string"
          ? normalizePackagePath(packageJson.types)
          : null
        : resolveTypesVersions(packageJson.typesVersions, subpath.slice(2));
    if (legacy !== types) {
      const field = subpath === "." ? "types" : "typesVersions";
      problems.push(
        `${field} resolves ${subpath} to ${legacy ?? "nothing"}, not ${types}`,
      );
    }
  }
  return problems;
}

/**
 * Pattern modules built into dist/hyphenate/ that `exports` does not publish.
 * Each language is built from its own manifest entry but exported through a
 * separate entry in package.json, so a missed export leaves a module that
 * only node10 type resolution (through the `hyphenate/*` typesVersions
 * wildcard) can find and no runtime can import.
 *
 * @param {ReadonlySet<string>} files packed paths, normalised
 * @param {Pick<PackageJson, "exports">} packageJson
 */
export function unexportedModuleProblems(files, packageJson) {
  const exports = packageJson.exports ?? {};
  /** @type {string[]} */
  const problems = [];
  for (const file of files) {
    const match = /^dist\/hyphenate\/([^/]+?)(\.d\.ts|\.js)$/.exec(file);
    if (match === null) continue;
    const [, name, extension] = match;
    const target = exports[`./hyphenate/${name}`];
    const condition = extension === ".js" ? "default" : "types";
    const published =
      target && typeof target === "object" && condition in target
        ? /** @type {Record<string, unknown>} */ (target)[condition]
        : undefined;
    if (typeof published !== "string" || normalizePackagePath(published) !== file) {
      problems.push(`${file} is packed but exports ./hyphenate/${name} does not publish it as "${condition}"`);
    }
  }
  return problems;
}

/**
 * Applies the `"*"` (every TypeScript version) entry of a `typesVersions`
 * map as TypeScript does: an exact key wins, then the wildcard key with the
 * longest prefix, and the first listed target is the one checked.
 *
 * @param {TypesVersions | undefined} typesVersions
 * @param {string} subpath
 * @returns {string | null}
 */
export function resolveTypesVersions(typesVersions, subpath) {
  const paths = typesVersions?.["*"];
  if (!paths) return null;
  const exact = paths[subpath]?.[0];
  if (typeof exact === "string") return normalizePackagePath(exact);
  /** @type {{ prefix: string, target: string } | null} */
  let best = null;
  for (const [pattern, [first] = []] of Object.entries(paths)) {
    const star = pattern.indexOf("*");
    if (star === -1 || typeof first !== "string") continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (
      subpath.length >= prefix.length + suffix.length &&
      subpath.startsWith(prefix) &&
      subpath.endsWith(suffix) &&
      (best === null || prefix.length > best.prefix.length)
    ) {
      const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
      best = { prefix, target: first.replace("*", matched) };
    }
  }
  return best === null ? null : normalizePackagePath(best.target);
}

/** @param {PackageJson} packageJson */
export function collectPublishedTargets(packageJson) {
  /** @type {Set<string>} */
  const targets = new Set();
  collectExportTargets(packageJson.exports, targets);
  for (const field of /** @type {const} */ (["types", "unpkg", "jsdelivr"])) {
    const target = packageJson[field];
    if (typeof target === "string") {
      targets.add(normalizePackagePath(target));
    }
  }
  return targets;
}

/**
 * @param {unknown} value
 * @param {Set<string>} targets
 */
function collectExportTargets(value, targets) {
  if (typeof value === "string") {
    targets.add(normalizePackagePath(value));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const nested of Object.values(value)) {
    collectExportTargets(nested, targets);
  }
}

/** @param {string} path */
function normalizePackagePath(path) {
  return path.replace(/^package\//, "").replace(/^\.\//, "");
}

/**
 * @typedef {object} Options
 * @property {boolean} dryRun
 * @property {string} [pack-destination]
 * @property {string} [github-output]
 */

/** @param {string[]} args */
function parseArgs(args) {
  /** @type {Options} */
  const options = { dryRun: false };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (argument === "--pack-destination" || argument === "--github-output") {
      const value = args[index + 1];
      if (!value) throw new Error(`Missing value for ${argument}`);
      options[argument === "--pack-destination" ? "pack-destination" : "github-output"] = value;
      index += 1;
      continue;
    }
    throw new Error(`Unexpected argument: ${argument}`);
  }
  if (options.dryRun && options["pack-destination"]) {
    throw new Error("--dry-run and --pack-destination cannot be combined");
  }
  if (options.dryRun && options["github-output"]) {
    throw new Error("--dry-run and --github-output cannot be combined");
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const packageJson = JSON.parse(readFileSync("package.json", "utf8"));
  // CI must exercise the same real tarball path used for publishing.
  // `--dry-run` means discard that artifact after validation, not ask npm to
  // simulate packing: npm's simulated file list has omitted nested dist files.
  const temporaryPackDestination = options.dryRun
    ? mkdtempSync(join(tmpdir(), "justif-package-"))
    : null;
  const packDestination =
    options["pack-destination"] ?? temporaryPackDestination;
  if (!packDestination) {
    throw new Error("Pass --dry-run or --pack-destination <directory>");
  }
  const cache = mkdtempSync(join(tmpdir(), "justif-npm-cache-"));
  const args = [
    "pack",
    "--json",
    "--ignore-scripts",
    "--cache",
    cache,
    "--pack-destination",
    packDestination,
  ];

  try {
    mkdirSync(packDestination, { recursive: true });
    const packed = spawnSync("npm", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    });
    if (packed.status !== 0) {
      throw new Error(`npm pack failed with exit code ${packed.status}`);
    }

    let results;
    try {
      results = JSON.parse(packed.stdout);
    } catch {
      throw new Error(`Could not parse npm pack output:\n${packed.stdout}`);
    }
    if (!Array.isArray(results) || results.length !== 1) {
      throw new Error(`Expected one packed artifact; received ${results.length}`);
    }

    const validated = validatePackResult(results[0], packageJson);
    const tarball = resolve(packDestination, validated.filename);
    if (options["github-output"]) {
      appendFileSync(
        options["github-output"],
        `tarball=${tarball}\nfilename=${validated.filename}\nintegrity=${validated.integrity}\n`,
      );
    }
    console.log(
      `Verified ${validated.filename}: ${validated.fileCount} files, ${validated.integrity}`,
    );
  } finally {
    rmSync(cache, { recursive: true, force: true });
    if (temporaryPackDestination) {
      rmSync(temporaryPackDestination, { recursive: true, force: true });
    }
  }
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
