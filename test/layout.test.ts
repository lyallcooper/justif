import { describe, expect, it } from "vitest";
import { breakParagraph } from "../src/core/breaker.js";
import { buildItems } from "../src/core/items.js";
import { layoutLines } from "../src/core/layout.js";
import {
  defaultBreakOptions,
  defaultBuildOptions,
  ItemType,
  type Line,
} from "../src/core/types.js";
import { frogKing } from "./fixtures/frogKing.js";
import { mockMeasure, mockRun } from "./helpers/mock.js";

const TEXT =
  "In olden times when wishing still helped one there lived a king whose " +
  "daughters were all beautiful and the youngest was so beautiful that the " +
  "sun itself was astonished whenever it shone in her face";

describe("fil-line letterfit accounting", () => {
  const opts = {
    ...defaultBuildOptions,
    tracking: { max: 0.03, shrink: 0.03 },
  };

  // Regression for a model/render width divergence reported from production
  // (magritte.lyall.co, justif 0.2.1): the breaker and the layout's shrink
  // branch price an over-long ending against the POOLED shrink — glue plus
  // letterfit tracking — but trackRatio was forced to 0 on every fil line,
  // so the tracking share of the shrink never rendered and the ending set
  // up to boxWidth × shrink px (3% ≈ 20px on a full line) past the measure.
  it("a shrunken ending renders its letterfit share (trackRatio = glueRatio)", () => {
    let found: Line | null = null;
    for (let w = 160; w <= 400 && found === null; w += 2) {
      const para = buildItems([{ text: TEXT, run: 0 }], [mockRun()], opts, mockMeasure);
      const result = breakParagraph(para, w, defaultBreakOptions);
      const lines = layoutLines(para, result, w, opts);
      const last = lines[lines.length - 1]!;
      if (last.glueRatio < -0.01) {
        found = last;
        // The rendered shrink must equal the modeled deficit: glue at
        // glueRatio × space shrink AND boxes at trackRatio × track shrink
        // together absorb exactly what the pooled ratio promised.
        expect(last.trackRatio).toBe(last.glueRatio);
        // Cross-check the pooled algebra: ratio × (Zglue + Ztrack) = deficit.
        let natural = 0;
        let zGlue = 0;
        let zTrack = 0;
        for (let i = last.start; i < last.end; i++) {
          const it = para.items[i]!;
          if (it.type === ItemType.Box) {
            natural += it.width;
            zTrack += it.trackShrink;
          } else if (it.type === ItemType.Glue) {
            natural += it.width;
            zGlue += it.shrink;
          }
        }
        const deficit = natural - last.leftHang - last.rightHang - last.width;
        expect(deficit).toBeGreaterThan(0);
        expect(-last.glueRatio * (zGlue + zTrack)).toBeCloseTo(deficit, 6);
      }
    }
    expect(found).not.toBeNull();
  });

  it("a natural or stretched ending keeps letterfit natural (trackRatio 0)", () => {
    for (let w = 160; w <= 400; w += 2) {
      const para = buildItems([{ text: TEXT, run: 0 }], [mockRun()], opts, mockMeasure);
      const result = breakParagraph(para, w, defaultBreakOptions);
      const lines = layoutLines(para, result, w, opts);
      const last = lines[lines.length - 1]!;
      if (last.glueRatio >= 0) expect(last.trackRatio).toBe(0);
    }
  });
});

describe("painted-token overfull fallback", () => {
  it("uses exact emergency letterfit when protrusion is off and padding alone exceeds the measure", () => {
    const opts = {
      ...defaultBuildOptions,
      protrusion: false as const,
      tracking: { max: 0.03, shrink: 0.03 },
    };
    const para = buildItems(
      [
        {
          text: "getBoundingClientRect()",
          run: 0,
          paintedBox: true,
          padStartPx: 5,
          padEndPx: 5,
          // Presence (including zero) identifies the actual painted close.
          boxEndProtrusionPx: 0,
        },
      ],
      [mockRun()],
      opts,
      mockMeasure,
    );
    const box = para.items.find((item) => item.type === ItemType.Box)!;
    const width = box.width - box.trackShrink - 2;
    const result = breakParagraph(para, width, defaultBreakOptions);
    const line = layoutLines(para, result, width, opts)[0]!;

    expect(line.trackRatio).toBeLessThan(-1);
    expect(line.trackRatio).toBeGreaterThanOrEqual(-2);
    expect(line.overfull).toBe(false);
    expect(line.overflowPx).toBe(0);
    expect(box.width + line.trackRatio * box.trackShrink).toBeCloseTo(width, 6);
  });
});

