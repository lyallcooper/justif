import { describe, expect, it } from "vitest";
import { INF_PENALTY } from "../src/core/badness.js";
import { buildItems, textMakesBox } from "../src/core/items.js";
import {
  type BuildOptions,
  defaultBuildOptions,
  type Glue,
  type Item,
  ItemType,
} from "../src/core/types.js";
import { hangingPunctuation, latinProtrusion } from "../src/core/protrusion.js";
import { hyphenateCa } from "../src/hyphenation/ca.js";
import { hyphenateDe } from "../src/hyphenation/de.js";
import { hyphenateEl } from "../src/hyphenation/el.js";
import { hyphenateEnUS } from "../src/hyphenation/en-us.js";
import { hyphenateFr } from "../src/hyphenation/fr.js";
import { hyphenateIt } from "../src/hyphenation/it.js";
import { hyphenateRu } from "../src/hyphenation/ru.js";
import { hyphenateUk } from "../src/hyphenation/uk.js";
import { charWidth, kernedMeasure, mockMeasure, mockRun } from "./helpers/mock.js";

function build(text: string, opts: Partial<BuildOptions> = {}) {
  return buildItems(
    [{ text, run: 0 }],
    [mockRun()],
    { ...defaultBuildOptions, ...opts },
    mockMeasure,
  );
}

function shape(items: Item[]): string {
  return items
    .map((it) => {
      if (it.type === ItemType.Box) return `box(${it.text})`;
      if (it.type === ItemType.Glue) return it.stretchFil > 0 ? "fil" : "glue";
      return `pen(${it.penalty})`;
    })
    .join(" ");
}

