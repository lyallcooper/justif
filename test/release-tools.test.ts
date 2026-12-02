import { describe, expect, it } from "vitest";
import {
  extractReleaseNotes,
  getUnreleasedNotes,
  promoteUnreleased,
  validateReleaseMetadata,
} from "../tools/release-metadata.mjs";
import { synchronizeReadme } from "../tools/sync-version.mjs";
import {
  collectPublishedTargets,
  legacyTypeResolutionProblems,
  resolveTypesVersions,
  unexportedModuleProblems,
  validatePackResult,
} from "../tools/check-package.mjs";
import { comparePublishedIntegrity } from "../tools/publish-release.mjs";
import { selectCiRun } from "../tools/wait-for-ci.mjs";

const changelog = `# Changelog

## Unreleased

- Fixed a release problem.

## 1.2.3 (2026-07-20)

- Previous work.
`;

describe("release changelog metadata", () => {
  it("promotes Unreleased and recreates an empty section", () => {
    const promoted = promoteUnreleased(changelog, "1.2.4", "2026-07-25");

    expect(promoted).toContain(
      "## Unreleased\n\n## 1.2.4 (2026-07-25)\n\n- Fixed a release problem.",
    );
    expect(extractReleaseNotes(promoted, "1.2.4")).toBe(
      "- Fixed a release problem.",
    );
    expect(() => getUnreleasedNotes(promoted)).toThrow(
      "no notes under “Unreleased”",
    );
  });

  it("rejects missing notes and duplicate release versions", () => {
    expect(() =>
      getUnreleasedNotes("# Changelog\n\n## Unreleased\n\n## 1.0.0 (2026-01-01)\n"),
    ).toThrow("no notes");
    expect(() => promoteUnreleased(changelog, "1.2.3", "2026-07-25")).toThrow(
      "already contains",
    );
  });

  it("refuses to promote an Unreleased heading that carries a date", () => {
    const dated = changelog.replace("## Unreleased", "## Unreleased (2026-07-01)");
    expect(dated).not.toBe(changelog);
    expect(() => promoteUnreleased(dated, "1.2.4", "2026-07-25")).toThrow(
      "must not carry a date",
    );
  });

  it("requires the tag, package, changelog, and README pin to agree", () => {
    const readme =
      '<script src="https://cdn.jsdelivr.net/npm/justif@1.2.3/dist/auto.js"></script>';
    expect(
      validateReleaseMetadata({
        tag: "v1.2.3",
        packageVersion: "1.2.3",
        changelog,
        readme,
      }).notes,
    ).toBe("- Previous work.");
    expect(() =>
      validateReleaseMetadata({
        tag: "v1.2.4",
        packageVersion: "1.2.3",
        changelog,
        readme,
      }),
    ).toThrow("does not match");
    expect(() =>
      validateReleaseMetadata({
        tag: "v1.2.3",
        packageVersion: "1.2.3",
        changelog,
        readme: readme.replace("@1.2.3", "@1.2.2"),
      }),
    ).toThrow("README.md CDN pin");
  });

  it("pins repository images to the release tag", () => {
    const notes = `<picture>
  <source type="image/avif" srcset="docs/images/example.avif">
  <img src="docs/images/example.png" alt="Example">
</picture>

![Another example](docs/images/another.png)`;
    const releaseChangelog = changelog.replace("- Previous work.", notes);
    const rewritten = validateReleaseMetadata({
      tag: "v1.2.3",
      packageVersion: "1.2.3",
      changelog: releaseChangelog,
      readme:
        '<script src="https://cdn.jsdelivr.net/npm/justif@1.2.3/dist/auto.js"></script>',
    }).notes;
    const assetRoot =
      "https://raw.githubusercontent.com/lyallcooper/justif/v1.2.3/docs/images/";

    expect(rewritten).toContain(`srcset="${assetRoot}example.avif"`);
    expect(rewritten).toContain(`src="${assetRoot}example.png"`);
    expect(rewritten).toContain(`](${assetRoot}another.png)`);
    expect(releaseChangelog).toContain('src="docs/images/example.png"');
  });
});

describe("README release synchronization", () => {
  it("updates the version, crossorigin, and SRI deterministically", () => {
    const asset = new TextEncoder().encode("built artifact");
    const original = `<script
  src="https://cdn.jsdelivr.net/npm/justif@1.2.3/dist/auto.js"
  integrity="sha384-stale"
></script>`;

    const first = synchronizeReadme(original, "1.2.4", () => asset);
    expect(first.scriptCount).toBe(1);
    expect(first.updated).toContain("justif@1.2.4");
    expect(first.updated).toMatch(/integrity="sha384-[A-Za-z0-9+/]+=*"/);
    expect(first.updated).toContain('crossorigin="anonymous"');
    expect(
      synchronizeReadme(first.updated, "1.2.4", () => asset).updated,
    ).toBe(first.updated);
  });
});