describe("measured expansion ratios and atomic objects", () => {
  // ±1% measured width at font-stretch 102/98, sampled at every step the
  // layout can emit.
  const ratios = new Map<number, number>();
  for (let pct = 98; pct <= 102 + 1e-9; pct += 0.5) {
    ratios.set(Math.round(pct * 1000) / 1000, 1 + (pct - 100) * 0.005);
  }
  const run = mockRun({ expansionRatios: ratios });
  const opts = {
    ...defaultBuildOptions,
    expansion: { max: 0.02, shrink: 0.02, step: 0.005 },
  };

  /** Rendered width of a line: glyph runs scale by the measured ratio at the
   * line's font-stretch, atomic objects never do. */
  function renderedWidth(para: ReturnType<typeof buildItems>, line: Line): number {
    const ratio = ratios.get(Math.round(line.fontStretch * 1000) / 1000) ?? 1;
    let width = -line.leftHang - line.rightHang;
    for (let i = line.start; i < line.end; i++) {
      const it = para.items[i]!;
      if (it.type === ItemType.Box) {
        width += it.atomic === true ? it.width : it.width * ratio;
      } else if (it.type === ItemType.Glue) {
        width += it.width + line.glueRatio * (line.glueRatio >= 0 ? it.stretch : it.shrink);
      }
    }
    return width;
  }

  it("never scales an atomic object's width when solving a line", () => {
    const para = buildItems(
      [
        { text: "aa bb cc ", run: 0 },
        { text: "", run: 0, atomic: { widthPx: 200 } },
        { text: " dd ee ff gg hh ii jj kk", run: 0 },
      ],
      [run],
      opts,
      mockMeasure,
    );
    let stretched = 0;
    let shrunk = 0;
    for (let w = 240; w <= 300; w += 1) {
      const result = breakParagraph(para, w, defaultBreakOptions);
      const lines = layoutLines(para, result, w, opts);
      for (const line of lines.slice(0, -1)) {
        let hasAtomic = false;
        let hasGlue = false;
        for (let i = line.start; i < line.end; i++) {
          const it = para.items[i]!;
          if (it.type === ItemType.Box && it.atomic === true) hasAtomic = true;
          if (it.type === ItemType.Glue) hasGlue = true;
        }
        // A line holding the object alone has nothing to justify with.
        if (!hasAtomic || !hasGlue) continue;
        if (line.fontStretch > 100) stretched++;
        if (line.fontStretch < 100) shrunk++;
        // A justified line meets the measure exactly; an overfull one
        // reports exactly how far past it the rendering runs.
        expect(renderedWidth(para, line) - line.overflowPx).toBeCloseTo(w, 6);
        expect(line.overfull).toBe(line.overflowPx > 1e-6);
      }
    }
    expect(stretched).toBeGreaterThan(0);
    expect(shrunk).toBeGreaterThan(0);
  });
});

describe("lastLineMinWidth floor with continuous expansion", () => {
  /** Rendered width of a line under linear expansion interpolation. */
  function renderedWidth(
    para: ReturnType<typeof buildItems>,
    line: Line,
    max: number,
    shrink: number,
  ): number {
    const pct = line.fontStretch - 100;
    let width = -line.leftHang - line.rightHang;
    for (let i = line.start; i < line.end; i++) {
      const it = para.items[i]!;
      if (it.type === ItemType.Box) {
        width += it.width;
        width +=
          pct >= 0 ? it.expStretch * (pct / (100 * max)) : -it.expShrink * (-pct / (100 * shrink));
        width += line.trackRatio * (line.trackRatio >= 0 ? it.trackStretch : it.trackShrink);
      } else if (it.type === ItemType.Glue && it.stretchFil === 0) {
        width += it.width + line.glueRatio * (line.glueRatio >= 0 ? it.stretch : it.shrink);
      }
    }
    return width;
  }

  it("recruits expansion for the ending floor when step is 0", () => {
    const quantized = { max: 0.02, shrink: 0.02, step: 0.005 };
    const continuous = { ...quantized, step: 0 };
    const breakOpts = { ...defaultBreakOptions, lastLineMinWidth: 1 };
    let floored = 0;
    for (let w = 150; w <= 600; w += 1) {
      const endings = [quantized, continuous].map((expansion) => {
        const opts = { ...defaultBuildOptions, expansion, lastLineMinWidth: 1 };
        const para = buildItems([{ text: frogKing, run: 0 }], [mockRun()], opts, mockMeasure);
        const result = breakParagraph(para, w, breakOpts);
        const lines = layoutLines(para, result, w, opts);
        const last = lines[lines.length - 1]!;
        return { last, rendered: renderedWidth(para, last, expansion.max, expansion.shrink) };
      });
      const [q, c] = endings as [(typeof endings)[0], (typeof endings)[0]];
      // Continuous expansion is never worse than quantized at reaching the
      // threshold, and never overshoots it.
      expect(c.rendered).toBeLessThanOrEqual(w + 1e-6);
      if (Math.abs(q.rendered - w) < 1e-6) {
        floored++;
        expect(c.rendered).toBeCloseTo(w, 6);
        if (q.last.fontStretch > 100) expect(c.last.fontStretch).toBeGreaterThan(100);
      }
    }
    expect(floored).toBeGreaterThan(0);
  });
});