describe("buildItems", () => {
  it("builds box/glue alternation with the parfillskip tail", () => {
    const para = build("one two");
    expect(shape(para.items)).toBe("box(one) glue box(two) pen(10000) fil pen(-10000)");
  });

  it("collapses runs of whitespace and ignores leading/trailing space", () => {
    const para = build("  one \t\n two  ");
    expect(shape(para.items)).toBe("box(one) glue box(two) pen(10000) fil pen(-10000)");
  });

  it("merges whitespace across run boundaries", () => {
    const para = buildItems(
      [
        { text: "one ", run: 0 },
        { text: " two", run: 0 },
      ],
      [mockRun()],
      defaultBuildOptions,
      mockMeasure,
    );
    expect(shape(para.items)).toBe("box(one) glue box(two) pen(10000) fil pen(-10000)");
  });

  it("preserves fixed-width space separators as measured boxes", () => {
    const para = build("one\u2002two\u2003three", { protrusion: {} });
    expect(shape(para.items)).toBe(
      "box(one) box(\u2002) pen(0) box(two) box(\u2003) pen(0) box(three) pen(10000) fil pen(-10000)",
    );
    const spaces = para.items.filter(
      (item) => item.type === ItemType.Box && item.otherSpace === true,
    );
    expect(spaces).toHaveLength(2);
    expect(spaces[0]).toMatchObject({ text: "\u2002", width: 8, rp: 8 });
    expect(spaces[1]).toMatchObject({ text: "\u2003", width: 16, rp: 16 });
    const breaks = para.items.filter(
      (item) => item.type === ItemType.Penalty && item.fixedSpace === true,
    );
    expect(breaks).toHaveLength(2);
  });

  it("hangs fixed-width spaces independently of optical protrusion", () => {
    const para = build("one\u2003two", { protrusion: false });
    const space = para.items.find((item) => item.type === ItemType.Box && item.otherSpace === true);
    expect(space).toMatchObject({ text: "\u2003", width: 16, rp: 16 });
  });

  it("guards an ordinary-space break before a fixed-width separator", () => {
    const para = build("AAAA \u2003BBBB");
    expect(shape(para.items)).toBe(
      "box(AAAA) pen(10000) glue box(\u2003) pen(0) box(BBBB) pen(10000) fil pen(-10000)",
    );
    const glue = para.items.find(
      (item) => item.type === ItemType.Glue && item.fixedSpaceInitial === true,
    );
    const space = para.items.find((item) => item.type === ItemType.Box && item.otherSpace === true);
    expect(glue).toMatchObject({ width: 4, stretch: 2, shrink: 4 / 3 });
    expect(space).toMatchObject({ rp: 20, hangStretch: 2, hangShrink: 4 / 3 });
  });

  it("chains a separator run across an interior collapsible space", () => {
    const para = build("AAAA\u2003 \u2003BBBB");
    // One break opportunity for the whole run, after the second separator:
    // the interior fixedSpace penalty is removed when the run continues.
    expect(shape(para.items)).toBe(
      "box(AAAA) box(\u2003) pen(10000) glue box(\u2003) pen(0) box(BBBB) pen(10000) fil pen(-10000)",
    );
    const spaces = para.items.filter(
      (item) => item.type === ItemType.Box && item.otherSpace === true,
    );
    expect(spaces[0]).toMatchObject({ width: 16, rp: 16 });
    // The final separator hangs the complete run — both separators plus the
    // collapsible space — with the glue's flex frozen out of the line.
    expect(spaces[1]).toMatchObject({
      width: 16,
      rp: 36,
      hangStretch: 2,
      hangShrink: 4 / 3,
    });
  });

  it("hangs an adjacent fixed-width separator run at its final boundary", () => {
    const para = build("one\u2003\u2003two");
    expect(shape(para.items)).toContain("box(\u2003) box(\u2003) pen(0)");
    const spaces = para.items.filter(
      (item) => item.type === ItemType.Box && item.otherSpace === true,
    );
    expect(spaces[0]).toMatchObject({ width: 16, rp: 16 });
    expect(spaces[1]).toMatchObject({ width: 16, rp: 32 });
  });

  it("keeps figure and narrow no-break spaces unbreakable", () => {
    const para = build("one\u2007two\u202Fthree");
    expect(shape(para.items)).toBe(
      "box(one) box(\u2007) box(two\u202Fthree) pen(10000) fil pen(-10000)",
    );
    const spaces = para.items.filter(
      (item) => item.type === ItemType.Box && item.otherSpace === true,
    );
    expect(spaces).toHaveLength(1);
  });

  it("offers no break on either side of a figure space, inside a separator run too", () => {
    // UAX #14 GL: no break after U+2007 whatever follows, so a run it ends
    // keeps no boundary of its own, and one it opens breaks only after the
    // complete run. The space after it remains an ordinary break.
    expect(shape(build("1\u20072\u2007\u20073").items)).toBe(
      "box(1) box(\u2007) box(2) box(\u2007) box(\u2007) box(3) pen(10000) fil pen(-10000)",
    );
    expect(shape(build("a\u2002\u2007b").items)).toBe(
      "box(a) box(\u2002) box(\u2007) box(b) pen(10000) fil pen(-10000)",
    );
    expect(shape(build("a\u2007\u2002b").items)).toBe(
      "box(a) box(\u2007) box(\u2002) pen(0) box(b) pen(10000) fil pen(-10000)",
    );
    expect(shape(build("a\u2007 b").items)).toBe(
      "box(a) box(\u2007) glue box(b) pen(10000) fil pen(-10000)",
    );
  });

  it("keeps engine-divergent control whitespace inside measured boxes", () => {
    const para = build("one\u000Btwo\u000Cthree");
    expect(shape(para.items)).toBe("box(one\u000Btwo\u000Cthree) pen(10000) fil pen(-10000)");
  });

  it("joins words split across runs without glue", () => {
    const para = buildItems(
      [
        { text: "beau", run: 0 },
        { text: "tiful rest", run: 0 },
      ],
      [mockRun()],
      defaultBuildOptions,
      mockMeasure,
    );
    expect(shape(para.items)).toBe(
      "box(beau) box(tiful) glue box(rest) pen(10000) fil pen(-10000)",
    );
  });

  it("keeps floated first-letter text but excludes it from inline-flow metrics", () => {
    const run = mockRun();
    const para = buildItems(
      [{ text: "Among friends", run: 0, flowExclusion: { start: 0, end: 1 } }],
      [run],
      {
        ...defaultBuildOptions,
        tracking: { max: 0.03, shrink: 0.03 },
      },
      kernedMeasure,
    );
    const first = para.items.find((item) => item.type === ItemType.Box)!;
    expect(first.text).toBe("Among");
    expect(first.width).toBeCloseTo(kernedMeasure.width("mong", run));
    expect(first.flowChars).toBe(4);
    expect(first.flowExclusion).toEqual({ start: 0, end: 1 });
    expect(first.trackStretch).toBeCloseTo(first.width * 0.03);
  });

  it("keeps the collapsed source space after a one-letter floated word at zero width", () => {
    const para = buildItems(
      [{ text: "A story begins", run: 0, flowExclusion: { start: 0, end: 1 } }],
      [mockRun()],
      defaultBuildOptions,
      mockMeasure,
    );
    const boxes = para.items.filter((item) => item.type === ItemType.Box);
    expect(boxes[0]).toMatchObject({
      text: "A",
      width: 0,
      flowChars: 0,
      flowExclusion: { start: 0, end: 1 },
    });
    expect(boxes[1]!.text).toBe("story");
    const leadingGlue = para.items.find(
      (item) => item.type === ItemType.Glue && item.stretchFil === 0,
    )!;
    expect(leadingGlue).toMatchObject({ width: 0, stretch: 0, shrink: 0 });
    expect(para.items[para.items.indexOf(leadingGlue) - 1]).toMatchObject({
      type: ItemType.Penalty,
      penalty: 10000,
    });
  });

  it("turns soft hyphens into flagged penalties carrying the hyphen width", () => {
    const para = build("beau­tiful");
    expect(shape(para.items)).toBe("box(beau) pen(50) box(tiful) pen(10000) fil pen(-10000)");
    const pen = para.items[1]!;
    if (pen.type !== ItemType.Penalty) throw new Error("expected penalty");
    expect(pen.width).toBe(charWidth("-"));
    expect(pen.flagged).toBe(true);
    // Soft hyphens are author-provided: available in pass 1, unlike
    // hyphenator-inserted breaks.
    expect(pen.hyphen).toBe(false);
  });

  it("allows zero-width flagged breaks after explicit hyphens", () => {
    const para = build("lime-tree");
    expect(shape(para.items)).toBe("box(lime-) pen(50) box(tree) pen(10000) fil pen(-10000)");
    const pen = para.items[1]!;
    if (pen.type !== ItemType.Penalty) throw new Error("expected penalty");
    expect(pen.width).toBe(0);
    expect(pen.hyphen).toBe(false);
  });

  describe("dashes", () => {
    // Every dash a line may break after takes the same zero-width flagged
    // penalty an explicit hyphen does — no materialized hyphen, since the
    // dash is already box text.
    it.each([
      ["em dash", "soft—hard", "box(soft—) pen(50) box(hard)"],
      ["en dash", "soft–hard", "box(soft–) pen(50) box(hard)"],
      ["U+2010 hyphen", "soft‐hard", "box(soft‐) pen(50) box(hard)"],
    ])("breaks after an %s", (_name, text, expected) => {
      const para = build(text);
      expect(shape(para.items)).toBe(`${expected} pen(10000) fil pen(-10000)`);
      const pen = para.items[1]!;
      if (pen.type !== ItemType.Penalty) throw new Error("expected penalty");
      expect(pen.width).toBe(0);
      expect(pen.flagged).toBe(true);
      expect(pen.hyphen).toBe(false); // not hyphenation: available in pass 1
    });

    it.each([
      ["U+2011 non-breaking hyphen", "soft‑hard"],
      ["U+2012 figure dash", "soft‒hard"],
      ["U+2015 horizontal bar", "soft―hard"],
    ])("never breaks at a %s", (_name, text) => {
      const para = build(text);
      expect(shape(para.items)).toBe(`box(${text}) pen(10000) fil pen(-10000)`);
    });

    it("breaks around a run of dashes but never inside one", () => {
      const para = build("soft——hard");
      expect(shape(para.items)).toBe("box(soft——) pen(50) box(hard) pen(10000) fil pen(-10000)");
    });

    it("takes the dash break penalty from exHyphenPenalty", () => {
      const para = build("soft—hard", { exHyphenPenalty: 77 });
      expect(shape(para.items)).toBe("box(soft—) pen(77) box(hard) pen(10000) fil pen(-10000)");
    });

    it("credits the dash's own protrusion to the break", () => {
      const para = build("soft—hard", { protrusion: { "—": { r: 150 } } });
      const pen = para.items[1]!;
      if (pen.type !== ItemType.Penalty) throw new Error("expected penalty");
      expect(pen.rp).toBeCloseTo((150 / 1000) * charWidth("—"));
    });

    // Numeric ranges are split into chunks (so anything hyphenatable around
    // them still is) and the junction is priced near-prohibitively rather
    // than forbidden outright: the digit test is per junction, so a long
    // chain of them would otherwise be one unbreakable unit.
    it.each([
      ["en dash", "1914–1918", "box(1914–) pen(9999) box(1918)"],
      ["em dash", "1914—1918", "box(1914—) pen(9999) box(1918)"],
      ["hyphen-minus", "1914-1918", "box(1914-) pen(9999) box(1918)"],
      ["ISO date", "2026-08-06", "box(2026-) pen(9999) box(08-) pen(9999) box(06)"],
      ["ISBN", "0-13-2", "box(0-) pen(9999) box(13-) pen(9999) box(2)"],
    ])("prices a numeric range near-prohibitively across an %s", (_name, text, expected) => {
      const para = build(text);
      expect(shape(para.items)).toBe(`${expected} pen(10000) fil pen(-10000)`);
      const pen = para.items[1]!;
      if (pen.type !== ItemType.Penalty) throw new Error("expected penalty");
      expect(pen.penalty).toBeLessThan(INF_PENALTY);
      expect(pen.width).toBe(0); // no hyphen materialized: the dash is box text
    });

    it("still breaks a dash between a digit and a letter", () => {
      const para = build("1914–style");
      expect(shape(para.items)).toBe("box(1914–) pen(50) box(style) pen(10000) fil pen(-10000)");
    });

    it("offers no dash break in front of punctuation that cannot open a line", () => {
      const para = build("soft—, hard");
      expect(shape(para.items)).toBe("box(soft—) box(,) glue box(hard) pen(10000) fil pen(-10000)");
    });

    // A CLOSING bracket or quote can end a line, so the break survives there.
    it.each([
      ["a closing quote", "said\u201d\u2014then", "box(said\u201d\u2014) pen(50) box(then)"],
      ["a closing paren", "(aside)—then", "box((aside)—) pen(50) box(then)"],
    ])("keeps the dash break after %s", (_name, text, expected) => {
      expect(shape(build(text).items)).toBe(`${expected} pen(10000) fil pen(-10000)`);
    });

    it("hyphenates both sides of a dash-joined compound", () => {
      const hyphenate = (w: string) => w.match(/.{1,3}/g) ?? [w];
      expect(shape(build("bramble—thicket", { hyphenate }).items)).toBe(
        "box(bra) pen(50) box(mbl) pen(50) box(e—) pen(50) " +
          "box(thi) pen(50) box(cke) pen(50) box(t) pen(10000) fil pen(-10000)",
      );
      // The hyphen-minus form, unchanged, for comparison.
      expect(shape(build("bramble-thicket", { hyphenate }).items)).toBe(
        "box(bra) pen(50) box(mbl) pen(50) box(e-) pen(50) " +
          "box(thi) pen(50) box(cke) pen(50) box(t) pen(10000) fil pen(-10000)",
      );
    });

    it("prices the space before a dash-initial token off the front of a line", () => {
      const para = build("Moscow — the");
      expect(shape(para.items)).toBe(
        "box(Moscow) pen(9999) glue box(—) glue box(the) pen(10000) fil pen(-10000)",
      );
      const pen = para.items[1]!;
      if (pen.type !== ItemType.Penalty) throw new Error("expected penalty");
      // Steep but finite: an absolute ban would overflow a narrow measure.
      expect(pen.penalty).toBeLessThan(INF_PENALTY);
      expect(pen.flagged).toBe(false);
      expect(pen.width).toBe(0);
    });

    it("prices the space before any dash-initial token, not just a lone dash", () => {
      expect(shape(build("Moscow —the").items)).toBe(
        "box(Moscow) pen(9999) glue box(—) box(the) pen(10000) fil pen(-10000)",
      );
    });

    // A dash with nothing before it but dashes, or a character that cannot end
    // a line, is not joining two words: it offers no break of its own, leaving
    // adjacent unbreakable boxes. A bracket must not make "(-5)" breakable
    // where "-5" is not.
    it.each([
      ["a sign", "down -5 degrees", "box(down) pen(9999) glue box(-) box(5) glue box(degrees)"],
      [
        "a CLI flag",
        "run --verbose now",
        "box(run) pen(9999) glue box(--) box(verbose) glue box(now)",
      ],
      ["a dialogue dash", "—Yes", "box(—) box(Yes)"],
      [
        "a parenthesized negative",
        "loss (-5) here",
        "box(loss) glue box((-) box(5)) glue box(here)",
      ],
      ["interval notation", "over [-1,1] now", "box(over) glue box([-) box(1,1]) glue box(now)"],
      ["a quoted dialogue dash", "“—Yes”", "box(“—) box(Yes”)"],
      ["a guillemet", "«—Oui", "box(«—) box(Oui)"],
    ])("stands off %s", (_name, text, expected) => {
      expect(shape(build(text).items)).toBe(`${expected} pen(10000) fil pen(-10000)`);
    });

    it("does not weaken the nowrap prohibition at a dash-initial token", () => {
      const para = buildItems(
        [{ text: "Moscow — the", run: 0, atomicKey: 3 }],
        [mockRun()],
        defaultBuildOptions,
        mockMeasure,
      );
      expect(shape(para.items)).toBe(
        "box(Moscow) pen(10000) glue box(—) pen(10000) glue box(the) " +
          "pen(10000) fil pen(-10000)",
      );
    });
  });

  it("uses the hyphenator on long-enough letter cores, preserving case and punctuation", () => {
    const calls: string[] = [];
    const para = build('"Wonderful," said', {
      hyphenate: (w) => {
        calls.push(w);
        return [w.slice(0, 3), w.slice(3)];
      },
    });
    expect(calls).toEqual(["wonderful"]);
    expect(shape(para.items)).toBe(
      'box("Won) pen(50) box(derful,") glue box(said) pen(10000) fil pen(-10000)',
    );
    const pen = para.items[1]!;
    if (pen.type !== ItemType.Penalty) throw new Error("expected penalty");
    expect(pen.hyphen).toBe(true); // masked in pass 1
  });

  describe("words joined by an apostrophe", () => {
    const fragments = (text: string, hyphenate: (w: string) => readonly string[]) =>
      build(text, { hyphenate })
        .items.filter((it) => it.type === ItemType.Box)
        .map((it) => (it as Extract<Item, { type: typeof ItemType.Box }>).text);

    it.each([
      ["l\u2019organisation", hyphenateFr, ["l\u2019or", "ga", "ni", "sa", "tion"]],
      ["L'organisation", hyphenateFr, ["L'or", "ga", "ni", "sa", "tion"]],
      ["dell'amministrazione", hyphenateIt, ["dell'am", "mi", "ni", "stra", "zio", "ne"]],
      ["l\u2019administració", hyphenateCa, ["l\u2019ad", "mi", "nis", "tra", "ció"]],
      [
        "«\u00A0l\u2019organisation\u00A0»",
        hyphenateFr,
        ["«\u00A0l\u2019or", "ga", "ni", "sa", "tion\u00A0»"],
      ],
      // Both sides, when the part before the apostrophe is long enough.
      ["quelqu\u2019organisation", hyphenateFr, ["quel", "qu\u2019or", "ga", "ni", "sa", "tion"]],
    ])("hyphenates %s after the elision, never at it", (text, hyphenate, expected) => {
      expect(fragments(text, hyphenate)).toEqual(expected);
    });

    it("hands the hyphenator each part on its own", () => {
      const calls: string[] = [];
      build("Quelqu\u2019Organisation dell'amministrazione", {
        hyphenate: (w) => {
          calls.push(w);
          return [w];
        },
      });
      expect(calls).toEqual(["quelqu", "organisation", "amministrazione"]);
    });

    it("leaves English possessives and contractions with ordinary breaks only", () => {
      expect(fragments("typography\u2019s", hyphenateEnUS)).toEqual([
        "ty",
        "pog",
        "ra",
        "phy\u2019s",
      ]);
      expect(fragments("typography's", hyphenateEnUS)).toEqual(["ty", "pog", "ra", "phy's"]);
      for (const word of [
        "don\u2019t",
        "shouldn\u2019t",
        "couldn't",
        "o\u2019clock",
        "rock\u2019n\u2019roll",
      ]) {
        expect(fragments(word, hyphenateEnUS)).toEqual([word]);
      }
    });
  });

  describe("decomposed (NFD) words", () => {
    const fragments = (text: string, hyphenate: (w: string) => readonly string[]) =>
      build(text, { hyphenate })
        .items.filter((it) => it.type === ItemType.Box)
        .map((it) => (it as Extract<Item, { type: typeof ItemType.Box }>).text);

    it.each([
      ["German", "Mädchenhandelsschule", hyphenateDe],
      ["Greek", "τυπογραφία", hyphenateEl],
      ["Russian", "действительно", hyphenateRu],
      ["Ukrainian", "україна", hyphenateUk],
      ["French", "élémentaire", hyphenateFr],
    ])("hyphenates %s NFD text where its NFC form breaks", (_name, word, hyphenate) => {
      const nfc = fragments(word, hyphenate);
      expect(nfc.length).toBeGreaterThan(1);
      const nfd = fragments(word.normalize("NFD"), hyphenate);
      // The same breaks, each fragment the source's own (decomposed) text.
      expect(nfd.map((f) => f.normalize("NFC"))).toEqual(nfc);
      expect(nfd.join("")).toBe(word.normalize("NFD"));
    });

    it("hands the hyphenator the NFC lowercase form", () => {
      const calls: string[] = [];
      build("Ma\u0308dchenschule", {
        hyphenate: (w) => {
          calls.push(w);
          return [w];
        },
      });
      expect(calls).toEqual(["mädchenschule"]);
    });

    it("maps breaks onto Vietnamese stacked marks without splitting a base from them", () => {
      // "nghiêng" + "người" with two stacked marks on several vowels.
      const word = "nghiêngngười".normalize("NFD");
      const split = (w: string) => [w.slice(0, 7), w.slice(7)];
      expect(fragments(word, split)).toEqual([
        "nghiêng".normalize("NFD"),
        "người".normalize("NFD"),
      ]);
    });

    it("drops a break that would separate a base letter from a mark NFC keeps apart", () => {
      // q + U+0303 has no precomposed form, so the NFC text still holds the
      // mark as its own code unit: a break in front of it has no source
      // position that keeps the cluster whole.
      const word = "abcq\u0303defgh";
      const everyChar = (w: string) => [...w];
      const out = fragments(word, everyChar);
      expect(out.join("")).toBe(word);
      expect(out).toContain("q\u0303");
      for (const f of out) expect(f.startsWith("\u0303")).toBe(false);
    });

    it("leaves source text exactly as written in every fragment", () => {
      const word = "Ünterstützungsbedürftigkeit".normalize("NFD");
      const out = fragments(word, hyphenateDe);
      expect(out.length).toBeGreaterThan(1);
      expect(out.join("")).toBe(word);
      for (const f of out) expect(f).toBe(f.normalize("NFD"));
    });
  });

  it("does not hyphenate short words", () => {
    const para = build("tiny", { hyphenate: (w) => [w.slice(0, 2), w.slice(2)] });
    expect(shape(para.items)).toBe("box(tiny) pen(10000) fil pen(-10000)");
  });

  it("computes protrusion credits from the table and char advances", () => {
    const para = build("Times one,", {
      protrusion: { T: { l: 100 }, ",": { r: 700 } },
    });
    const first = para.items[0]!;
    const last = para.items[2]!;
    if (first.type !== ItemType.Box || last.type !== ItemType.Box) throw new Error("boxes");
    expect(first.lp).toBeCloseTo((100 / 1000) * charWidth("T"));
    expect(first.rp).toBe(0);
    expect(last.rp).toBeCloseTo((700 / 1000) * charWidth(","));
  });

  it("clamps protrusion to the ink for protrudeInkOnly (monospace) runs", () => {
    const inkMeasure = {
      ...mockMeasure,
      // Wide cells: every glyph has 3px of side bearing on each side.
      inkBearings: () => ({ l: 3, r: 3 }),
    };
    const para = buildItems(
      [{ text: "Times one,", run: 0 }],
      [mockRun({ protrudeInkOnly: true })],
      { ...defaultBuildOptions, protrusion: { T: { l: 900 }, ",": { r: 700 }, "-": { r: 500 } } },
      inkMeasure,
    );
    const first = para.items[0]!;
    const last = para.items[2]!;
    if (first.type !== ItemType.Box || last.type !== ItemType.Box) throw new Error("boxes");
    expect(first.lp).toBe(3); // 900‰ × 10px = 9px table hang, capped at the bearing
    expect(last.rp).toBeCloseTo(2.8); // 700‰ × 4px stays under the 3px bearing: uncapped

    // A full hang is clamped too: no ink may leave the measure in such a run,
    // so the mark keeps its place and the glyph behind it earns nothing.
    const hung = buildItems(
      [{ text: "“Times one,", run: 0 }],
      [mockRun({ protrudeInkOnly: true })],
      { ...defaultBuildOptions, protrusion: { "“": { l: 1000 }, T: { l: 900 } } },
      inkMeasure,
    ).items[0]!;
    if (hung.type !== ItemType.Box) throw new Error("box");
    expect(hung.lp).toBe(3);
  });

  it("caps a PARTIAL line-start hang at ink exit; a full hang clears the advance", () => {
    const inkMeasure = {
      ...mockMeasure,
      inkBearings: () => ({ l: 1, r: 1.5 }),
    };
    const partial = buildItems(
      [{ text: "“One two.”", run: 0 }],
      [mockRun()],
      { ...defaultBuildOptions, protrusion: { "“": { l: 900 }, "”": { r: 1000 } } },
      inkMeasure,
    );
    const first = partial.items[0]!;
    const last = partial.items[2]!;
    if (first.type !== ItemType.Box || last.type !== ItemType.Box) throw new Error("boxes");
    // “ advance 5, 900‰ hang 4.5 → capped at advance − right bearing, so the
    // mark's ink stops at the margin instead of drifting past it.
    expect(first.lp).toBeCloseTo(5 - 1.5);
    // Right side keeps the full hang: the preceding text anchors the margin.
    expect(last.rp).toBeCloseTo(charWidth("”"));

    // At 1000‰ the mark is OUT of the measure, so the cap does not apply:
    // the whole advance hangs and the "O" lands where a bare "One" would.
    const full = buildItems(
      [{ text: "“One two.”", run: 0 }],
      [mockRun()],
      { ...defaultBuildOptions, protrusion: { "“": { l: 1000 }, "”": { r: 1000 } } },
      inkMeasure,
    );
    const fullFirst = full.items[0]!;
    if (fullFirst.type !== ItemType.Box) throw new Error("box");
    expect(fullFirst.lp).toBeCloseTo(charWidth("“"));
  });

  it("a fully hung mark leaves the glyph behind it protruding on its own account", () => {
    // `protrusion` is the composed table (hang overlay applied);
    // `protrusionCredit` is the model underneath it, which is what the glyph
    // behind a hung mark is worth.
    const opts = {
      ...defaultBuildOptions,
      protrusion: { "“": { l: 1000 }, "‘": { l: 1000 }, T: { l: 100 } },
      protrusionCredit: { "‘": { l: 300 }, T: { l: 100 } },
    };
    const box = (text: string) => {
      const item = buildItems([{ text, run: 0 }], [mockRun()], opts, mockMeasure).items[0]!;
      if (item.type !== ItemType.Box) throw new Error("box");
      return item;
    };
    const bare = box("Two");
    expect(bare.lp).toBeCloseTo(0.1 * charWidth("T"));
    // Adding the quote must not move the T: the hang grows by exactly the
    // mark's advance, leaving the T at the same distance from the margin.
    expect(box("“Two").lp).toBeCloseTo(charWidth("“") + bare.lp);
    // EXACTLY ONE mark hangs. A second one is credited from the model, so it
    // takes an ordinary optical depth instead of hanging in turn.
    expect(box("“‘Two").lp).toBeCloseTo(charWidth("“") + 0.3 * charWidth("‘"));
    // A mark alone in its box has nothing behind it to credit.
    expect(box("“").lp).toBeCloseTo(charWidth("“"));
  });

  it("mirrors the rule at the right edge: one mark hangs, its neighbour protrudes", () => {
    const opts = {
      ...defaultBuildOptions,
      protrusion: { "”": { r: 1000 }, ".": { r: 1000 }, t: { r: 80 } },
      protrusionCredit: { ".": { r: 600 }, t: { r: 80 } },
    };
    const rp = (text: string) => {
      const item = buildItems([{ text, run: 0 }], [mockRun()], opts, mockMeasure).items[0]!;
      if (item.type !== ItemType.Box) throw new Error("box");
      return item.rp;
    };
    // The period is classified marginal, so the text ends at the t, which
    // protrudes on its own account.
    expect(rp("at.")).toBeCloseTo(charWidth(".") + 0.08 * charWidth("t"));
    // Add a closing quote and the quote is the marginal one. The period is not
    // reclassified — exactly one mark hangs per edge — so it simply takes its
    // ordinary optical depth from the model instead of hanging in turn.
    expect(rp("at.”")).toBeCloseTo(charWidth("”") + 0.6 * charWidth("."));
    // A mark alone in its box has nothing beside it to credit.
    expect(rp("”")).toBeCloseTo(charWidth("”"));
  });

  it("caps codes at 1000 on every path, and honours negatives", () => {
    const opts = {
      ...defaultBuildOptions,
      // 1200 on the boundary glyph, on a hyphen, and inward of a hung mark.
      protrusion: {
        W: { l: 1200, r: 1200 },
        "-": { r: 1200 },
        "”": { r: 1000 },
        j: { l: -200 },
      },
      protrusionCredit: { W: { l: 1200, r: 1200 }, j: { l: -200 } },
    };
    const box = (text: string) => {
      const item = buildItems([{ text, run: 0 }], [mockRun()], opts, mockMeasure).items[0]!;
      if (item.type !== ItemType.Box) throw new Error("box");
      return item;
    };
    // A whole advance is as far out as it goes — not 1.2 of one.
    expect(box("Wow").lp).toBeCloseTo(charWidth("W"));
    expect(box("owW").rp).toBeCloseTo(charWidth("W"));
    // Including the glyph credited inward of a classified mark...
    expect(box("owW”").rp).toBeCloseTo(charWidth("”") + charWidth("W"));
    // ...and the materialized hyphen, which never reaches classification.
    const hyphenated = buildItems(
      [{ text: "hyphenation", run: 0 }],
      [mockRun()],
      {
        ...opts,
        hyphenate: (w: string) => (w === "hyphenation" ? ["hy", "phen", "ation"] : [w]),
      },
      mockMeasure,
    ).items.find((i) => i.type === ItemType.Penalty && i.width > 0);
    if (hyphenated?.type !== ItemType.Penalty) throw new Error("hyphen penalty");
    expect(hyphenated.rp).toBeCloseTo(charWidth("-"));
    // Negatives are not capped: they pull the glyph in, which the measured
    // model genuinely asks for on faces that draw a glyph to hang.
    expect(box("jam").lp).toBeCloseTo(-0.2 * charWidth("j"));
  });

  it("a table alone never credits: only the hanging POLICY does", () => {
    // Magnitude and policy are different claims. A user table saying a mark
    // protrudes 1000‰ says nothing about what follows it, so the glyph behind
    // gets nothing — which is what every other implementation does. Only the
    // hang overlay, which also supplies `protrusionCredit`, re-asks.
    const magnitude = buildItems(
      [{ text: "“Two", run: 0 }],
      [mockRun()],
      { ...defaultBuildOptions, protrusion: { "“": { l: 1000 }, T: { l: 100 } } },
      mockMeasure,
    ).items[0]!;
    if (magnitude.type !== ItemType.Box) throw new Error("box");
    expect(magnitude.lp).toBeCloseTo(charWidth("“"));
  });

  it("a fully hung mark takes its kern against the following glyph with it", () => {
    const opts = { ...defaultBuildOptions, protrusion: { "“": { l: 1000 } } };
    const built = buildItems([{ text: "“Two", run: 0 }], [mockRun()], opts, kernedMeasure);
    const item = built.items[0]!;
    if (item.type !== ItemType.Box) throw new Error("box");
    // kernedMeasure tightens every pair by 0.5px, so the quote occupies
    // 0.5px less before a T than it does standing alone. Hanging its
    // ISOLATED advance would push the whole word 0.5px into the measure.
    expect(item.lp).toBeCloseTo(charWidth("“") - 0.5);
    expect(item.width - item.lp).toBeCloseTo(kernedMeasure.width("Two", mockRun()));
  });

  it("a run's matched per-font table overrides the paragraph-wide table", () => {
    const para = buildItems(
      [{ text: "one two.", run: 0 }],
      // EB Garamond-style hand tuning: period 600 instead of the generic 700.
      [mockRun({ protrusion: { ".": { r: 600 } } })],
      { ...defaultBuildOptions, protrusion: latinProtrusion },
      mockMeasure,
    );
    const last = para.items[2]!;
    if (last.type !== ItemType.Box) throw new Error("box");
    expect(last.rp).toBeCloseTo((600 / 1000) * charWidth("."));
    // Without a per-font table, the paragraph-wide table applies.
    const generic = buildItems(
      [{ text: "one two.", run: 0 }],
      [mockRun()],
      { ...defaultBuildOptions, protrusion: latinProtrusion },
      mockMeasure,
    ).items[2]!;
    if (generic.type !== ItemType.Box) throw new Error("box");
    expect(generic.rp).toBeCloseTo((700 / 1000) * charWidth("."));
  });

  it("hangingPunctuation preset (merged over latin) hangs stops by their full advance", () => {
    const para = buildItems(
      [{ text: "“One, two.”", run: 0 }],
      [mockRun()],
      { ...defaultBuildOptions, protrusion: { ...latinProtrusion, ...hangingPunctuation } },
      mockMeasure,
    );
    const first = para.items[0]!; // “One,
    const last = para.items[2]!; // two.”
    if (first.type !== ItemType.Box || last.type !== ItemType.Box) throw new Error("boxes");
    // Merged by hand and passed as a table, so this is the MAGNITUDE path:
    // 1000‰ = the whole quote, and the O behind it is credited nothing.
    expect(first.lp).toBeCloseTo(charWidth("“"));
    expect(first.rp).toBeCloseTo(charWidth(",")); // full comma at a line end
    expect(last.rp).toBeCloseTo(charWidth("”"));
  });

  it("tracking budgets letterfit flex per box and folds it into the glue sums", () => {
    const para = build("one two", { tracking: { max: 0.03, shrink: 0.03 } });
    const box = para.items[0]!;
    if (box.type !== ItemType.Box) throw new Error("box");
    expect(box.trackStretch).toBeCloseTo(box.width * 0.03);
    expect(box.trackShrink).toBeCloseTo(box.width * 0.03);
    // cumY over the whole paragraph = glue stretch + all boxes' track flex.
    const plain = build("one two");
    const n = para.items.length;
    const trackTotal = para.items.reduce(
      (a, it) => a + (it.type === ItemType.Box ? it.trackStretch : 0),
      0,
    );
    expect(para.cumY[n]! - plain.cumY[n]!).toBeCloseTo(trackTotal);
  });

  it("attaches expansion stretchability proportional to box width", () => {
    const para = build("word", { expansion: { max: 0.02, shrink: 0.02, step: 0.005 } });
    const box = para.items[0]!;
    if (box.type !== ItemType.Box) throw new Error("box");
    // mockRun responds ±1% at the endpoints.
    expect(box.expStretch).toBeCloseTo(box.width * 0.01);
    expect(box.expShrink).toBeCloseTo(box.width * 0.01);
  });

  describe("kerning-safe fragment widths", () => {
    const kerned = kernedMeasure;

    it("hyphenation fragments sum exactly to the whole-word width", () => {
      const split = (w: string) => [w.slice(0, 3), w.slice(3, 6), w.slice(6)];
      const para = buildItems(
        [{ text: "beautiful", run: 0 }],
        [mockRun()],
        { ...defaultBuildOptions, hyphenate: split },
        kerned,
      );
      const boxes = para.items.filter((it) => it.type === ItemType.Box);
      expect(boxes.length).toBe(3);
      const sum = boxes.reduce((a, b) => a + (b as { width: number }).width, 0);
      expect(sum).toBeCloseTo(kerned.width("beautiful", mockRun()), 9);
    });

    it("explicit-hyphen fragments also sum to the whole-token width", () => {
      const para = buildItems(
        [{ text: "water-splasher,", run: 0 }],
        [mockRun()],
        defaultBuildOptions,
        kerned,
      );
      const boxes = para.items.filter((it) => it.type === ItemType.Box);
      const sum = boxes.reduce((a, b) => a + (b as { width: number }).width, 0);
      expect(sum).toBeCloseTo(kerned.width("water-splasher,", mockRun()), 9);
    });
  });

  it("keeps no-break spaces inside boxes (unbreakable, unstretchable)", () => {
    const para = build("Fig.\u00A03 shows");
    expect(shape(para.items)).toBe("box(Fig.\u00A03) glue box(shows) pen(10000) fil pen(-10000)");
  });

  it("emits a single glue around a whitespace-surrounded lone soft hyphen", () => {
    const para = build("a \u00AD b");
    expect(shape(para.items)).toBe("box(a) glue box(b) pen(10000) fil pen(-10000)");
  });

  it("ignores hyphenator output containing empty pieces", () => {
    const para = build("beautiful", { hyphenate: () => ["", "beautiful"] });
    expect(shape(para.items)).toBe("box(beautiful) pen(10000) fil pen(-10000)");
  });

  it("rejects hyphenator output whose total length differs from the input", () => {
    const para = build("beautiful", { hyphenate: () => ["beau", "tifull"] });
    expect(shape(para.items)).toBe("box(beautiful) pen(10000) fil pen(-10000)");
  });

  it("noHyphens runs (CSS hyphens:none) never hyphenate and strip soft hyphens", () => {
    const calls: string[] = [];
    const para = buildItems(
      [{ text: "beau­tiful ResizeObserver", run: 0 }],
      [{ ...mockRun(), noHyphens: true }],
      {
        ...defaultBuildOptions,
        hyphenate: (w) => {
          calls.push(w);
          return [w.slice(0, 4), w.slice(4)];
        },
      },
      mockMeasure,
    );
    expect(calls).toEqual([]);
    expect(shape(para.items)).toBe(
      "box(beautiful) glue box(ResizeObserver) pen(10000) fil pen(-10000)",
    );
  });

  it("builds correct cumulative sums and firstBoxAfter", () => {
    const para = build("one two");
    const n = para.items.length;
    expect(para.cumW[n]).toBeCloseTo(
      mockMeasure.width("one", mockRun()) + 4 + mockMeasure.width("two", mockRun()),
    );
    expect(para.firstBoxAfter[0]).toBe(0);
    expect(para.firstBoxAfter[1]).toBe(2);
    expect(para.firstBoxAfter[n]).toBe(n);
  });
});

