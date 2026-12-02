import { describe, expect, it } from "vitest";
import tsupConfig from "../tsup.config.js";
import { moduleFor } from "../src/auto-languages.js";
import { LANGUAGES, type Language } from "../src/hyphenation/manifest.js";
import { MODULE_BY_REGION, MODULE_BY_SUBTAG } from "../src/hyphenation/tags.generated.js";
import { resolveTypesVersions } from "../tools/check-package.mjs";
import {
  manifestProblems,
  moduleFileProblems,
  readPackageJson,
  syncedExports,
  syncLanguages,
} from "../tools/sync-languages.mjs";

// Every list of languages outside the manifest is derived from it; these
// tests fail when one has drifted. `npm run sync:languages` repairs all but
// a missing module, which `npm run gen:hyphenation` writes.

const ids = LANGUAGES.map((language) => language.id);
const packageJson = readPackageJson().json;

describe("the hyphenation manifest", () => {
  it("is well formed", () => {
    expect(manifestProblems(LANGUAGES)).toEqual([]);
  });

  // package.json exports in the order the script writes them, the drop-in's
  // tag table, and one module in src/hyphenation/ per entry and no others.
  it("agrees with every file sync-languages checks", () => {
    expect(syncLanguages({ write: false })).toEqual([]);
  });

  it("is what tsup builds into dist/hyphenate/", () => {
    const configs = Array.isArray(tsupConfig) ? tsupConfig : [tsupConfig];
    const built = configs
      .flatMap((config) => Object.keys((config as { entry?: Record<string, string> }).entry ?? {}))
      .filter((entry) => entry.startsWith("hyphenate/"))
      .sort();
    expect(built).toEqual([...ids.map((id) => `hyphenate/${id}`), "hyphenate/liang"].sort());
  });

  it("is what package.json exports under justif/hyphenate/", () => {
    expect(
      Object.keys(packageJson.exports)
        .filter((subpath) => subpath.startsWith("./hyphenate/"))
        .sort(),
    ).toEqual([...ids.map((id) => `./hyphenate/${id}`), "./hyphenate/liang"].sort());
    for (const id of ids) {
      expect(resolveTypesVersions(packageJson.typesVersions, `hyphenate/${id}`)).toBe(
        `dist/hyphenate/${id}.d.ts`,
      );
    }
  });

  it("is the only source of modules the drop-in can load", () => {
    const routed = [
      ...MODULE_BY_SUBTAG.values(),
      ...[...MODULE_BY_REGION.values()].flatMap((map) => [...map.values()]),
    ];
    for (const id of routed) expect(ids).toContain(id);
  });
});

describe("the drop-in's routing", () => {
  it.each(LANGUAGES.map((language) => [language.id, language] as const))(
    "sends %s the tags the manifest gives it",
    (id, { subtags, regions }) => {
      for (const subtag of subtags) {
        if (regions === undefined) {
          expect(moduleFor(subtag)).toBe(id);
          // A region no entry lists falls back to the language's default.
          expect(moduleFor(`${subtag}-AQ`)).toBe(id);
          continue;
        }
        expect(moduleFor(subtag)).not.toBe(id);
        for (const region of regions) {
          expect(moduleFor(`${subtag}-${region.toUpperCase()}`)).toBe(id);
          expect(moduleFor(`${subtag}-Latn-${region}`)).toBe(id);
        }
      }
    },
  );

  it("routes every module the manifest has, and only those", () => {
    const reachable = new Set(
      LANGUAGES.flatMap(({ subtags, regions }) =>
        subtags.flatMap((subtag) => [
          moduleFor(subtag),
          ...(regions ?? []).map((region) => moduleFor(`${subtag}-${region}`)),
        ]),
      ),
    );
    expect([...reachable].sort()).toEqual([...ids].sort());
  });
});

describe("manifest validation", () => {
  const base: Language = {
    id: "xx",
    name: "Example",
    source: { kind: "hyph-utf8", file: "hyph-xx" },
    subtags: ["xx"],
    samples: ["ex-am-ple"],
  };

  it("accepts a well-formed entry", () => {
    expect(manifestProblems([base])).toEqual([]);
  });

  it.each<[string, Language[], string]>([
    ["out of order", [{ ...base, id: "yy", subtags: ["yy"] }, base], "entries are not in id order"],
    ["a repeated id", [base, { ...base, subtags: ["zz"] }], "an id is listed twice"],
    ["an id that is not a language", [{ ...base, id: "manifest" }], "manifest: not a language id"],
    [
      "two defaults for a subtag",
      [base, { ...base, id: "yy" }],
      "xx is the default of both xx and yy",
    ],
    [
      "one region claimed twice",
      [
        { ...base, id: "xx-aa", regions: ["aa"] },
        { ...base, id: "xx-bb", regions: ["aa"] },
      ],
      "xx-aa goes to both xx-aa and xx-bb",
    ],
    [
      "a region in the wrong form",
      [{ ...base, regions: ["Latn"] }],
      "xx: Latn is not a region subtag",
    ],
    ["no sample with a break", [{ ...base, samples: ["example"] }], "xx: no sample with a break"],
    [
      "an uppercase sample",
      [{ ...base, samples: ["Ex-am-ple"] }],
      'xx: "Ex-am-ple" is not a lowercase word',
    ],
    [
      "an empty sample part",
      [{ ...base, samples: ["ex--ample"] }],
      'xx: "ex--ample" is not a lowercase word',
    ],
  ])("rejects %s", (_case, languages, problem) => {
    expect(manifestProblems(languages).join("\n")).toContain(problem);
  });

  it("finds a module without an entry and an entry without a module", () => {
    expect(
      moduleFileProblems(
        ["liang.ts", "manifest.ts", "tags.generated.ts", "xx.ts", "qq.ts"],
        [base],
      ),
    ).toEqual(["src/hyphenation/qq.ts has no manifest entry"]);
    expect(moduleFileProblems(["liang.ts"], [base])).toEqual(["src/hyphenation/xx.ts is missing"]);
  });

  it("places language exports as one block after the engine's", () => {
    const exports = {
      ".": "./dist/index.js",
      "./hyphenate/zz": "./stale.js",
      "./hyphenate/liang": "./dist/hyphenate/liang.js",
      "./package.json": "./package.json",
    };
    expect(Object.keys(syncedExports(exports, [base]))).toEqual([
      ".",
      "./hyphenate/liang",
      "./hyphenate/xx",
      "./package.json",
    ]);
  });
});
