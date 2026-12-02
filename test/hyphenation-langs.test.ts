import { describe, expect, it } from "vitest";
import { hyphenateDe } from "../src/hyphenation/de.js";
import { hyphenateFr } from "../src/hyphenation/fr.js";
import { hyphenateIt } from "../src/hyphenation/it.js";
import { LANGUAGES } from "../src/hyphenation/manifest.js";
import { hyphenateNb } from "../src/hyphenation/nb.js";
import { hyphenateNn } from "../src/hyphenation/nn.js";
import { hyphenateSk } from "../src/hyphenation/sk.js";
import { exportName } from "../tools/sync-languages.mjs";

type Hyphenate = (word: string) => string[];

/** A manifest entry's module, which must export its hyphenator and nothing else. */
async function load(
  id: string,
): Promise<{ name: string; hyphenate: Hyphenate; exports: string[] }> {
  const module: Record<string, unknown> = await import(`../src/hyphenation/${id}.ts`);
  const name = exportName(id);
  const hyphenate = module[name];
  if (typeof hyphenate !== "function") throw new Error(`${id}.ts does not export ${name}`);
  return { name, hyphenate: hyphenate as Hyphenate, exports: Object.keys(module) };
}

// Every language in the manifest; casing is covered by hyphenation-case.test.ts.
describe.each(LANGUAGES.map((language) => [language.id, language] as const))(
  "%s",
  (id, { samples }) => {
    it("exports its hyphenator under the manifest's name, and nothing else", async () => {
      const { name, exports } = await load(id);
      expect(exports).toEqual([name]);
    });

    // The samples record what the patterns produce now, so that a change to
    // the engine or the data cannot shift any language's breaks unnoticed.
    it("splits its samples as the manifest pins them", async () => {
      const { hyphenate } = await load(id);
      for (const sample of samples) {
        expect(hyphenate(sample.replace(/-/g, "")).join("-")).toBe(sample);
      }
    });

    it("returns a short word whole", async () => {
      const { hyphenate } = await load(id);
      expect(hyphenate("ab")).toEqual(["ab"]);
    });
  },
);

describe("bundled hyph-utf8 languages", () => {
  it("known-correct splits (canonical dictionary hyphenations)", () => {
    expect(hyphenateDe("silbentrennung")).toEqual(["sil", "ben", "tren", "nung"]);
    expect(hyphenateIt("tipografia")).toEqual(["ti", "po", "gra", "fia"]);
    expect(hyphenateFr("typographie")).toEqual(["ty", "po", "gra", "phie"]);
  });

  it("applies capitalised exception entries (nb's proper names)", () => {
    // The nb exception list spells names capitalised ("Helmut", "Arm-strong");
    // the entries must still take effect on lowercase words.
    expect(hyphenateNb("helmut")).toEqual(["helmut"]);
    expect(hyphenateNb("nielsen")).toEqual(["nielsen"]);
    expect(hyphenateNb("steinar")).toEqual(["steinar"]);
    expect(hyphenateNb("stendhal")).toEqual(["stendhal"]);
    expect(hyphenateNb("armstrong")).toEqual(["arm", "strong"]);
    expect(hyphenateNn("armstrongs")).toEqual(["arm", "strongs"]);
  });

  it("holds exception breaks to the hyphenmins (sk rightmin 3)", () => {
    // The sk list has me-tó-da, me-tó-dy and ne-do-stat-ka-mi; their last
    // breaks would leave two letters, which rightmin 3 forbids.
    expect(hyphenateSk("metóda")).toEqual(["me", "tóda"]);
    expect(hyphenateSk("metódy")).toEqual(["me", "tódy"]);
    expect(hyphenateSk("nedostatkami")).toEqual(["ne", "do", "stat", "kami"]);
  });

  it("nb and nn share one pattern-data module", () => {
    expect(hyphenateNn).toBe(hyphenateNb);
  });
});