describe("inline box extras (padding/border)", () => {
  it("shares box-worthiness with the tokenizer for no-break spaces", () => {
    expect(textMakesBox(" \t\n\u00AD")).toBe(false);
    expect(textMakesBox("\u00A0")).toBe(true);
    expect(textMakesBox("\u2003")).toBe(true);
    expect(textMakesBox("\u202F")).toBe(true);
  });

  const protrusionOpts: Partial<BuildOptions> = { protrusion: latinProtrusion };

  it("folds an element's edge advances into its first and last box widths", () => {
    const para = buildItems(
      [
        { text: "see ", run: 0 },
        {
          text: "chip words",
          run: 1,
          startEdge: { advancePx: 3 },
          endEdge: { advancePx: 5 },
        },
        { text: " after", run: 0 },
      ],
      [mockRun(), mockRun()],
      defaultBuildOptions,
      mockMeasure,
    );
    const boxes = para.items.filter((it) => it.type === ItemType.Box);
    expect(boxes.map((b) => b.text)).toEqual(["see", "chip", "words", "after"]);
    expect(boxes[1]!.width).toBeCloseTo(mockMeasure.width("chip", mockRun()) + 3);
    expect(boxes[1]!.padPx).toBe(3);
    expect(boxes[2]!.width).toBeCloseTo(mockMeasure.width("words", mockRun()) + 5);
    expect(boxes[2]!.padPx).toBe(5);
    // Neighbors untouched.
    expect(boxes[0]!.width).toBeCloseTo(mockMeasure.width("see", mockRun()));
    expect(boxes[3]!.width).toBeCloseTo(mockMeasure.width("after", mockRun()));
  });

  it("carries a pending opening edge across a whitespace-only first piece", () => {
    const para = buildItems(
      [
        { text: " ", run: 1, startEdge: { advancePx: 4 } },
        { text: "word", run: 2, endEdge: { advancePx: 6 } },
      ],
      [mockRun(), mockRun(), mockRun()],
      defaultBuildOptions,
      mockMeasure,
    );
    const boxes = para.items.filter((it) => it.type === ItemType.Box);
    expect(boxes).toHaveLength(1);
    expect(boxes[0]!.width).toBeCloseTo(mockMeasure.width("word", mockRun()) + 4 + 6);
    expect(boxes[0]!.padPx).toBe(10);
  });

  it("zeroes protrusion at padded edges (the decoration is the boundary)", () => {
    const bare = buildItems(
      [{ text: '"quote."', run: 0 }],
      [mockRun()],
      { ...defaultBuildOptions, ...protrusionOpts },
      mockMeasure,
    );
    const bareBox = bare.items.find((it) => it.type === ItemType.Box)!;
    expect(bareBox.lp).toBeGreaterThan(0);
    expect(bareBox.rp).toBeGreaterThan(0);

    const padded = buildItems(
      [{ text: '"quote."', run: 0, startEdge: { advancePx: 2 }, endEdge: { advancePx: 2 } }],
      [mockRun()],
      { ...defaultBuildOptions, ...protrusionOpts },
      mockMeasure,
    );
    const padBox = padded.items.find((it) => it.type === ItemType.Box)!;
    expect(padBox.lp).toBe(0);
    expect(padBox.lpFirst).toBe(0);
    expect(padBox.rp).toBe(0);
  });

  it("computes expansion and tracking flex from the glyph width, not the padded width", () => {
    const w = mockMeasure.width("chip", mockRun());
    const para = buildItems(
      [{ text: "chip", run: 0, startEdge: { advancePx: 10 }, endEdge: { advancePx: 10 } }],
      [mockRun()],
      {
        ...defaultBuildOptions,
        expansion: { max: 0.02, shrink: 0.02, step: 0 },
        tracking: { max: 0.03, shrink: 0.03 },
      },
      mockMeasure,
    );
    const box = para.items.find((it) => it.type === ItemType.Box)!;
    expect(box.width).toBeCloseTo(w + 20);
    expect(box.expStretch).toBeCloseTo(w * (mockRun().ratioAtMax - 1));
    expect(box.trackStretch).toBeCloseTo(w * 0.03);
  });

  it("keeps an inserted hyphen's protrusion inside a painted inline", () => {
    const para = buildItems(
      [
        {
          text: '"beautiful,"',
          run: 0,
          startEdge: { protrusionPx: 0 },
          endEdge: { protrusionPx: 0 },
        },
      ],
      [mockRun()],
      {
        ...defaultBuildOptions,
        protrusion: { '"': { l: 300 }, ",": { r: 500 }, "-": { r: 500 } },
        hyphenate: () => ["beau", "tiful"],
      },
      mockMeasure,
    );
    const boxes = para.items.filter((it) => it.type === ItemType.Box);
    const hyphen = para.items.find((it) => it.type === ItemType.Penalty && it.width > 0);
    expect(boxes[0]!.lp).toBe(0);
    expect(boxes[0]!.lpFirst).toBe(0);
    expect(boxes[boxes.length - 1]!.rp).toBe(0);
    // A line that breaks at the hyphen ends in an internal slice, with no
    // decoration at its edge, so the hyphen hangs as it would in plain text.
    if (hyphen?.type !== ItemType.Penalty) throw new Error("expected hyphen penalty");
    expect(hyphen.rp).toBeGreaterThan(0);
  });

  it("suppresses character protrusion only on a side actually painted", () => {
    const opts = {
      ...defaultBuildOptions,
      protrusion: { '"': { l: 300 }, ",": { r: 500 } },
    };
    const start = buildItems(
      [{ text: '"edge,', run: 0, startEdge: { protrusionPx: 0 } }],
      [mockRun()],
      opts,
      mockMeasure,
    ).items.find((it) => it.type === ItemType.Box)!;
    expect(start.lp).toBe(0);
    expect(start.rp).toBeGreaterThan(0);

    const end = buildItems(
      [{ text: '"edge,', run: 0, endEdge: { protrusionPx: 0 } }],
      [mockRun()],
      opts,
      mockMeasure,
    ).items.find((it) => it.type === ItemType.Box)!;
    expect(end.lp).toBeGreaterThan(0);
    expect(end.rp).toBe(0);
  });

  it("retains character protrusion at an internal slice of a painted inline", () => {
    const para = buildItems(
      [
        {
          text: "{ edge: next }",
          run: 0,
          // Zero-valued markers identify the painter's REAL open/close.
          // Boxes between them can end an internal line slice and should
          // still use their glyph protrusion.
          startEdge: { protrusionPx: 0 },
          endEdge: { protrusionPx: 0 },
        },
      ],
      [mockRun()],
      { ...defaultBuildOptions, protrusion: latinProtrusion },
      mockMeasure,
    );
    const boxes = para.items.filter((it) => it.type === ItemType.Box);
    expect(boxes.map((box) => box.text)).toEqual(["{", "edge:", "next", "}"]);
    expect(boxes[0]!.lp).toBe(0);
    expect(boxes[1]!.rp).toBeGreaterThan(0);
    expect(boxes[boxes.length - 1]!.rp).toBe(0);
  });

  it("hangs a painted box's side insets while keeping its glyphs on the measure", () => {
    const texts = [
      {
        text: '"halo."',
        run: 0,
        startEdge: { advancePx: 6, protrusionPx: 6 },
        endEdge: { advancePx: 8, protrusionPx: 8 },
      },
    ];
    const para = buildItems(
      texts,
      [mockRun()],
      { ...defaultBuildOptions, protrusion: latinProtrusion },
      mockMeasure,
    );
    const box = para.items.find((it) => it.type === ItemType.Box)!;
    expect(box.width).toBeCloseTo(mockMeasure.width('"halo."', mockRun()) + 14);
    expect(box.lp).toBe(6);
    expect(box.lpFirst).toBe(6);
    expect(box.rp).toBe(8);

    const disabled = buildItems(
      texts,
      [mockRun()],
      { ...defaultBuildOptions, protrusion: false },
      mockMeasure,
    );
    const disabledBox = disabled.items.find((it) => it.type === ItemType.Box)!;
    expect(disabledBox.lp).toBe(0);
    expect(disabledBox.lpFirst).toBe(0);
    expect(disabledBox.rp).toBe(0);
  });

  it("adds up the opening edges of nested inlines that begin at one box", () => {
    const para = buildItems(
      [
        // An unpainted ancestor's 4px padding, opening on its own
        // whitespace, then a painted child whose 6px inset hangs.
        { text: " ", run: 0, startEdge: { advancePx: 4 } },
        {
          text: "halo",
          run: 0,
          startEdge: { advancePx: 6, protrusionPx: 6 },
          endEdge: { advancePx: 6, protrusionPx: 6 },
        },
      ],
      [mockRun()],
      { ...defaultBuildOptions, protrusion: latinProtrusion },
      mockMeasure,
    );
    const box = para.items.find((it) => it.type === ItemType.Box)!;
    expect(box.padPx).toBe(16);
    expect(box.lp).toBe(6);
    expect(box.rp).toBe(6);
    expect(box.paintedEnd).toBe(true);
  });

  it("preserves a painted end through an ancestor's whitespace-only close", () => {
    const para = buildItems(
      [
        {
          text: "halo",
          run: 0,
          endEdge: { advancePx: 6, protrusionPx: 6 },
        },
        { text: " ", run: 1, endEdge: { advancePx: 4 } },
      ],
      [mockRun(), mockRun()],
      { ...defaultBuildOptions, protrusion: latinProtrusion },
      mockMeasure,
    );
    const box = para.items.find((it) => it.type === ItemType.Box)!;
    expect(box.width).toBeCloseTo(mockMeasure.width("halo", mockRun()) + 10);
    expect(box.rp).toBe(10);
    expect(box.paintedEnd).toBe(true);
  });
});

