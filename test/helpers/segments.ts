import { breakParagraph } from "../../src/core/breaker.js";
import { buildItemsFromPieces } from "../../src/core/item-builder.js";
import { layoutLines } from "../../src/core/layout.js";
import {
  type BuildOptions,
  defaultBreakOptions,
  defaultBuildOptions,
  type Line,
  type LineWidths,
  type ParagraphItems,
  type RunMetrics,
} from "../../src/core/types.js";
import type { FontSpec } from "../../src/dom/measure.js";
import type { ParagraphScan, StyledRun } from "../../src/dom/read.js";
import type { RenderSegment } from "../../src/dom/render-segment.js";
import { type RunEdges, resolveRunEdges } from "../../src/dom/run-edges.js";
import { runTexts } from "../../src/dom/run-metrics.js";
import { buildRenderSegments } from "../../src/dom/segments.js";
import { charWidth, mockMeasure, mockRun } from "./mock.js";

/**
 * Node has no canvas, and the segment builder measures spaces and terminal
 * clusters through one. This stand-in gives every character its mock width,
 * except that a space and a no-break space both get the mock run's 4px space
 * advance, so word spacing comes out as exactly the glue adjustment. A font
 * whose family name contains "widenbsp" draws U+00A0 at twice that, like
 * macOS Charter.
 */
class MockCanvasContext {
  font = "";
  measureText(text: string): { width: number } {
    const wideNbsp = this.font.includes("widenbsp");
    let width = 0;
    for (const ch of text) {
      if (ch === " ") width += 4;
      else if (ch === "\u00A0") width += wideNbsp ? 8 : 4;
      else width += charWidth(ch);
    }
    return { width };
  }
}

(globalThis as Record<string, unknown>).OffscreenCanvas = class {
  getContext(): MockCanvasContext {
    return new MockCanvasContext();
  }
};

export function fontSpec(key: string, extra: Partial<FontSpec> = {}): FontSpec {
  return {
    style: "normal",
    weight: "400",
    sizePx: 16,
    family: key,
    letterSpacingPx: 0,
    wordSpacingPx: 0,
    unresolvedSpacing: "",
    stretch: "100%",
    sizeAdjust: "none",
    variationSettings: "normal",
    variantAlternates: "normal",
    variantCaps: "normal",
    variantEastAsian: "normal",
    variantEmoji: "normal",
    hyphens: "manual",
    ligatures: "normal",
    featureSettings: "normal",
    numeric: "normal",
    variantPosition: "normal",
    textTransform: "none",
    lang: null,
    kerning: "auto",
    textRendering: "auto",
    direction: "ltr",
    locale: "",
    key,
    needsDomMeasurement: false,
    ...extra,
  };
}

/** A stand-in element: the builder only passes ancestors and owners through. */
export function element(name: string): Element {
  return { name } as unknown as Element;
}

/** A run of the scan. `objectPx` makes it an atomic object of that width. */
export type RunDef = Partial<StyledRun> & { text: string; objectPx?: number };

export function scanOf(
  runs: readonly RunDef[],
  extra: Partial<ParagraphScan> = {},
  specs: readonly FontSpec[] = [fontSpec("serif")],
): ParagraphScan {
  return {
    runs: runs.map(({ objectPx, ...run }) => ({
      spec: 0,
      ancestors: [],
      ...run,
      atomic:
        objectPx === undefined
          ? undefined
          : {
              source: element(`object${objectPx}`),
              widthPx: objectPx,
              paragraph: null,
              inFlow: true,
              fonts: [],
              rendered: null,
              style: [],
            },
    })),
    hardBreaks: [],
    generated: new Map(),
    specs,
    baseSpec: 0,
    contentWidth: 300,
    textIndent: 0,
    textIndentPct: null,
    lineHeightPx: null,
    pinIntrinsicSize: false,
    justifyAll: false,
    direction: "ltr",
    floatIntrusion: null,
    authorHasNbsp: false,
    ...extra,
  } as unknown as ParagraphScan;
}

export interface Segmented {
  readonly scan: ParagraphScan;
  readonly metrics: RunMetrics[];
  readonly edges: readonly RunEdges[];
  readonly para: ParagraphItems;
  readonly lines: Line[];
  readonly segments: RenderSegment[];
}

/** The scan's items, priced with the mock measure. */
export function itemsOf(
  scan: ParagraphScan,
  options: Partial<BuildOptions> = {},
): { metrics: RunMetrics[]; edges: readonly RunEdges[]; para: ParagraphItems } {
  const metrics = scan.runs.map((run) => mockRun({ fontKey: scan.specs[run.spec]!.key }));
  const edges = resolveRunEdges(scan);
  const opts = { ...defaultBuildOptions, ...options };
  const para = buildItemsFromPieces(runTexts(scan, edges), metrics, opts, mockMeasure);
  return { metrics, edges, para };
}

/** Break and lay out the scan at `widths`, then build its segments. */
export function segment(
  scan: ParagraphScan,
  widths: LineWidths,
  options: Partial<BuildOptions> = {},
): Segmented {
  const build = { ...defaultBuildOptions, ...options };
  const { metrics, edges, para } = itemsOf(scan, options);
  const result = breakParagraph(para, widths, {
    ...defaultBreakOptions,
    lastLineMinWidth: build.lastLineMinWidth,
  });
  const lines = layoutLines(para, result, widths, build);
  const segments = buildRenderSegments(scan, metrics, edges, para, lines);
  return { scan, metrics, edges, para, lines, segments };
}

/** A line over items [start, end) as the layout would hand it over, set at
 * its natural width unless `overrides` say otherwise. */
export function lineOver(start: number, end: number, overrides: Partial<Line> = {}): Line {
  return {
    start,
    end,
    hyphenated: false,
    ratio: 0,
    fontStretch: 100,
    glueRatio: 0,
    trackRatio: 0,
    leftHang: 0,
    rightHang: 0,
    overfull: false,
    overflowPx: 0,
    width: 0,
    ...overrides,
  };
}

/** The segments each line rendered, by finding where each line's segments
 * start: every line but the first opens with its joint. */
export function segmentsByLine(segments: readonly RenderSegment[]): RenderSegment[][] {
  const out: RenderSegment[][] = [];
  for (const seg of segments) {
    if (out.length === 0 || seg.joint !== "none") out.push([]);
    out[out.length - 1]!.push(seg);
  }
  return out;
}
