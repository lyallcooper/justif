import { describe, expect, it } from "vitest";
import { createReleaseSandbox } from "./helpers/release-sandbox.mjs";

type Call = string[];
type Result = {
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  calls: Call[];
};
type Sandbox = {
  repo: string;
  releaseFiles: string[];
  snapshot(): Record<string, string>;
  release(args: string[]): Promise<Result>;
  setState(state: {
    ci?: string | null;
    npmFail?: string;
    npmInterrupt?: string;
    ghInterrupt?: string;
  }): void;
  rejectPushes(reject: boolean): void;
  writeFile(name: string, contents: string): void;
  git(args: string[]): string;
  originGit(args: string[]): string;
  originRef(ref: string): string | null;
  pushFromElsewhere(message: string): void;
  cleanup(): void;
};

/**
 * Each test gets its own repository and origin, so the tests can run
 * concurrently; nearly all their time is spent in child processes.
 */
function releaseTest(name: string, body: (sandbox: Sandbox) => Promise<void>) {
  it(name, async () => {
    const sandbox: Sandbox = createReleaseSandbox();
    try {
      await body(sandbox);
    } finally {
      sandbox.cleanup();
    }
  });
}

const npmCalls = (result: Result) =>
  result.calls.filter(([tool]) => tool === "npm").map((call) => call.slice(1).join(" "));
const ghCalls = (result: Result) =>
  result.calls.filter(([tool]) => tool === "gh").map((call) => call.slice(1).join(" "));
const subject = (sandbox: Sandbox) => sandbox.git(["log", "-1", "--format=%s"]);
const head = (sandbox: Sandbox) => sandbox.git(["rev-parse", "HEAD"]);
const status = (sandbox: Sandbox) =>
  sandbox.git(["status", "--porcelain", "--untracked-files=all"]);

/** Asserts the tag exists on origin, is annotated, and names `sha`. */
function expectTagOnOrigin(sandbox: Sandbox, tag: string, sha: string) {
  expect(sandbox.originGit(["cat-file", "-t", `refs/tags/${tag}`])).toBe("tag");
  expect(sandbox.originRef(`${tag}^{commit}`)).toBe(sha);
}

