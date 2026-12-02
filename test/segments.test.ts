import { describe, expect, it } from "vitest";
import { latinProtrusion } from "../src/core/protrusion.js";
import {
  type Box,
  type Glue,
  type Item,
  ItemType,
  type ParagraphItems,
  type Penalty,
} from "../src/core/types.js";
import { shedCapacity, tightenLine } from "../src/dom/line-end.js";
import {
  hangCarrierShed,
  type RenderSegment,
  terminalSplit,
  WRAP_SAFETY_PAD_PX,
} from "../src/dom/render-segment.js";
import { buildRenderSegments, jointAfterLine, trailingHangGlue } from "../src/dom/segments.js";
import { hyphenateEnUS } from "../src/hyphenation/en-us.js";
import {
  element,
  fontSpec,
  itemsOf,
  lineOver,
  scanOf,
  segment,
  segmentsByLine,
} from "./helpers/segments.js";

const PROSE =
  "In olden times when wishing still helped one, there lived a king whose " +
  "daughters were all beautiful, but the youngest was so beautiful that the " +
  "sun itself, which has seen so much, was astonished whenever it shone in her face.";

function box(text: string, extra: Partial<Box> = {}): Box {
  return {
    type: ItemType.Box,
    width: text.length * 8,
    run: 0,
    text,
    lp: 0,
    lpFirst: 0,
    rp: 0,
    hangStretch: 0,
    hangShrink: 0,
    expStretch: 0,
    expShrink: 0,
    trackStretch: 0,
    trackShrink: 0,
    ...extra,
  };
}

function glue(extra: Partial<Glue> = {}): Glue {
  return { type: ItemType.Glue, width: 4, stretch: 2, stretchFil: 0, shrink: 1, run: 0, ...extra };
}

function penalty(extra: Partial<Penalty> = {}): Penalty {
  return {
    type: ItemType.Penalty,
    penalty: 0,
    width: 0,
    flagged: false,
    hyphen: false,
    rp: 0,
    run: 0,
    ...extra,
  };
}

/** Just enough of ParagraphItems for the lookups that walk items. */
function paraOf(items: Item[]): ParagraphItems {
  const lastBoxBefore = new Int32Array(items.length + 1);
  let last = -1;
  for (let i = 0; i <= items.length; i++) {
    lastBoxBefore[i] = last;
    if (items[i]?.type === ItemType.Box) last = i;
  }
  return { items, lastBoxBefore } as unknown as ParagraphItems;
}

/** A text segment with only the fields the line-wide passes read. */
function seg(text: string, extra: Partial<RenderSegment> = {}): RenderSegment {
  return {
    text,
    ancestors: [],
    wordSpacingPx: 0,
    adjustableSpaceCount: 0,
    minimumWordSpacingPx: Number.NEGATIVE_INFINITY,
    allowLetterCorrection: true,
    letterSpacingPx: null,
    resolvedLetterSpacingPx: 0,
    fontStretchPct: 100,
    marginStartPx: 0,
    marginEndPx: 0,
    edgeTrim: { lead: 0, trail: 0, modelPx: 0 },
    joint: "none",
    ...extra,
  } as RenderSegment;
}

describe("jointAfterLine", () => {
  const items = [
    box("well"),
    glue(),
    box("known"),
    penalty({ width: 5, flagged: true, hyphen: true }),
    box("x"),
    penalty(),
    box("y"),
    penalty({ cjk: true }),
    box("z"),
    penalty({ fixedSpace: true }),
    box("w"),
    penalty({ zeroWidthSpace: true }),
    box("v"),
    penalty({ atomic: true }),
    box("u"),
    penalty({ flagged: true }),
    box("t"),
  ];
  const para = paraOf(items);
  const after = (end: number, hyphenated = false) =>
    jointAfterLine(para, lineOver(0, end, { hyphenated }));

  it("renders a break at a word space as a space", () => {
    expect(after(1)).toEqual({ joint: "space", void: false });
  });

  it("renders a hyphenated break as the hyphen, whatever it broke at", () => {
    expect(after(3, true)).toEqual({ joint: "hyphen", void: false });
  });

  it("keeps the source space a plain zero-width penalty stands before", () => {
    expect(after(5)).toEqual({ joint: "space", void: false });
  });

  it("gives breaks with no source space a zero-width joint", () => {
    expect(after(7).joint).toBe("wbr");
    expect(after(9).joint).toBe("wbr");
    expect(after(11).joint).toBe("wbr");
    expect(after(15).joint).toBe("wbr");
  });

  it("marks an object junction's space as standing for nothing", () => {
    expect(after(13)).toEqual({ joint: "space", void: true });
  });

  it("treats the paragraph end like a zero-width break", () => {
    expect(after(items.length).joint).toBe("wbr");
  });
});