describe("atomic (nowrap) scopes", () => {
  it("forbids breaks at spaces between boxes sharing an atomic key", () => {
    const para = buildItems(
      [
        { text: "before ", run: 0 },
        { text: "git status", run: 1, atomicKey: 7 },
        { text: " after", run: 0 },
      ],
      [mockRun(), mockRun()],
      defaultBuildOptions,
      mockMeasure,
    );
    expect(shape(para.items)).toBe(
      "box(before) glue box(git) pen(10000) glue box(status) glue box(after) " +
        "pen(10000) fil pen(-10000)",
    );
  });

  it("keeps the space between two DIFFERENT nowrap elements breakable", () => {
    const para = buildItems(
      [
        { text: "a b", run: 0, atomicKey: 1 },
        { text: " ", run: 1 },
        { text: "c d", run: 2, atomicKey: 2 },
      ],
      [mockRun(), mockRun(), mockRun()],
      defaultBuildOptions,
      mockMeasure,
    );
    // Interior spaces guarded; the inter-element space is not.
    expect(shape(para.items)).toBe(
      "box(a) pen(10000) glue box(b) glue box(c) pen(10000) glue box(d) " +
        "pen(10000) fil pen(-10000)",
    );
  });

  it("suppresses hyphenation and explicit-hyphen breaks inside an atomic scope", () => {
    const para = buildItems(
      [{ text: "self-made beautiful", run: 0, atomicKey: 3 }],
      [mockRun()],
      { ...defaultBuildOptions, hyphenate: (w) => [w.slice(0, 4), w.slice(4)] },
      mockMeasure,
    );
    expect(shape(para.items)).toBe(
      "box(self-made) pen(10000) glue box(beautiful) pen(10000) fil pen(-10000)",
    );
  });
});