/** Leaves a kept, pushed "Release 1.2.4" commit whose CI failed. */
async function keepReleaseCommitAfterFailedCi(sandbox: Sandbox) {
  sandbox.setState({ ci: "failure" });
  const result = await sandbox.release(["patch", "--yes"]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("CI concluded failure");
  expect(result.stderr).toContain("The release commit was kept");
  expect(subject(sandbox)).toBe("Release 1.2.4");
  sandbox.setState({ ci: "success" });
}

describe.concurrent("preparing a release", { timeout: 60_000 }, () => {
  releaseTest(
    "dry-runs every check, then leaves files, history and origin untouched",
    async (sandbox) => {
      const before = sandbox.snapshot();
      const startHead = head(sandbox);

      const result = await sandbox.release(["patch", "--dry-run"]);

      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Dry run for justif 1.2.4 passed");
      expect(npmCalls(result)).toEqual([
        "run typecheck",
        "test",
        "version patch --no-git-tag-version --ignore-scripts",
        "run build",
        "run check:package",
      ]);
      // A dry run neither authenticates nor fetches.
      expect(ghCalls(result)).toEqual([]);
      expect(sandbox.snapshot()).toEqual(before);
      expect(status(sandbox)).toBe("");
      expect(head(sandbox)).toBe(startHead);
      expect(sandbox.originRef("refs/heads/main")).toBe(startHead);
      expect(sandbox.originRef("refs/tags/v1.2.4")).toBeNull();
    },
  );

  releaseTest(
    "commits the four release files, waits for CI, then pushes an annotated tag",
    async (sandbox) => {
      const result = await sandbox.release(["patch", "--yes"]);

      expect(result.status, result.stderr).toBe(0);
      expect(subject(sandbox)).toBe("Release 1.2.4");
      const releaseSha = head(sandbox);
      expect(
        sandbox
          .git(["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"])
          .split("\n")
          .sort(),
      ).toEqual([...sandbox.releaseFiles].sort());
      expect(status(sandbox)).toBe("");
      expect(sandbox.originRef("refs/heads/main")).toBe(releaseSha);
      expectTagOnOrigin(sandbox, "v1.2.4", releaseSha);

      const files = sandbox.snapshot();
      expect(JSON.parse(files["package.json"]!).version).toBe("1.2.4");
      expect(JSON.parse(files["package-lock.json"]!).packages[""].version).toBe("1.2.4");
      expect(files["CHANGELOG.md"]).toMatch(
        /## Unreleased\n\n## 1\.2\.4 \(\d{4}-\d{2}-\d{2}\)\n\n- A change worth releasing\./,
      );
      expect(files["README.md"]).toContain("/npm/justif@1.2.4/dist/auto.js");
      expect(files["README.md"]).not.toContain("sha384-stale");

      expect(ghCalls(result)).toEqual([
        "auth status",
        expect.stringContaining(`run list --workflow ci.yml --commit ${releaseSha}`),
      ]);
      expect(result.stdout).toContain(`CI already passed for ${releaseSha}`);
    },
  );

  releaseTest("refuses a dirty working tree before running anything", async (sandbox) => {
    const before = sandbox.snapshot();
    // An untracked file is enough to count as dirty.
    sandbox.writeFile("notes.txt", "work in progress\n");

    const result = await sandbox.release(["patch", "--yes"]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("The working tree must be clean before releasing");
    expect(result.calls).toEqual([]);
    expect(sandbox.snapshot()).toEqual(before);
    expect(subject(sandbox)).toBe("Initial commit");
  });

  releaseTest("refuses when main does not match origin/main", async (sandbox) => {
    const before = sandbox.snapshot();
    const startHead = head(sandbox);
    sandbox.pushFromElsewhere("Land something elsewhere");

    const result = await sandbox.release(["patch", "--yes"]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("main must exactly match origin/main");
    expect(npmCalls(result)).toEqual([]);
    expect(sandbox.snapshot()).toEqual(before);
    expect(head(sandbox)).toBe(startHead);
    expect(status(sandbox)).toBe("");
  });

  releaseTest("restores the release files when a check fails after the bump", async (sandbox) => {
    const before = sandbox.snapshot();
    const startHead = head(sandbox);
    sandbox.setState({ npmFail: "run check:package" });

    const result = await sandbox.release(["patch", "--yes"]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("npm run check:package failed");
    expect(result.stderr).not.toContain("release commit was kept");
    expect(npmCalls(result)).toContain("version patch --no-git-tag-version --ignore-scripts");
    expect(sandbox.snapshot()).toEqual(before);
    expect(status(sandbox)).toBe("");
    expect(head(sandbox)).toBe(startHead);
  });

  releaseTest(
    "restores the release files when there is no terminal to confirm on",
    async (sandbox) => {
      const before = sandbox.snapshot();

      const result = await sandbox.release(["patch"]);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Confirmation requires an interactive terminal");
      expect(sandbox.snapshot()).toEqual(before);
      expect(status(sandbox)).toBe("");
      expect(subject(sandbox)).toBe("Initial commit");
    },
  );

  releaseTest("restores the release files when Ctrl-C stops the build", async (sandbox) => {
    const before = sandbox.snapshot();
    sandbox.setState({ npmInterrupt: "run build" });

    const result = await sandbox.release(["patch", "--yes"]);

    // The child dies of the signal; the tool restores and exits as a shell
    // reports an interrupt, not as a failed build.
    expect(result.status).toBe(130);
    expect(result.stderr).toContain("Interrupted by SIGINT");
    expect(result.stderr).not.toContain("failed");
    expect(sandbox.snapshot()).toEqual(before);
    expect(status(sandbox)).toBe("");
    expect(subject(sandbox)).toBe("Initial commit");
  });

  releaseTest("stops on Ctrl-C while waiting for the CI run to appear", async (sandbox) => {
    // No run is ever listed, so the tool would otherwise poll for five minutes.
    sandbox.setState({ ci: null, ghInterrupt: "run list" });

    const result = await sandbox.release(["patch", "--yes"]);

    expect(result.status).toBe(130);
    expect(result.stderr).toContain("Interrupted by SIGINT");
    expect(result.stderr).toContain("The release commit was kept");
    expect(ghCalls(result).filter((call) => call.startsWith("run list"))).toHaveLength(1);
    // The pushed release commit stays for `resume`; nothing was tagged.
    expect(subject(sandbox)).toBe("Release 1.2.4");
    expect(sandbox.originRef("refs/heads/main")).toBe(head(sandbox));
    expect(sandbox.originRef("refs/tags/v1.2.4")).toBeNull();
  });
});

describe.concurrent("resuming a release", { timeout: 60_000 }, () => {
  releaseTest(
    "tags a kept release commit once its CI passes, without pushing it again",
    async (sandbox) => {
      await keepReleaseCommitAfterFailedCi(sandbox);
      const releaseSha = head(sandbox);
      expect(sandbox.originRef("refs/heads/main")).toBe(releaseSha);
      expect(sandbox.originRef("refs/tags/v1.2.4")).toBeNull();

      const result = await sandbox.release(["resume"]);

      expect(result.status, result.stderr).toBe(0);
      expect(head(sandbox)).toBe(releaseSha);
      expectTagOnOrigin(sandbox, "v1.2.4", releaseSha);
      expect(npmCalls(result)).toEqual(["run typecheck", "test", "run build", "run check:package"]);
    },
  );

  releaseTest("pushes a kept release commit that never reached origin", async (sandbox) => {
    sandbox.rejectPushes(true);
    const first = await sandbox.release(["patch", "--yes"]);
    expect(first.status).toBe(1);
    expect(first.stderr).toContain("git push origin main failed");
    expect(first.stderr).toContain("The release commit was kept");
    const releaseSha = head(sandbox);
    expect(subject(sandbox)).toBe("Release 1.2.4");
    expect(sandbox.originRef("refs/heads/main")).not.toBe(releaseSha);

    sandbox.rejectPushes(false);
    const result = await sandbox.release(["resume"]);

    expect(result.status, result.stderr).toBe(0);
    expect(sandbox.originRef("refs/heads/main")).toBe(releaseSha);
    expectTagOnOrigin(sandbox, "v1.2.4", releaseSha);
  });

  releaseTest("refuses when HEAD is not the release commit", async (sandbox) => {
    const result = await sandbox.release(["resume"]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("HEAD is not the “Release 1.2.3” commit");
    expect(npmCalls(result)).toEqual([]);
    expect(sandbox.originRef("refs/tags/v1.2.3")).toBeNull();
  });

  releaseTest(
    "refuses when origin/main has moved past the kept release commit",
    async (sandbox) => {
      await keepReleaseCommitAfterFailedCi(sandbox);
      sandbox.pushFromElsewhere("Land something elsewhere");

      const result = await sandbox.release(["resume"]);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("main has diverged from origin/main (behind 1, ahead 0)");
      expect(npmCalls(result)).toEqual([]);
      expect(sandbox.originRef("refs/tags/v1.2.4")).toBeNull();
    },
  );

  releaseTest("refuses to move a tag that already names another commit", async (sandbox) => {
    await keepReleaseCommitAfterFailedCi(sandbox);
    const releaseSha = head(sandbox);
    sandbox.git(["tag", "-a", "v1.2.4", "-m", "elsewhere", "HEAD~1"]);

    const result = await sandbox.release(["resume"]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("v1.2.4 already points to");
    expect(result.stderr).toContain(`not ${releaseSha}; it will not be moved`);
    expect(sandbox.originRef("refs/tags/v1.2.4")).toBeNull();
  });
});