describe("trailingHangGlue", () => {
  const hanging = { hangStretch: 1 };

  it("finds the space opening a hanging run of fixed separators", () => {
    const para = paraOf([
      box("end"),
      glue({ fixedSpaceInitial: true }),
      box("\u2003", { otherSpace: true }),
      box("\u2003", { otherSpace: true, ...hanging }),
      penalty(),
    ]);
    expect(trailingHangGlue(para, lineOver(0, 4))).toBe(1);
  });

  it("finds nothing when the closing box does not hang", () => {
    const para = paraOf([
      box("end"),
      glue({ fixedSpaceInitial: true }),
      box("\u2003", { otherSpace: true }),
      penalty(),
    ]);
    expect(trailingHangGlue(para, lineOver(0, 3))).toBe(-1);
  });

  it("finds nothing for an ordinary space before the run", () => {
    const para = paraOf([
      box("end"),
      glue(),
      box("\u2003", { otherSpace: true, ...hanging }),
      penalty(),
    ]);
    expect(trailingHangGlue(para, lineOver(0, 3))).toBe(-1);
  });

  it("does not look back past the start of the line", () => {
    const para = paraOf([
      glue({ fixedSpaceInitial: true }),
      box("\u2003", { otherSpace: true, ...hanging }),
      penalty(),
    ]);
    expect(trailingHangGlue(para, lineOver(1, 2))).toBe(-1);
    expect(trailingHangGlue(para, lineOver(0, 2))).toBe(0);
  });
});

describe("shedCapacity", () => {
  it("keeps a tenth of the advance in reserve, and at least half a pixel", () => {
    expect(shedCapacity(20)).toBe(18);
    expect(shedCapacity(3)).toBe(2.5);
    expect(shedCapacity(0.4)).toBe(0);
  });
});

describe("tightenLine", () => {
  it("takes the amount evenly out of the line's word spaces", () => {
    const segments = [
      seg("one two ", { adjustableSpaceCount: 2, wordSpacingPx: 1 }),
      seg("three four", { adjustableSpaceCount: 1, wordSpacingPx: 1 }),
    ];
    expect(tightenLine(segments, 0, 3)).toBe(3);
    expect(segments.map((s) => s.wordSpacingPx)).toEqual([0, 0]);
    expect(segments.map((s) => s.letterSpacingPx)).toEqual([null, null]);
  });

  it("leaves earlier lines' segments alone", () => {
    const segments = [
      seg("before ", { adjustableSpaceCount: 1, wordSpacingPx: 1 }),
      seg("one two", { adjustableSpaceCount: 1, wordSpacingPx: 1 }),
    ];
    tightenLine(segments, 1, 0.5);
    expect(segments.map((s) => s.wordSpacingPx)).toEqual([1, 0.5]);
  });

  it("does not count a line's leading edge space", () => {
    const segments = [
      seg(" one two", {
        adjustableSpaceCount: 2,
        wordSpacingPx: 1,
        edgeTrim: { lead: 1, trail: 0, modelPx: 5 },
      }),
    ];
    tightenLine(segments, 0, 0.5);
    expect(segments[0]!.wordSpacingPx).toBe(0.5);
  });

  it("takes what the spacing floor withholds from the letters instead", () => {
    const segments = [
      seg("ab cd", { adjustableSpaceCount: 1, wordSpacingPx: 1, minimumWordSpacingPx: 0.5 }),
    ];
    expect(tightenLine(segments, 0, 2.5)).toBe(2.5);
    // 0.5px from the space, and the remaining 2px over four letters.
    expect(segments[0]!.resolvedLetterSpacingPx).toBe(-0.5);
    expect(segments[0]!.letterSpacingPx).toBe(-0.5);
    // The space receives that letter-spacing too, so its word-spacing gives
    // it back and the gap stays at its floor.
    expect(segments[0]!.wordSpacingPx).toBe(1);
  });

  it("reports what it could take when nothing on the line gives", () => {
    const segments = [
      seg("ab cd", {
        adjustableSpaceCount: 1,
        wordSpacingPx: 1,
        minimumWordSpacingPx: 0.5,
        allowLetterCorrection: false,
      }),
    ];
    expect(tightenLine(segments, 0, 2)).toBe(0.5);
  });

  it("ignores amounts too small to render", () => {
    const segments = [seg("ab cd", { adjustableSpaceCount: 1, wordSpacingPx: 1 })];
    expect(tightenLine(segments, 0, 0.001)).toBe(0);
    expect(segments[0]!.wordSpacingPx).toBe(1);
  });
});