describe("zero-width space break opportunities", () => {
  const ZW = "\u200B";
  const TAIL = "pen(10000) fil pen(-10000)";
  const penalties = (items: Item[]) =>
    items.filter(
      (it): it is Extract<Item, { type: typeof ItemType.Penalty }> =>
        it.type === ItemType.Penalty && it.penalty === 0,
    );

  it("breaks after each zero-width space with no space and no hyphen", () => {
    const url = `https://example.com/${ZW}very/${ZW}long/${ZW}path`;
    const para = build(url);
    expect(shape(para.items)).toBe(
      `box(https://example.com/${ZW}) pen(0) box(very/${ZW}) pen(0) ` +
        `box(long/${ZW}) pen(0) box(path) ${TAIL}`,
    );
    const breaks = penalties(para.items);
    expect(breaks).toHaveLength(3);
    for (const brk of breaks) {
      expect(brk).toMatchObject({ width: 0, flagged: false, hyphen: false, zeroWidthSpace: true });
    }
    // The source characters, zero-width spaces included, stay in the boxes.
    const text = para.items.map((it) => (it.type === ItemType.Box ? it.text : "")).join("");
    expect(text).toBe(url);
  });

  it("opens one opportunity after a run and none at a token's edges", () => {
    const para = build(`${ZW}${ZW}ab${ZW}${ZW}cd${ZW} ef`);
    expect(shape(para.items)).toBe(
      `box(${ZW}${ZW}ab${ZW}${ZW}) pen(0) box(cd${ZW}) glue box(ef) ${TAIL}`,
    );
    expect(shape(build(`ab${ZW}`).items)).toBe(`box(ab${ZW}) ${TAIL}`);
    expect(shape(build(`${ZW}`).items)).toBe(`box(${ZW}) ${TAIL}`);
  });

  it("breaks where a zero-width space meets an element boundary", () => {
    const pieces = (a: string, b: string) =>
      buildItems(
        [
          { text: a, run: 0 },
          { text: b, run: 1 },
        ],
        [mockRun(), mockRun()],
        defaultBuildOptions,
        mockMeasure,
      );
    expect(shape(pieces(`ab${ZW}`, "cd").items)).toBe(`box(ab${ZW}) pen(0) box(cd) ${TAIL}`);
    expect(shape(pieces("ab", `${ZW}cd`).items)).toBe(`box(ab) pen(0) box(${ZW}cd) ${TAIL}`);
    // A real space beside it is the opportunity already.
    expect(shape(pieces(`ab${ZW} `, "cd").items)).toBe(`box(ab${ZW}) glue box(cd) ${TAIL}`);
    expect(shape(pieces("ab ", `${ZW}cd`).items)).toBe(`box(ab) glue box(${ZW}cd) ${TAIL}`);
  });

  it("never puts a fixed-width space at a line start", () => {
    const para = build(`ab${ZW}\u2002cd`);
    expect(shape(para.items)).toBe(`box(ab${ZW}) box(\u2002) pen(0) box(cd) ${TAIL}`);
    expect(penalties(para.items).every((it) => it.zeroWidthSpace === undefined)).toBe(true);
  });

  it("offers no break inside a nowrap element", () => {
    const para = buildItems(
      [
        { text: `ab${ZW}cd${ZW}`, run: 0, atomicKey: 2 },
        { text: `ef${ZW}gh`, run: 0, atomicKey: 2 },
      ],
      [mockRun()],
      defaultBuildOptions,
      mockMeasure,
    );
    expect(shape(para.items)).toBe(`box(ab${ZW}cd${ZW}) box(ef${ZW}gh) ${TAIL}`);
  });

  it("hyphenates each side on its own, never across the zero-width space", () => {
    const seen: string[] = [];
    const para = build(`justification${ZW}opportunity`, {
      hyphenate: (w) => {
        seen.push(w);
        return hyphenateEnUS(w);
      },
    });
    expect(seen).toEqual(["justification", "opportunity"]);
    const boxes = para.items.filter((it) => it.type === ItemType.Box).map((it) => it.text);
    expect(boxes.join("")).toBe(`justification${ZW}opportunity`);
    expect(boxes.some((t) => t.endsWith(ZW))).toBe(true);
    expect(boxes.every((t) => t.indexOf(ZW) === -1 || t.endsWith(ZW))).toBe(true);
    expect(penalties(para.items).filter((it) => it.zeroWidthSpace === true)).toHaveLength(1);
  });

  it("keeps dash breaks on either side", () => {
    const para = build(`self-made${ZW}well-known`);
    expect(shape(para.items)).toBe(
      `box(self-) pen(50) box(made${ZW}) pen(0) box(well-) pen(50) box(known) ${TAIL}`,
    );
  });
});

