/**
 * Runs tools/release.mjs inside a throwaway git repository whose `origin` is
 * a local bare repository, with stand-ins for `gh` and for every `npm`
 * command except `npm version`, which goes to the real npm so the version
 * bump touches exactly the files it would in a real release. Nothing here
 * reaches GitHub or the npm registry. Plain JavaScript like the tool it
 * drives; tsconfig.tools.json typechecks it against Node's types.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const TOOLS = fileURLToPath(new URL("../../tools/", import.meta.url));
const RELEASE = join(TOOLS, "release.mjs");
export const START_VERSION = "1.2.3";

/**
 * The first `name` on PATH that is an executable file.
 *
 * @param {string} name
 */
function findOnPath(name) {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here; keep looking.
    }
  }
  throw new Error(`${name} is not on PATH`);
}

/**
 * Every call is appended to a log. `version` is forwarded to the real npm;
 * `run build` writes the one dist file the README's CDN snippet hashes.
 * `state.npmFail` names a command (such as "run check:package") to fail, and
 * `state.npmInterrupt` one during which to deliver SIGINT, as Ctrl-C at the
 * terminal would, to both this process and the release tool.
 */
const FAKE_NPM = `
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const command = args.slice(0, args[0] === "run" ? 2 : 1).join(" ");
appendFileSync(process.env.FAKE_LOG, JSON.stringify(["npm", ...args]) + "\\n");
const state = JSON.parse(readFileSync(process.env.FAKE_STATE, "utf8"));
if (state.npmInterrupt === command) {
  process.kill(process.ppid, "SIGINT");
  process.kill(process.pid, "SIGINT");
  await new Promise(() => {});
}
if (state.npmFail === command) {
  console.error("fake npm: " + command + " failed");
  process.exit(1);
}
if (command === "version") {
  const real = spawnSync(process.env.REAL_NPM, args, { stdio: "inherit" });
  process.exit(real.status ?? 1);
}
if (command === "run build") {
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  mkdirSync("dist", { recursive: true });
  writeFileSync("dist/auto.js", "/* justif " + version + " */\\n");
}
`;

/**
 * `auth status` succeeds; `run list` reports one completed push run on main
 * concluding `state.ci`, or no run at all when `state.ci` is null.
 * `state.ghInterrupt` names a command (such as "run list") that delivers
 * SIGINT to the release tool alone and then answers normally, which leaves
 * the tool to notice the signal with no child process running.
 */
const FAKE_GH = `
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_LOG, JSON.stringify(["gh", ...args]) + "\\n");
const state = JSON.parse(readFileSync(process.env.FAKE_STATE, "utf8"));
if (state.ghInterrupt === args.slice(0, 2).join(" ")) process.kill(process.ppid, "SIGINT");
if (args[0] === "auth" && args[1] === "status") process.exit(0);
if (args[0] === "run" && args[1] === "list") {
  const sha = args[args.indexOf("--commit") + 1];
  if (state.ci === null) {
    process.stdout.write("[]");
    process.exit(0);
  }
  process.stdout.write(JSON.stringify([{
    databaseId: 1,
    status: "completed",
    conclusion: state.ci,
    createdAt: "2026-01-01T00:00:00Z",
    url: "https://ci.invalid/" + sha,
    event: "push",
    headBranch: "main",
  }]));
  process.exit(0);
}
console.error("fake gh: unexpected command " + args.join(" "));
process.exit(2);
`;

/** @param {string} version */
const README = (version) => `# justif

<script
  src="https://cdn.jsdelivr.net/npm/justif@${version}/dist/auto.js"
  integrity="sha384-stale"
  crossorigin="anonymous"
></script>
`;

const CHANGELOG = `# Changelog

## Unreleased

- A change worth releasing.

## ${START_VERSION} (2026-01-01)

- The previous release.
`;

/**
 * Rejects every push while the named file exists.
 *
 * @param {string} flag
 */
const PRE_RECEIVE = (flag) => `#!/bin/sh
if [ -e "${flag}" ]; then
  echo "pushes are refused for now" >&2
  exit 1
fi
`;

