import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-ignore Release helpers are executable JavaScript tools.
import * as releasePublishing from "../tools/publish-release.mjs";
// @ts-ignore A JavaScript helper: the project has no Node type declarations.
import { createPublishSandbox } from "./helpers/publish-sandbox.mjs";
const { parseArgs } = releasePublishing;

type Sandbox = {
  tarball: string;
  integrity: string;
  tamper(): void;
  publish(
    published: string | null,
    spec?: string,
  ): { status: number | null; output: string; calls: string[][] };
  cleanup(): void;
};

let sandbox: Sandbox;
beforeEach(() => {
  sandbox = createPublishSandbox();
});
afterEach(() => {
  sandbox.cleanup();
});

const commands = (calls: string[][]) => calls.map(([command]) => command);

describe("publishing the release tarball", () => {
  it("publishes a missing version without lifecycle scripts", () => {
    const result = sandbox.publish(null);
    expect(result.output).toContain("visible with the expected integrity");
    expect(result.status).toBe(0);
    expect(commands(result.calls)).toEqual(["view", "publish", "view"]);
    expect(result.calls[0]).toEqual([
      "view",
      "justif@1.2.3",
      "dist.integrity",
      "--json",
    ]);
    expect(result.calls[1]).toEqual([
      "publish",
      sandbox.tarball,
      "--access",
      "public",
      "--ignore-scripts",
    ]);
  });

  it("treats a version already published with this integrity as done", () => {
    const result = sandbox.publish(sandbox.integrity);
    expect(result.status).toBe(0);
    expect(result.output).toContain("already published with the expected integrity");
    expect(commands(result.calls)).toEqual(["view"]);
  });

  it("refuses a version already published with other bytes", () => {
    const result = sandbox.publish("sha512-somethingelse");
    expect(result.status).toBe(1);
    expect(result.output).toContain("already exists with integrity");
    expect(commands(result.calls)).toEqual(["view"]);
  });

  it("refuses a tarball that is not the one that was packed", () => {
    sandbox.tamper();
    const result = sandbox.publish(null);
    expect(result.status).toBe(1);
    expect(result.output).toContain("recorded when it was packed");
    expect(result.calls).toEqual([]);
  });

  it("requires a well-formed package spec", () => {
    const base = ["--tarball", "a.tgz", "--integrity", "sha512-a"];
    expect(() => parseArgs(base)).toThrow("Usage");
    expect(() => parseArgs([...base, "--spec", "justif@"])).toThrow(
      "Invalid package spec",
    );
    expect(parseArgs([...base, "--spec", "justif@1.2.3-rc.1"]).spec).toBe(
      "justif@1.2.3-rc.1",
    );
  });
});