describe("atomic object boxes", () => {
  const OBJECT_WIDTH = 40;
  const object = (run = 0, widthPx = OBJECT_WIDTH) => ({
    text: "",
    run,
    atomic: { widthPx },
  });

  /** Like `shape`, but an object box shows its width instead of its (empty)
   * text — every one of them would otherwise read `box()`. */
  function objShape(items: Item[]): string {
    return items
      .map((it) => {
        if (it.type === ItemType.Box) {
          return it.atomic === true ? `obj(${it.width})` : `box(${it.text})`;
        }
        if (it.type === ItemType.Glue) return it.stretchFil > 0 ? "fil" : "glue";
        return `pen(${it.penalty})`;
      })
      .join(" ");
  }

  const buildWith = (texts: Parameters<typeof buildItems>[0], opts: Partial<BuildOptions> = {}) =>
    buildItems(
      texts,
      [mockRun(), mockRun(), mockRun()],
      { ...defaultBuildOptions, ...opts },
      mockMeasure,
    );

  it("places an object as a rigid box between the spaces around it", () => {
    const para = buildWith([{ text: "at ", run: 0 }, object(1), { text: " rest", run: 0 }]);
    expect(objShape(para.items)).toBe(
      "box(at) glue obj(40) glue box(rest) pen(10000) fil pen(-10000)",
    );
  });

  it("offers a priced break at both junctions when no space separates them", () => {
    const para = buildWith([{ text: "at", run: 0 }, object(1), { text: "rest", run: 0 }]);
    expect(objShape(para.items)).toBe(
      "box(at) pen(500) obj(40) pen(500) box(rest) pen(10000) fil pen(-10000)",
    );
  });

  it("offers one between two adjacent objects (a formula's own fragments)", () => {
    const para = buildWith([object(0), object(0, 12), object(0, 8)]);
    expect(objShape(para.items)).toBe(
      "obj(40) pen(500) obj(12) pen(500) obj(8) pen(10000) fil pen(-10000)",
    );
  });

  it("carries no protrusion, expansion or letterfit, whatever is enabled", () => {
    const para = buildWith([{ text: "at", run: 0 }, object(1)], {
      protrusion: latinProtrusion,
      expansion: { max: 0.02, shrink: 0.02, step: 0.005 },
      tracking: { max: 0.03, shrink: 0.03 },
    });
    const box = para.items.find((it) => it.type === ItemType.Box && it.atomic === true) as Extract<
      Item,
      { type: typeof ItemType.Box }
    >;
    expect(box.width).toBe(OBJECT_WIDTH);
    expect([box.lp, box.lpFirst, box.rp]).toEqual([0, 0, 0]);
    expect([box.expStretch, box.expShrink]).toEqual([0, 0]);
    expect([box.trackStretch, box.trackShrink]).toEqual([0, 0]);
  });

  it("keeps punctuation that may not start a line with the object", () => {
    const para = buildWith([object(0), { text: ", and", run: 0 }]);
    expect(objShape(para.items)).toBe("obj(40) box(,) glue box(and) pen(10000) fil pen(-10000)");
  });

  it("keeps an opening bracket from ending a line before one", () => {
    const para = buildWith([{ text: "see (", run: 0 }, object(0)]);
    expect(objShape(para.items)).toBe("box(see) glue box(() obj(40) pen(10000) fil pen(-10000)");
  });

  it("forbids both junctions inside a nowrap element", () => {
    const para = buildWith([
      { text: "at", run: 0, atomicKey: 4 },
      { ...object(0), atomicKey: 4 },
      { text: "rest", run: 0, atomicKey: 4 },
    ]);
    expect(objShape(para.items)).toBe("box(at) obj(40) box(rest) pen(10000) fil pen(-10000)");
  });

  it("offers no junction of its own beside a zero-width object", () => {
    // An out-of-flow subtree (KaTeX's visually hidden MathML) precedes the
    // formula it is the accessible half of. The junction beside the VISIBLE
    // half is the only one: a break there leaves the hidden half on the line
    // above, which nothing can see.
    const para = buildWith([
      { text: "at", run: 0 },
      object(0, 0),
      object(1),
      { text: "rest", run: 0 },
    ]);
    expect(objShape(para.items)).toBe(
      "box(at) obj(0) pen(500) obj(40) pen(500) box(rest) pen(10000) fil pen(-10000)",
    );
  });

  it("never breaks a word around an out-of-flow subtree inside it", () => {
    // An absolutely positioned span between two halves of a word takes no
    // space and creates no break: offering one there would split the word
    // across lines with nothing to show for it.
    const para = buildWith([{ text: "wo", run: 0 }, object(0, 0), { text: "rd", run: 0 }]);
    expect(objShape(para.items)).toBe("box(wo) obj(0) box(rd) pen(10000) fil pen(-10000)");
  });

  it("breaks at an object junction with a zero-width joint, never a space", () => {
    const para = buildWith([{ text: "at", run: 0 }, object(1)]);
    const junction = para.items.find(
      (it) => it.type === ItemType.Penalty && it.penalty === 500,
    ) as Extract<Item, { type: typeof ItemType.Penalty }>;
    // There is no source space at this junction: rendering one would put a
    // gap in the copied text that the author never wrote.
    expect(junction.atomic).toBe(true);
  });

  it("counts an object as flow content, so a space after one is a real space", () => {
    const para = buildWith([object(0), { text: " rest", run: 0 }]);
    const glue = para.items.find((it) => it.type === ItemType.Glue) as Glue;
    expect(glue.width).toBe(4);
    expect(glue.stretch).toBeGreaterThan(0);
  });

  it("folds an enclosing inline's padding into the object's box", () => {
    const para = buildWith([
      { ...object(0), startEdge: { advancePx: 6 }, endEdge: { advancePx: 4 } },
    ]);
    const box = para.items.find((it) => it.type === ItemType.Box) as Extract<
      Item,
      { type: typeof ItemType.Box }
    >;
    expect(box.width).toBe(OBJECT_WIDTH + 10);
    expect(box.padPx).toBe(10);
  });
});

