/**
 * Runs tools/publish-release.mjs the way the Release workflow's publish job
 * does, from a directory with no package.json, against a stand-in for the
 * npm CLI. Plain JavaScript like the tool it drives; tsconfig.tools.json
 * typechecks it against Node's types.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { tarballIntegrity } from "../../tools/publish-release.mjs";

const TOOL = resolve("tools/publish-release.mjs");

/**
 * `view` answers from a state file; `publish` records its arguments and makes
 * the tarball's integrity visible at once.
 */
const FAKE_NPM = `#!/usr/bin/env node
const { createHash } = require("node:crypto");
const { readFileSync, writeFileSync } = require("node:fs");
const path = process.env.FAKE_NPM_STATE;
const state = JSON.parse(readFileSync(path, "utf8"));
const [command, ...rest] = process.argv.slice(2);
state.calls.push([command, ...rest]);
if (command === "publish") {
  state.published =
    "sha512-" + createHash("sha512").update(readFileSync(rest[0])).digest("base64");
}
writeFileSync(path, JSON.stringify(state));
if (command === "view") {
  if (state.published === null) {
    process.stderr.write("npm error code E404\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(state.published));
} else if (command !== "publish") {
  process.exit(2);
}
`;

export function createPublishSandbox() {
  const directory = mkdtempSync(join(tmpdir(), "justif-publish-test-"));
  const bin = join(directory, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "npm"), FAKE_NPM);
  chmodSync(join(bin, "npm"), 0o755);
  const tarball = join(directory, "justif-1.2.3.tgz");
  writeFileSync(tarball, "pretend tarball bytes");
  const integrity = tarballIntegrity(readFileSync(tarball));
  const statePath = join(directory, "state.json");

  return {
    tarball,
    integrity,
    /** Replaces the tarball's bytes after its integrity was recorded. */
    tamper() {
      writeFileSync(tarball, "different bytes");
    },
    /**
     * Publishes with the registry already holding `published` (or nothing).
     *
     * @param {string | null} published
     * @param {string} [spec]
     * @returns {{ status: number | null, output: string, calls: string[][] }}
     */
    publish(published, spec = "justif@1.2.3") {
      writeFileSync(statePath, JSON.stringify({ published, calls: [] }));
      const result = spawnSync(
        process.execPath,
        [TOOL, "--tarball", tarball, "--integrity", integrity, "--spec", spec],
        {
          cwd: directory,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${bin}${delimiter}${process.env.PATH}`,
            FAKE_NPM_STATE: statePath,
          },
        },
      );
      const state = JSON.parse(readFileSync(statePath, "utf8"));
      return {
        status: result.status,
        output: `${result.stdout}${result.stderr}`,
        calls: state.calls,
      };
    },
    cleanup() {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
