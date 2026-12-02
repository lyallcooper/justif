/**
 * Publishes one already-validated npm tarball, idempotently.
 *
 * The Release workflow runs this in a job that holds the npm OIDC token but
 * has installed nothing: no package.json, no node_modules, only this file and
 * the tarball the build job packed. So it takes the package spec as an
 * argument, refuses a tarball whose bytes are not the ones recorded at pack
 * time, and runs no lifecycle scripts.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

/**
 * @param {string | null} published The registry's integrity, or null when
 *   the version is not published.
 * @param {string} expected
 * @returns {"missing" | "matching" | "conflict"}
 */
export function comparePublishedIntegrity(published, expected) {
  if (published === null) return "missing";
  return published === expected ? "matching" : "conflict";
}

/**
 * The Subresource Integrity string npm records for a tarball's bytes.
 *
 * @param {import("node:crypto").BinaryLike} bytes
 */
export function tarballIntegrity(bytes) {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

const SPEC_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Runs npm and returns its trimmed stdout, or null for a missing package
 * when `allowMissing` is set.
 *
 * @param {string[]} args
 * @param {{ allowMissing?: boolean, inherit?: boolean }} [options]
 * @returns {string | null}
 */
function runNpm(args, { allowMissing = false, inherit = false } = {}) {
  const result = spawnSync("npm", args, {
    encoding: "utf8",
    stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
  });
  if (result.status === 0) return result.stdout?.trim() ?? "";
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (allowMissing && /\bE404\b|is not in this registry/i.test(output)) {
    return null;
  }
  throw new Error(
    `npm ${args[0]} failed with exit code ${result.status}\n${output.trim()}`,
  );
}

/** @param {string} spec */
function publishedIntegrity(spec) {
  const output = runNpm(["view", spec, "dist.integrity", "--json"], {
    allowMissing: true,
  });
  if (output === null) return null;
  try {
    const parsed = JSON.parse(output);
    return typeof parsed === "string" ? parsed : null;
  } catch {
    throw new Error(`Could not parse registry integrity for ${spec}: ${output}`);
  }
}

/** @param {number} milliseconds */
function sleep(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

/** @type {ReadonlyMap<string | undefined, "tarball" | "integrity" | "spec">} */
const FLAGS = new Map([
  ["--tarball", "tarball"],
  ["--integrity", "integrity"],
  ["--spec", "spec"],
]);

/** @param {string[]} args */
export function parseArgs(args) {
  /** @type {{ tarball?: string, integrity?: string, spec?: string }} */
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    const name = FLAGS.get(argument);
    if (name === undefined) {
      throw new Error(`Unexpected argument: ${argument}`);
    }
    const value = args[index + 1];
    if (!value) throw new Error(`Missing value for ${argument}`);
    options[name] = value;
    index += 1;
  }
  const { tarball, integrity, spec } = options;
  if (!tarball || !integrity || !spec) {
    throw new Error(
      "Usage: node tools/publish-release.mjs --tarball path --integrity sha512-... --spec name@version",
    );
  }
  if (!SPEC_RE.test(spec)) {
    throw new Error(`Invalid package spec: ${spec}`);
  }
  return { tarball, integrity, spec };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const { spec } = options;
  const actual = tarballIntegrity(readFileSync(options.tarball));
  if (actual !== options.integrity) {
    throw new Error(
      `${options.tarball} has integrity ${actual}, not the ${options.integrity} recorded when it was packed`,
    );
  }
  console.log(`${options.tarball} matches the packed integrity`);

  const before = publishedIntegrity(spec);
  const state = comparePublishedIntegrity(before, options.integrity);

  if (state === "conflict") {
    throw new Error(
      `${spec} already exists with integrity ${before}, not ${options.integrity}`,
    );
  }
  if (state === "matching") {
    console.log(`${spec} is already published with the expected integrity`);
    return;
  }

  console.log(`Publishing ${spec} from the verified tarball`);
  runNpm(["publish", options.tarball, "--access", "public", "--ignore-scripts"], {
    inherit: true,
  });

  const deadline = Date.now() + 5 * 60_000;
  while (true) {
    const visible = publishedIntegrity(spec);
    const visibility = comparePublishedIntegrity(visible, options.integrity);
    if (visibility === "matching") {
      console.log(`${spec} is visible with the expected integrity`);
      return;
    }
    if (visibility === "conflict") {
      throw new Error(
        `${spec} became visible with integrity ${visible}, not ${options.integrity}`,
      );
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    sleep(Math.min(3_000, remaining));
  }
  throw new Error(
    `${spec} was not visible on npm within 5 minutes; rerun the release workflow to verify publication`,
  );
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