describe("boundary space rigidity", () => {
  const serif = () => mockRun({ familyKey: "serif" });
  const mono = () => mockRun({ familyKey: "mono" });

  it("drops shrink (keeps stretch) on spaces between different font families", () => {
    const para = buildItems(
      [
        { text: "the ", run: 0 },
        { text: "chip", run: 1 },
        { text: " after", run: 0 },
      ],
      [serif(), mono()],
      defaultBuildOptions,
      mockMeasure,
    );
    const glues = para.items.filter(
      (it): it is Glue => it.type === ItemType.Glue && it.stretchFil === 0,
    );
    expect(glues).toHaveLength(2);
    for (const glue of glues) {
      expect(glue.shrink).toBe(0);
      expect(glue.rigid).toBe(true);
      expect(glue.stretch).toBeCloseTo(mockRun().space.stretch);
      expect(glue.width).toBeCloseTo(mockRun().space.width);
    }
  });

  it("same family (style/weight changes) is not a boundary", () => {
    const para = buildItems(
      [
        { text: "some ", run: 0 },
        { text: "emphasis", run: 1 },
        { text: " text", run: 0 },
      ],
      [serif(), serif()],
      defaultBuildOptions,
      mockMeasure,
    );
    for (const it of para.items) {
      if (it.type === ItemType.Glue && it.stretchFil === 0) {
        expect(it.shrink).toBeCloseTo(mockRun().space.shrink);
        expect(it.rigid).toBeUndefined();
      }
    }
  });

  it("boundaryShrink 1 restores TeX semantics (full shrink, no rigid flag)", () => {
    const para = buildItems(
      [
        { text: "the ", run: 0 },
        { text: "chip", run: 1 },
        { text: " after", run: 0 },
      ],
      [serif(), mono()],
      { ...defaultBuildOptions, boundaryShrink: 1 },
      mockMeasure,
    );
    for (const it of para.items) {
      if (it.type === ItemType.Glue && it.stretchFil === 0) {
        expect(it.shrink).toBeCloseTo(mockRun().space.shrink);
        expect(it.rigid).toBeUndefined();
      }
    }
  });

  it("undefined familyKey (headless core users) never creates boundaries", () => {
    const para = buildItems(
      [
        { text: "one ", run: 0 },
        { text: "two", run: 1 },
      ],
      [mockRun(), mockRun()],
      defaultBuildOptions,
      mockMeasure,
    );
    for (const it of para.items) {
      if (it.type === ItemType.Glue && it.stretchFil === 0) {
        expect(it.rigid).toBeUndefined();
      }
    }
  });
});