describe("npm artifact validation", () => {
  const packageJson = {
    name: "justif",
    version: "1.2.3",
    types: "./dist/index.d.ts",
    exports: {
      ".": {
        types: "./dist/index.d.ts",
        default: "./dist/index.js",
      },
    },
    unpkg: "./dist/auto.js",
    jsdelivr: "./dist/auto.js",
  };
  const packResult = {
    name: "justif",
    version: "1.2.3",
    filename: "justif-1.2.3.tgz",
    integrity: "sha512-example",
    files: [
      { path: "package.json" },
      { path: "README.md" },
      { path: "LICENSE" },
      { path: "dist/index.d.ts" },
      { path: "dist/index.js" },
      { path: "dist/auto.js" },
    ],
  };

  it("covers every export and CDN entry point", () => {
    expect([...collectPublishedTargets(packageJson)]).toEqual([
      "dist/index.d.ts",
      "dist/index.js",
      "dist/auto.js",
    ]);
    expect(validatePackResult(packResult, packageJson).fileCount).toBe(6);
  });

  it("rejects missing exports and leaked private source", () => {
    expect(() =>
      validatePackResult(
        {
          ...packResult,
          files: packResult.files.filter(
            (file) => file.path !== "dist/index.js",
          ),
        },
        packageJson,
      ),
    ).toThrow("missing published target");
    expect(() =>
      validatePackResult(
        { ...packResult, files: [...packResult.files, { path: "tools/release.mjs" }] },
        packageJson,
      ),
    ).toThrow("private source");
  });

  it("requires node10 type resolution to agree with exports", () => {
    const typed = {
      ...packageJson,
      types: "./dist/index.d.ts",
      exports: {
        ...packageJson.exports,
        "./core": { types: "./dist/core.d.ts", default: "./dist/core.js" },
        "./hyphenate/de": {
          types: "./dist/hyphenate/de.d.ts",
          default: "./dist/hyphenate/de.js",
        },
        "./package.json": "./package.json",
      },
      typesVersions: {
        "*": {
          core: ["./dist/core.d.ts"],
          "hyphenate/*": ["./dist/hyphenate/*.d.ts"],
        },
      },
    };
    expect(resolveTypesVersions(typed.typesVersions, "hyphenate/de")).toBe(
      "dist/hyphenate/de.d.ts",
    );
    expect(legacyTypeResolutionProblems(typed)).toEqual([]);
    expect(
      legacyTypeResolutionProblems({ ...typed, types: undefined }),
    ).toEqual(["types resolves . to nothing, not dist/index.d.ts"]);
    expect(
      legacyTypeResolutionProblems({
        ...typed,
        typesVersions: { "*": { core: ["./dist/core.d.ts"] } },
      }),
    ).toEqual([
      "typesVersions resolves ./hyphenate/de to nothing, not dist/hyphenate/de.d.ts",
    ]);
  });

  it("rejects a packed pattern module that exports does not publish", () => {
    const withModule = {
      ...packageJson,
      exports: {
        ...packageJson.exports,
        "./hyphenate/de": {
          types: "./dist/hyphenate/de.d.ts",
          default: "./dist/hyphenate/de.js",
        },
      },
    };
    const files = new Set(["dist/hyphenate/de.js", "dist/hyphenate/de.d.ts", "dist/hyphenate/liang.js.map"]);
    expect(unexportedModuleProblems(files, withModule)).toEqual([]);
    expect(
      unexportedModuleProblems(new Set([...files, "dist/hyphenate/fr.js", "dist/hyphenate/fr.d.ts"]), withModule),
    ).toEqual([
      'dist/hyphenate/fr.js is packed but exports ./hyphenate/fr does not publish it as "default"',
      'dist/hyphenate/fr.d.ts is packed but exports ./hyphenate/fr does not publish it as "types"',
    ]);
    expect(() =>
      validatePackResult(
        { ...packResult, files: [...packResult.files, { path: "dist/hyphenate/fr.js" }] },
        packageJson,
      ),
    ).toThrow("dist/hyphenate/fr.js is packed");
  });

  it("rejects a sideEffects entry the artifact does not contain", () => {
    expect(
      validatePackResult(packResult, {
        ...packageJson,
        sideEffects: ["./dist/auto.js"],
      }).fileCount,
    ).toBe(6);
    expect(() =>
      validatePackResult(packResult, {
        ...packageJson,
        sideEffects: ["./dist/auto.mjs"],
      }),
    ).toThrow("sideEffects lists ./dist/auto.mjs");
  });

  it("makes publish retries idempotent by integrity", () => {
    expect(comparePublishedIntegrity(null, "sha512-a")).toBe("missing");
    expect(comparePublishedIntegrity("sha512-a", "sha512-a")).toBe("matching");
    expect(comparePublishedIntegrity("sha512-b", "sha512-a")).toBe("conflict");
  });
});

describe("CI release gate", () => {
  it("accepts only the newest push run on main", () => {
    expect(
      selectCiRun([
        {
          databaseId: 1,
          event: "pull_request",
          headBranch: "main",
          createdAt: "2026-07-25T01:00:00Z",
        },
        {
          databaseId: 2,
          event: "push",
          headBranch: "feature",
          createdAt: "2026-07-25T02:00:00Z",
        },
        {
          databaseId: 3,
          event: "push",
          headBranch: "main",
          createdAt: "2026-07-25T03:00:00Z",
        },
        {
          databaseId: 4,
          event: "push",
          headBranch: "main",
          createdAt: "2026-07-25T04:00:00Z",
        },
      ])?.databaseId,
    ).toBe(4);
  });
});
