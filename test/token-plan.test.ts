import { describe, expect, it } from "vitest";
import { JunctionBreak } from "../src/core/break-rules.js";
import { TokenPlan } from "../src/core/token-plan.js";
import { hyphenateEnUS } from "../src/hyphenation/en-us.js";
import type { Hyphenate } from "../src/core/types.js";

/** Splits every word after its third letter, so expected fragments are obvious. */
const afterThree: Hyphenate = (w) => (w.length > 3 ? [w.slice(0, 3), w.slice(3)] : [w]);

const NAMES = ["", "hyphen", "dash", "near", "zwsp"] as const;

/** The live plan as "fragment|break" pairs, plus the hyphenator flag on hyphen breaks. */
function planOf(
  token: string,
  { nowrap = false, noHyphens = false, hyphenate = undefined as Hyphenate | undefined } = {},
  plan = new TokenPlan(),
): string[] {
  plan.plan(token, nowrap, noHyphens, hyphenate);
  const out: string[] = [];
  for (let q = 0; q < plan.count; q++) {
    const after = plan.after[q]!;
    const flag = after === JunctionBreak.Hyphen ? (plan.fromHyphenator[q] ? "*" : "") : "";
    out.push(`${plan.text[q]}|${NAMES[after]}${flag}`);
  }
  return out;
}

describe("TokenPlan", () => {
  it("keeps an unbreakable token whole", () => {
    expect(planOf("word")).toEqual(["word|"]);
    expect(planOf("word", { hyphenate: afterThree })).toEqual(["word|"]);
  });

  it("splits at hyphenator points, flagged as the hyphenator's", () => {
    expect(planOf("wonderful", { hyphenate: afterThree })).toEqual(["won|hyphen*", "derful|"]);
    expect(planOf("hyphenation", { hyphenate: hyphenateEnUS }).join(" ")).toBe(
      "hy|hyphen* phen|hyphen* ation|",
    );
  });

  it("keeps leading and trailing punctuation on the outer fragments", () => {
    expect(planOf("(wonderful),", { hyphenate: afterThree })).toEqual([
      "(won|hyphen*",
      "derful),|",
    ]);
  });

  it("honours soft hyphens instead of the hyphenator, unflagged", () => {
    expect(planOf("won­derful", { hyphenate: afterThree })).toEqual([
      "won|hyphen",
      "derful|",
    ]);
  });

  it("strips soft hyphens under hyphens: none and inside nowrap", () => {
    expect(planOf("won­derful", { noHyphens: true, hyphenate: afterThree })).toEqual([
      "wonderful|",
    ]);
    expect(planOf("won­der-ful", { nowrap: true, hyphenate: afterThree })).toEqual([
      "wonder-ful|",
    ]);
  });

  it("plans nothing for a token with no measurable text", () => {
    expect(planOf("­")).toEqual([]);
    expect(planOf("­­", { noHyphens: true })).toEqual([]);
  });

  it("classifies dash junctions", () => {
    expect(planOf("self-made")).toEqual(["self-|dash", "made|"]);
    expect(planOf("1914–1918")).toEqual(["1914–|near", "1918|"]);
    // A sign, a flag, an opening bracket and a closing mark take no break.
    expect(planOf("-5")).toEqual(["-|", "5|"]);
    expect(planOf("--verbose")).toEqual(["--|", "verbose|"]);
    expect(planOf("(-5)")).toEqual(["(-|", "5)|"]);
    expect(planOf("AAA–,")).toEqual(["AAA–|", ",|"]);
  });

  it("hyphenates each side of a dash-joined compound on its own", () => {
    expect(planOf("wonderful-wonderful", { hyphenate: afterThree })).toEqual([
      "won|hyphen*",
      "derful-|dash",
      "won|hyphen*",
      "derful|",
    ]);
  });

  it("breaks after an interior run of zero-width spaces, never at the edges", () => {
    expect(planOf("one​​two")).toEqual(["one​​|zwsp", "two|"]);
    expect(planOf("​one​")).toEqual(["​one​|"]);
    // A segment of nothing but a soft hyphen has no box to break in front of.
    expect(planOf("one​­")).toEqual(["one​|"]);
  });

  it("leaves no stale state between tokens", () => {
    const plan = new TokenPlan();
    planOf("wonderful-wonderful", { hyphenate: afterThree }, plan);
    expect(planOf("cat", {}, plan)).toEqual(["cat|"]);
    expect(planOf("­", {}, plan)).toEqual([]);
  });
});
