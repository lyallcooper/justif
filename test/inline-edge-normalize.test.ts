import { describe, expect, it } from "vitest";
import { normalizeRunTexts } from "../src/core/inline-edge.js";
import { buildItems } from "../src/core/items.js";
import { latinProtrusion } from "../src/core/protrusion.js";
import { defaultBuildOptions, type RunText } from "../src/core/types.js";
import { resolveRunEdges } from "../src/dom/run-edges.js";
import { runTexts } from "../src/dom/run-metrics.js";
import { mockMeasure, mockRun } from "./helpers/mock.js";
import { runtimeGraph, sourcePath } from "./helpers/module-graph.mjs";
import { element, scanOf } from "./helpers/segments.js";

describe("normalizeRunTexts", () => {
  it("returns pieces without deprecated fields untouched", () => {
    const texts: RunText[] = [
      { text: "plain ", run: 0 },
      { text: "chip", run: 1, startEdge: { advancePx: 3, protrusionPx: 1 } },
    ];
    expect(normalizeRunTexts(texts)).toBe(texts);
  });

  it("reads bare padding as an unpainted inset on each side", () => {
    const [piece] = normalizeRunTexts([{ text: "chip", run: 0, padStartPx: 4, padEndPx: 5 }]);
    expect(piece).toEqual({
      text: "chip",
      run: 0,
      startEdge: { advancePx: 4 },
      endEdge: { advancePx: 5 },
    });
  });

  it("drops zero opening padding, which never moved anything", () => {
    const [piece] = normalizeRunTexts([{ text: "chip", run: 0, padStartPx: 0 }]);
    expect(piece!.startEdge).toBeUndefined();
  });

  it("hangs a painted inset by at least the padding beside it", () => {
    const [piece] = normalizeRunTexts([
      {
        text: "chip",
        run: 0,
        padStartPx: 6,
        boxStartProtrusionPx: 2,
        padEndPx: 3,
        boxEndProtrusionPx: 5,
      },
    ]);
    expect(piece!.startEdge).toEqual({ advancePx: 6, protrusionPx: 6 });
    expect(piece!.endEdge).toEqual({ advancePx: 3, protrusionPx: 5 });
  });

  it("keeps a zero painted inset as a fixed boundary", () => {
    const [piece] = normalizeRunTexts([
      { text: "chip", run: 0, boxStartProtrusionPx: 0, boxEndProtrusionPx: 0 },
    ]);
    expect(piece!.startEdge).toEqual({ advancePx: 0, protrusionPx: 0 });
    // No closing padding was given, so none is added to the box.
    expect(piece!.endEdge).toEqual({ protrusionPx: 0 });
  });

  it("gathers opening fields from whitespace-only pieces onto the next box", () => {
    const out = normalizeRunTexts([
      { text: "Lead ", run: 0 },
      { text: " ", run: 1, padStartPx: 4 },
      { text: "word", run: 2, boxStartProtrusionPx: 1 },
    ]);
    expect(out[1]!.startEdge).toBeUndefined();
    // The ancestor's padding is pending in front of the same glyph, so the
    // painted opening hangs by all of it.
    expect(out[2]!.startEdge).toEqual({ advancePx: 4, protrusionPx: 4 });
  });

  it("lets an explicit opening edge set the hang of everything it gathers", () => {
    const out = normalizeRunTexts([
      { text: " ", run: 1, padStartPx: 4 },
      { text: "word", run: 2, padStartPx: 9, startEdge: { advancePx: 2, protrusionPx: 1 } },
    ]);
    // The piece's own padStartPx is ignored in favour of its edge.
    expect(out[1]!.startEdge).toEqual({ advancePx: 6, protrusionPx: 1 });
  });

  it("gathers onto an atomic piece too", () => {
    const out = normalizeRunTexts([
      { text: " ", run: 0, padStartPx: 4 },
      { text: "", run: 1, atomic: { widthPx: 10 } },
    ]);
    expect(out[1]!.startEdge).toEqual({ advancePx: 4 });
  });

  it("translates closing fields on the piece that carries them", () => {
    const out = normalizeRunTexts([
      { text: "word", run: 0 },
      { text: " ", run: 1, padEndPx: 3, boxEndProtrusionPx: 1 },
      { text: "next", run: 2, padEndPx: 9, endEdge: { advancePx: 2, protrusionPx: 0 } },
    ]);
    expect(out[0]!.endEdge).toBeUndefined();
    expect(out[1]!.endEdge).toEqual({ advancePx: 3, protrusionPx: 3 });
    expect(out[2]!.endEdge).toEqual({ advancePx: 2, protrusionPx: 0 });
  });

  it("turns the painted-box flags into piece-wide protrusion suppression", () => {
    const out = normalizeRunTexts([
      { text: "a", run: 0, paintedBox: true },
      { text: "b", run: 0, paintedStart: true },
      { text: "c", run: 0, paintedEnd: true },
    ]);
    expect(out.map((piece) => piece.suppressProtrusion)).toEqual([
      { start: true, end: true },
      { start: true, end: false },
      { start: false, end: true },
    ]);
    expect(out.every((piece) => !("paintedBox" in piece || "paintedStart" in piece))).toBe(true);
  });

  it("builds the same items from the deprecated fields as from the edges they mean", () => {
    const legacy: RunText[] = [
      { text: "Lead ", run: 0 },
      { text: " ", run: 1, padStartPx: 4 },
      { text: "“chip,”", run: 1, boxStartProtrusionPx: 2, padEndPx: 3 },
      { text: " ", run: 1, boxEndProtrusionPx: 1 },
      { text: " tail.", run: 0 },
    ];
    const edges: RunText[] = [
      { text: "Lead ", run: 0 },
      { text: " ", run: 1 },
      {
        text: "“chip,”",
        run: 1,
        startEdge: { advancePx: 4, protrusionPx: 4 },
        endEdge: { advancePx: 3 },
      },
      { text: " ", run: 1, endEdge: { protrusionPx: 1 } },
      { text: " tail.", run: 0 },
    ];
    const runs = [mockRun(), mockRun()];
    for (const protrusion of [latinProtrusion, false as const]) {
      const opts = { ...defaultBuildOptions, protrusion };
      expect(buildItems(legacy, runs, opts, mockMeasure).items).toEqual(
        buildItems(edges, runs, opts, mockMeasure).items,
      );
    }
  });
});