describe("terminalSplit and hangCarrierShed", () => {
  it("splits off the last cluster before trailing spaces", () => {
    expect(terminalSplit("word, ")).toEqual({
      before: "word",
      prev: "d",
      terminal: ",",
      after: " ",
    });
    expect(terminalSplit("")).toEqual({
      before: "",
      prev: undefined,
      terminal: undefined,
      after: "",
    });
  });

  it("sheds the hang and pad from the terminal cluster", () => {
    expect(hangCarrierShed(seg("a.", { physicalEndHangPx: 2, physicalPadPx: 1 }))).toBe(3);
  });

  it("leaves the pad to a pseudo-hyphen that already carries it", () => {
    const hyphenated = seg("hy", { physicalPadPx: 1, hyphenLetterSpacingPx: -1 });
    expect(hangCarrierShed(hyphenated)).toBe(0);
  });
});

describe("buildRenderSegments", () => {
  it("opens every line after the first with the joint it broke at", () => {
    const { segments, lines } = segment(scanOf([{ text: PROSE }]), 160);
    const byLine = segmentsByLine(segments);
    expect(lines.length).toBeGreaterThan(3);
    expect(byLine).toHaveLength(lines.length);
    for (const line of byLine.slice(1)) {
      expect(line[0]!.joint).toBe("space");
      for (const s of line.slice(1)) expect(s.joint).toBe("none");
    }
  });

  it("puts the end margin on each line's last segment only", () => {
    const { segments, lines } = segment(scanOf([{ text: PROSE }]), 160);
    segmentsByLine(segments).forEach((line, index) => {
      const last = line[line.length - 1]!;
      const { rightHang, overflowPx } = lines[index]!;
      expect(last.marginEndPx).toBe(-(rightHang + overflowPx + WRAP_SAFETY_PAD_PX));
      expect(last.weldEnd).toBe(false);
      for (const s of line.slice(0, -1)) expect(s.marginEndPx).toBe(0);
    });
  });

  it("sets each line's spaces to the glue width the layout assigned", () => {
    const { segments, lines, metrics } = segment(scanOf([{ text: PROSE }]), 160);
    segmentsByLine(segments).forEach((line, index) => {
      const { glueRatio } = lines[index]!;
      const space = metrics[0]!.space;
      const expected = glueRatio * (glueRatio >= 0 ? space.stretch : space.shrink);
      for (const s of line) expect(s.wordSpacingPx).toBeCloseTo(expected, 10);
    });
  });

  it("keeps a space in its own run's segment, as a no-break space at the edge", () => {
    const { segments } = segment(
      scanOf([
        { text: "a link to " },
        { text: "another page", ancestors: [element("a")] },
        { text: " and back" },
      ]),
      1000,
    );
    // The first space continues the segment it follows; the last opens the
    // next run's segment, where it must not become a break opportunity.
    expect(segments.map((s) => s.text)).toEqual(["a link to ", "another page", "\u00A0and back"]);
    expect(segments.map((s) => s.adjustableSpaceCount)).toEqual([3, 1, 2]);
  });

  it("carries an inline's padding on its first and last segments", () => {
    const mark = element("mark");
    const { segments } = segment(
      scanOf([
        { text: "Some " },
        {
          text: "highlighted words that run across more than one line",
          ancestors: [mark],
          padStartPx: 6,
          padEndPx: 4,
          padEndOwner: mark,
        },
        { text: " and then the paragraph ends." },
      ]),
      120,
    );
    const marked = segments.filter((s) => s.ancestors.includes(mark));
    expect(marked.length).toBeGreaterThan(1);
    expect(marked[0]!.decorPx).toBe(6);
    expect(marked[marked.length - 1]!.decorPx).toBe(4);
    expect(marked[marked.length - 1]!.decorEndOwner).toBe(mark);
    for (const s of marked.slice(1, -1)) expect(s.decorPx).toBeUndefined();
  });

  describe("counts padding on whitespace beside a painted edge once", () => {
    const wordBox = (para: ParagraphItems) =>
      para.items.find((item): item is Box => item.type === ItemType.Box && item.text === "word")!;
    const protrude = { protrusion: latinProtrusion };

    it("an unpainted ancestor's padding around a painted inline", () => {
      // <span style="padding: 0 4px"> <b style="background: …">word</b> </span>
      const span = element("span");
      const b = element("b");
      const runs = (decorated: boolean) => [
        { text: "Some " },
        { text: " ", ancestors: [span], ...(decorated ? { padStartPx: 4 } : {}) },
        {
          text: "word",
          ancestors: [span, b],
          ...(decorated
            ? {
                boxStartProtrusionPx: 0,
                boxStartProtrusionOwner: b,
                boxEndProtrusionPx: 0,
                boxEndProtrusionOwner: b,
              }
            : {}),
        },
        { text: " ", ancestors: [span], ...(decorated ? { padEndPx: 4, padEndOwner: span } : {}) },
        { text: "end." },
      ];
      const plain = wordBox(itemsOf(scanOf(runs(false)), protrude).para);
      const { para, segments } = segment(scanOf(runs(true)), 1000, protrude);
      const box = wordBox(para);
      expect(box.width - plain.width).toBe(8);
      expect(box.padPx).toBe(8);
      // The span's padding is the whole distance from the paint to the
      // border, and that distance is what may hang.
      expect([box.lp, box.rp]).toEqual([4, 4]);
      const decorated = segments.filter((s) => s.decorPx !== undefined);
      expect(decorated.map((s) => [s.text, s.decorPx])).toEqual([["word", 8]]);
      expect(decorated[0]!.decorEndOwner).toBe(span);
    });

    it("a painted inline whose own content ends in whitespace", () => {
      // <b style="padding: 0 3px; background: …">word </b>end.
      const b = element("b");
      const runs = (decorated: boolean) => [
        { text: "Some " },
        {
          text: "word",
          ancestors: [b],
          ...(decorated
            ? {
                padStartPx: 3,
                boxStartProtrusionPx: 3,
                boxStartProtrusionOwner: b,
                boxEndProtrusionOwner: b,
              }
            : {}),
        },
        {
          text: " ",
          ancestors: [b],
          ...(decorated ? { padEndPx: 3, padEndOwner: b, boxEndProtrusionPx: 3 } : {}),
        },
        { text: "end." },
      ];
      const plain = wordBox(itemsOf(scanOf(runs(false)), protrude).para);
      const { para, segments } = segment(scanOf(runs(true)), 1000, protrude);
      const box = wordBox(para);
      expect(box.width - plain.width).toBe(6);
      expect([box.lp, box.rp]).toEqual([3, 3]);
      expect(box.paintedEnd).toBe(true);
      const decorated = segments.filter((s) => s.decorPx !== undefined);
      expect(decorated.map((s) => [s.text, s.decorPx])).toEqual([["word", 6]]);
      expect(decorated[0]!.decorEndOwner).toBe(b);
    });
  });

  it("welds generated content to the segments it decorates", () => {
    const { segments } = segment(
      scanOf([
        { text: "See " },
        {
          text: "note",
          ancestors: [element("cite")],
          padStartPx: 4,
          padEndPx: 4,
          generatedStart: [{ text: "[", spec: 0, insetPx: 0, style: [] }],
          generatedEnd: [{ text: "]", spec: 0, insetPx: 0, style: [] }],
        },
        { text: " here." },
      ] as never),
      1000,
    );
    const note = segments.find((s) => s.text.endsWith("note"))!;
    expect(note.generatedWeldStart).toBe(true);
    expect(note.generatedWeldEnd).toBe(true);
    expect(segments.filter((s) => s.generatedWeldStart || s.generatedWeldEnd)).toEqual([note]);
  });

  it("forbids a break where two runs meet at a dash", () => {
    const code = element("code");
    const { segments } = segment(
      scanOf([
        { text: "run " },
        { text: "make", ancestors: [code] },
        { text: "\u2014then rest, and " },
        { text: "make", ancestors: [code] },
        { text: "s it." },
      ]),
      1000,
    );
    // A word joiner at the dash; none where a letter meets a letter.
    expect(segments.map((s) => s.text)).toEqual([
      "run ",
      "make",
      "\u2060\u2014then rest, and ",
      "make",
      "s it.",
    ]);
  });

  it("places an object alone, welded only where the line does not end", () => {
    const { segments } = segment(
      scanOf([{ text: "before " }, { text: "", objectPx: 30 }, { text: " after it" }]),
      1000,
    );
    expect(segments.map((s) => s.text)).toEqual(["before ", "", "\u00A0after it"]);
    expect(segments[1]!.atomic).toMatchObject({ weldStart: true, weldEnd: true });
    expect(segments[1]!.adjustableSpaceCount).toBe(0);
  });

  it("withdraws the welds at a line's edges from an object", () => {
    const { segments } = segment(scanOf([{ text: "", objectPx: 30 }]), 1000);
    expect(segments).toHaveLength(1);
    expect(segments[0]!.atomic).toMatchObject({ weldStart: false, weldEnd: false });
  });

  it("opens the segment after an object with a no-break space", () => {
    // Nothing is pending once the object is placed, so without this rule the
    // space would open the next segment as a plain, breakable one.
    const { segments } = segment(
      scanOf([{ text: "a " }, { text: "", objectPx: 30 }, { text: " b" }]),
      1000,
    );
    expect(segments[2]!.text).toBe("\u00A0b");
  });

  it("shaves a wide no-break space back to the space the model priced", () => {
    const scan = scanOf([{ text: "plain" }, { text: " linked", ancestors: [element("a")] }], {}, [
      fontSpec("widenbsp"),
    ]);
    const { segments } = segment(scan, 1000);
    expect(segments[1]!.text).toBe("\u00A0linked");
    expect(segments[1]!.marginStartPx).toBe(-4);
    expect(segments[0]!.marginStartPx).toBeCloseTo(0, 10);
  });

  it("renders a floated first letter as the first segment's prefix", () => {
    const style = [["float", "left"]] as const;
    const scan = scanOf([{ text: `O${PROSE}`, flowExclusion: { start: 0, end: 1 } }], {
      floatIntrusion: { kind: "first-letter", lines: 2, inlineSize: 30, style } as never,
    });
    const { segments } = segment(scan, [130, 130, 160]);
    expect(segments[0]!.floatedPrefix).toBe("O");
    expect(segments[0]!.floatedStyle).toBe(style);
    expect(segments[0]!.text.startsWith("In")).toBe(true);
    expect(segments.slice(1).every((s) => s.floatedPrefix === undefined)).toBe(true);
  });

  it("hangs a hyphen beside a float from its own advance", () => {
    const scan = scanOf([{ text: "extraordinary circumstances" }], {
      floatIntrusion: {
        kind: "element",
        lines: 1,
        inlineSize: 40,
        source: element("img"),
      } as never,
    });
    const { metrics, edges, para } = itemsOf(scan, { hyphenate: hyphenateEnUS });
    const hyphenAt = para.items.findIndex(
      (item) => item.type === ItemType.Penalty && item.width > 0,
    );
    expect(hyphenAt).toBeGreaterThan(0);
    const lines = [
      lineOver(0, hyphenAt, { hyphenated: true, rightHang: 2 }),
      lineOver(hyphenAt + 1, para.items.length - 1),
    ];
    const segments = buildRenderSegments(scan, metrics, edges, para, lines);
    const closing = segmentsByLine(segments)[0]!.at(-1)!;
    expect(closing.hyphenEndHangPx).toBe(2);
    // The hyphen's advance pays for the hang and then the pad, as far as it
    // can: the margin is left with neither.
    expect(closing.physicalPadPx).toBeGreaterThan(0);
    expect(closing.hyphenLetterSpacingPx).toBe(-2 - closing.physicalPadPx!);
    expect(closing.marginEndPx).toBe(-WRAP_SAFETY_PAD_PX);
    expect(closing.rightHangPx).toBe(2);
    expect(segments.at(-1)!.joint).not.toBe("none");
    expect(segments.at(-1)!.hyphenEndHangPx).toBeUndefined();
  });
});
