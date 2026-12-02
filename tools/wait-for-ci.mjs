import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * A child process was stopped by a signal. Ctrl-C at a terminal signals the
 * whole foreground process group, so the child dies of it while this process,
 * blocked in `spawnSync`, cannot run a signal handler of its own; the child's
 * fate is then the only evidence of the interrupt.
 */
export class Interrupted extends Error {
  /** @param {NodeJS.Signals} signal */
  constructor(signal) {
    super(`Interrupted by ${signal}`);
    this.name = "Interrupted";
    this.signal = signal;
  }
}

/** @param {string[]} args */
function gh(args) {
  const result = spawnSync("gh", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.signal) throw new Interrupted(result.signal);
  if (result.status !== 0) {
    throw new Error(
      `gh ${args.join(" ")} failed\n${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  return result.stdout.trim();
}

/**
 * The fields of a `gh run list --json` entry this script reads.
 *
 * @typedef {object} CiRun
 * @property {number} databaseId
 * @property {string} status
 * @property {string} conclusion
 * @property {string} createdAt
 * @property {string} url
 * @property {string} event
 * @property {string} headBranch
 */

/**
 * @param {string} sha
 * @param {string} [workflow]
 */
export function findCiRun(sha, workflow = "ci.yml") {
  const output = gh([
    "run",
    "list",
    "--workflow",
    workflow,
    "--commit",
    sha,
    "--limit",
    "20",
    "--json",
    "databaseId,status,conclusion,createdAt,url,event,headBranch",
  ]);
  /** @type {CiRun[]} */
  const runs = JSON.parse(output);
  return selectCiRun(runs);
}

/**
 * @template {Pick<CiRun, "event" | "headBranch" | "createdAt">} Run
 * @param {Run[]} runs
 * @returns {Run | null}
 */
export function selectCiRun(runs) {
  return (
    runs
      .filter((run) => run.event === "push" && run.headBranch === "main")
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0] ??
    null
  );
}

/**
 * Asynchronous so that the pauses between polls yield to the event loop: a
 * blocking sleep would hold off the caller's signal handlers, and with no
 * child process running there is nothing else for Ctrl-C to stop.
 *
 * @param {string} sha
 * @param {string} [workflow]
 */
export async function waitForCi(sha, workflow = "ci.yml") {
  /** @type {CiRun | null} */
  let run = null;
  for (let attempt = 1; attempt <= 60; attempt += 1) {
    run = findCiRun(sha, workflow);
    if (run) break;
    if (attempt < 60) await sleep(5_000);
  }
  if (!run) {
    throw new Error(`No ${workflow} run appeared for ${sha} within five minutes`);
  }

  if (run.status !== "completed") {
    console.log(`Waiting for CI run ${run.url}`);
    const watched = spawnSync(
      "gh",
      ["run", "watch", String(run.databaseId), "--exit-status", "--interval", "5"],
      { stdio: "inherit" },
    );
    if (watched.signal) throw new Interrupted(watched.signal);
    if (watched.status !== 0) {
      throw new Error(`CI failed for ${sha}: ${run.url}`);
    }
    return run;
  }
  if (run.conclusion !== "success") {
    throw new Error(
      `CI concluded ${run.conclusion || "without a result"} for ${sha}: ${run.url}`,
    );
  }

  console.log(`CI already passed for ${sha}: ${run.url}`);
  return run;
}

async function main() {
  const args = process.argv.slice(2);
  const shaIndex = args.indexOf("--sha");
  const workflowIndex = args.indexOf("--workflow");
  const sha = shaIndex === -1 ? null : args[shaIndex + 1];
  const workflow =
    workflowIndex === -1 ? "ci.yml" : args[workflowIndex + 1];
  if (!sha || !workflow) {
    throw new Error(
      "Usage: node tools/wait-for-ci.mjs --sha <commit> [--workflow ci.yml]",
    );
  }
  await waitForCi(sha, workflow);
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
