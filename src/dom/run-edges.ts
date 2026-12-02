/**
 * Inline boundaries per styled run: what the reader's raw padding, painted
 * insets and generated content add up to where an element meets its glyphs.
 *
 * The reader records each element's extras on its first and last raw runs,
 * which may be whitespace-only, and it cannot measure generated content with
 * the fonts the metrics pass will use. Resolving them here, once per metrics
 * build, gives the item builder, the segment builder and the line-end pass
 * the same values to read.
 */

import { textMakesBox } from "../core/text-scan.js";
import type { InlineEdge } from "../core/types.js";
import { measureWidth } from "./measure.js";
import type { ParagraphScan, StyledRun } from "./read.js";

/** One side of a run's resolved boundary, in the core's form plus what the
 * renderer needs to place it. */
export interface RunEdge extends InlineEdge {
  /** Generated content occupies the boundary. */
  generated?: true;
  /** Painted inline whose clone takes this side's line-edge margin when the
   * boundary meets the margin. */
  marginOwner?: Element;
  /** Closing side: the clone whose border edge closes the advance. */
  paintOwner?: Element;
}

/** A run's opening and closing boundaries. */
export interface RunEdges {
  readonly start?: RunEdge;
  readonly end?: RunEdge;
}

const NO_EDGES: RunEdges = {};

/** Each run's boundaries, aligned index-for-index with `scan.runs`. */
export function resolveRunEdges(scan: ParagraphScan): readonly RunEdges[] {
  const runs = scan.runs;
  const starts = runs.map(ownStart);
  const ends = runs.map(ownEnd);
  // A painted inset or generated content makes the boundary fixed. Its
  // advance gathers every ancestor's padding on the same side, which may sit
  // on whitespace-only runs, and lands on the run holding the glyph it meets.
  // The runs it was gathered from then carry nothing of their own on that
  // side, or the item and segment builders would count it twice.
  const gathered: number[] = [];
  for (const side of ["start", "end"] as const) {
    gathered.length = 0;
    let advance = 0;
    let painted = false;
    let generated = false;
    let present = false;
    let owner: Element | undefined;
    const out = side === "start" ? starts : ends;
    for (let k = 0; k < runs.length; k++) {
      const i = side === "start" ? k : runs.length - 1 - k;
      const run = runs[i]!;
      const pad = side === "start" ? run.padStartPx : run.padEndPx;
      const hang = side === "start" ? run.boxStartProtrusionPx : run.boxEndProtrusionPx;
      const content = side === "start" ? run.generatedStart : run.generatedEnd;
      present ||= pad !== undefined || hang !== undefined || content !== undefined;
      advance += pad ?? 0;
      painted ||= hang !== undefined;
      generated ||= content !== undefined;
      for (const value of content ?? []) {
        advance += measureWidth(value.text, scan.specs[value.spec]!) + value.insetPx;
      }
      // Walking back, the first closing owner met is the outermost element.
      if (owner === undefined) owner = run.padEndOwner;
      if (run.atomic === undefined && !textMakesBox(run.text)) {
        gathered.push(i);
        continue;
      }
      if (present && (generated || painted)) {
        // Generated ink occupies the boundary: neither it nor punctuation
        // behind it is eligible for decoration or character hanging.
        const edge: RunEdge = {
          advancePx: advance,
          protrusionPx: painted && !generated ? advance : 0,
        };
        if (generated) edge.generated = true;
        if (side === "start") {
          if (run.boxStartProtrusionOwner !== undefined) {
            edge.marginOwner = run.boxStartProtrusionOwner;
          }
        } else {
          const marginOwner = run.boxEndProtrusionOwner ?? owner;
          if (marginOwner !== undefined) edge.marginOwner = marginOwner;
          if (owner !== undefined) edge.paintOwner = owner;
        }
        out[i] = edge;
        for (const j of gathered) out[j] = undefined;
      }
      gathered.length = 0;
      advance = 0;
      painted = generated = present = false;
      owner = undefined;
    }
  }
  return runs.map((_, i) => {
    const start = starts[i];
    const end = ends[i];
    if (start === undefined && end === undefined) return NO_EDGES;
    const edges: { start?: RunEdge; end?: RunEdge } = {};
    if (start !== undefined) edges.start = start;
    if (end !== undefined) edges.end = end;
    return edges;
  });
}

/** The opening padding a run carries by itself, as an unpainted inset. */
function ownStart(run: StyledRun): RunEdge | undefined {
  if (run.padStartPx === undefined) return undefined;
  const edge: RunEdge = { advancePx: run.padStartPx };
  if (run.boxStartProtrusionOwner !== undefined) edge.marginOwner = run.boxStartProtrusionOwner;
  return edge;
}

/** The closing extras a run carries by itself. A painted inset recorded on a
 * whitespace-only run still closes the last box before it. */
function ownEnd(run: StyledRun): RunEdge | undefined {
  const pad = run.padEndPx;
  const hang = run.boxEndProtrusionPx;
  if (pad === undefined && hang === undefined) return undefined;
  const edge: RunEdge = {};
  if (pad !== undefined) edge.advancePx = pad;
  if (hang !== undefined) edge.protrusionPx = Math.max(hang, pad ?? 0);
  if (run.boxEndProtrusionOwner !== undefined) edge.marginOwner = run.boxEndProtrusionOwner;
  if (run.padEndOwner !== undefined) edge.paintOwner = run.padEndOwner;
  return edge;
}