export function createReleaseSandbox() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "justif-release-test-")));
  const repo = join(directory, "repo");
  const origin = join(directory, "origin.git");
  const other = join(directory, "other");
  const bin = join(directory, "bin");
  const log = join(directory, "calls.jsonl");
  const statePath = join(directory, "state.json");
  const rejectFlag = join(directory, "reject-pushes");

  // Git sees none of the caller's configuration, hooks or repository.
  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  const env = {
    ...baseEnv,
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    REAL_NPM: findOnPath("npm"),
    FAKE_LOG: log,
    FAKE_STATE: statePath,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Release Test",
    GIT_AUTHOR_EMAIL: "release-test@example.invalid",
    GIT_COMMITTER_NAME: "Release Test",
    GIT_COMMITTER_EMAIL: "release-test@example.invalid",
    GIT_PAGER: "cat",
    npm_config_update_notifier: "false",
  };

  /** @param {string} path */
  const inside = (path) => {
    const full = resolve(path);
    if (full !== directory && !full.startsWith(directory + sep)) {
      throw new Error(`${path} is outside the sandbox ${directory}`);
    }
    return path;
  };
  /**
   * @param {string} cwd
   * @param {string[]} args
   */
  const gitIn = (cwd, args) => {
    const result = spawnSync("git", args, { cwd: inside(cwd), env, encoding: "utf8" });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    }
    return result.stdout.trim();
  };
  /**
   * @param {string} cwd
   * @param {string[]} args
   */
  const tryGitIn = (cwd, args) =>
    spawnSync("git", args, { cwd: inside(cwd), env, encoding: "utf8" });

  mkdirSync(bin);
  for (const [name, source] of Object.entries({ npm: FAKE_NPM, gh: FAKE_GH })) {
    writeFileSync(join(bin, `${name}.mjs`), source);
    writeFileSync(
      join(bin, name),
      `#!/bin/sh\nexec "${process.execPath}" "${join(bin, `${name}.mjs`)}" "$@"\n`,
    );
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(log, "");
  writeFileSync(statePath, JSON.stringify({ ci: "success" }));

  mkdirSync(origin);
  gitIn(origin, ["init", "--quiet", "--bare", "--initial-branch=main"]);
  writeFileSync(join(origin, "hooks", "pre-receive"), PRE_RECEIVE(rejectFlag));
  chmodSync(join(origin, "hooks", "pre-receive"), 0o755);

  mkdirSync(join(repo, "tools"), { recursive: true });
  gitIn(repo, ["init", "--quiet", "--initial-branch=main"]);
  writeFileSync(
    join(repo, "package.json"),
    `${JSON.stringify({ name: "justif", version: START_VERSION }, null, 2)}\n`,
  );
  writeFileSync(
    join(repo, "package-lock.json"),
    `${JSON.stringify(
      {
        name: "justif",
        version: START_VERSION,
        lockfileVersion: 3,
        requires: true,
        packages: { "": { name: "justif", version: START_VERSION } },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(repo, "CHANGELOG.md"), CHANGELOG);
  writeFileSync(join(repo, "README.md"), README(START_VERSION));
  writeFileSync(join(repo, ".gitignore"), "dist/\n");
  // The release tool runs this one from the working directory.
  copyFileSync(join(TOOLS, "sync-version.mjs"), join(repo, "tools", "sync-version.mjs"));
  gitIn(repo, ["add", "."]);
  gitIn(repo, ["commit", "--quiet", "-m", "Initial commit"]);
  gitIn(repo, ["remote", "add", "origin", origin]);
  gitIn(repo, ["push", "--quiet", "origin", "main"]);
  gitIn(repo, ["branch", "--quiet", "--set-upstream-to=origin/main"]);

  const releaseFiles = ["package.json", "package-lock.json", "CHANGELOG.md", "README.md"];
  const snapshot = () =>
    Object.fromEntries(releaseFiles.map((file) => [file, readFileSync(join(repo, file), "utf8")]));

  return {
    repo,
    env,
    releaseFiles,
    snapshot,
    /**
     * Runs the release tool in the sandbox repository. Asynchronous, so that
     * tests with separate sandboxes can run side by side.
     *
     * @param {string[]} args
     * @returns {Promise<{
     *   status: number | null,
     *   signal: NodeJS.Signals | null,
     *   stdout: string,
     *   stderr: string,
     *   calls: string[][],
     * }>}
     */
    release(args) {
      writeFileSync(log, "");
      const child = spawn(process.execPath, [RELEASE, ...args], {
        cwd: inside(repo),
        env,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
      return new Promise((resolvePromise, reject) => {
        child.on("error", reject);
        child.on("close", (status, signal) => {
          const calls = readFileSync(log, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line));
          resolvePromise({ status, signal, stdout, stderr, calls });
        });
      });
    },
    /**
     * Configures the stand-ins; see FAKE_NPM and FAKE_GH. `ci` defaults to
     * "success".
     *
     * @param {{ ci?: string | null, npmFail?: string, npmInterrupt?: string, ghInterrupt?: string }} state
     */
    setState(state) {
      writeFileSync(statePath, JSON.stringify({ ci: "success", ...state }));
    },
    /** @param {boolean} reject */
    rejectPushes(reject) {
      if (reject) writeFileSync(rejectFlag, "");
      else rmSync(rejectFlag, { force: true });
    },
    /**
     * @param {string} name
     * @param {string} contents
     */
    writeFile(name, contents) {
      writeFileSync(inside(join(repo, name)), contents);
    },
    git: (/** @type {string[]} */ args) => gitIn(repo, args),
    originGit: (/** @type {string[]} */ args) => gitIn(origin, args),
    /**
     * The commit `ref` names on origin, or null if it does not exist.
     *
     * @param {string} ref
     */
    originRef(ref) {
      const result = tryGitIn(origin, ["rev-parse", "--verify", "--quiet", ref]);
      return result.status === 0 ? result.stdout.trim() : null;
    },
    /**
     * Lands an unrelated commit on origin/main from a second clone.
     *
     * @param {string} message
     */
    pushFromElsewhere(message) {
      if (!existsSync(other)) {
        gitIn(directory, ["clone", "--quiet", origin, other]);
      } else {
        gitIn(other, ["pull", "--quiet", "--ff-only", "origin", "main"]);
      }
      writeFileSync(join(other, "elsewhere.txt"), `${message}\n`);
      gitIn(other, ["add", "elsewhere.txt"]);
      gitIn(other, ["commit", "--quiet", "-m", message]);
      gitIn(other, ["push", "--quiet", "origin", "main"]);
    },
    cleanup() {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