describe("resolveRunEdges", () => {
  it("leaves the scan as the reader wrote it", () => {
    const chip = element("span");
    const scan = scanOf([
      { text: "Some " },
      {
        text: "chip",
        padStartPx: 4,
        padEndPx: 4,
        boxStartProtrusionPx: 4,
        boxEndProtrusionPx: 4,
        boxStartProtrusionOwner: chip,
        boxEndProtrusionOwner: chip,
        padEndOwner: chip,
      },
      { text: " end." },
    ]);
    const before = scan.runs.map((run) => ({ ...run }));
    const edges = resolveRunEdges(scan);
    runTexts(scan, edges);
    expect(scan.runs).toEqual(before);
    expect(edges[1]).toEqual({
      start: { advancePx: 4, protrusionPx: 4, marginOwner: chip },
      end: { advancePx: 4, protrusionPx: 4, marginOwner: chip, paintOwner: chip },
    });
    expect(edges[0]).toEqual({});
  });
});

describe("the DOM entries", () => {
  // The translation exists for headless callers of justif/core. The DOM
  // builds EdgePieces itself, and the bundler splits shared code by module,
  // so one DOM import of items.ts would ship the translation in every bundle
  // that never exposes buildItems.
  it.each(["src/index.ts", "src/auto.ts"])(
    "%s never loads the deprecated-field translation",
    (entry) => {
      const graph = runtimeGraph(entry);
      expect(graph).toContain(sourcePath("src/core/item-builder.ts"));
      expect(graph).not.toContain(sourcePath("src/core/items.ts"));
      expect(graph).not.toContain(sourcePath("src/core/inline-edge.ts"));
    },
  );

  it("are not what justif/core loads", () => {
    expect(runtimeGraph("src/core.ts")).toContain(sourcePath("src/core/inline-edge.ts"));
  });
});
