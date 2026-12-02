/**
 * Turning a paragraph's scan into the measured items a break runs on.
 *
 * The scan says what the text is and how it is styled; this is where that
 * becomes numbers — per-run glyph metrics, then the breaker's item stream,
 * split at every hard break because each `<br>`-delimited part is optimized
 * independently.
 *
 * Everything here is derived, and derived from the same four settings, so it
 * all goes stale together: a font arriving, an expansion or spacing change, a
 * different protrusion model. That is why the rebuild is one call rather than
 * a pair of assignments repeated at each site that needs it.
 *
 * Measurement targets whatever fonts are RENDERING at the moment it runs. A
 * face still loading is measured as its fallback — consistently, in canvas and
 * DOM alike — and the layout converges once it settles.
 */

import { describeError } from "../core/errors.js";
import { buildItemsFromPieces } from "../core/item-builder.js";
import {
  type BuildOptions,
  type ExpansionOptions,
  ItemType,
  type RunMetrics,
} from "../core/types.js";
import {
  collectDomMeasurements,
  type DomTexts,
  type FontSpec,
  measureExactly,
  queueDomTexts,
  requiresDomMeasurement,
} from "./measure.js";
import { declarationSet, type ParaPart, type ParaState, states } from "./paragraph-state.js";
import { type HardBreak, type ParagraphScan } from "./read.js";
import type { AdoptionRecord } from "./reread.js";
import type { ProtrusionSettings } from "./protrusion-tables.js";
import { type RunEdges, resolveRunEdges } from "./run-edges.js";
import { buildRunMetrics, measureFor, runTexts } from "./run-metrics.js";

/** The settings every derived number here depends on. Taken at use time: a
 * live controller can be reconfigured, and the next build must use the new
 * values. */
export interface MetricsOptions {
  buildOpts: BuildOptions;
  expansion: ExpansionOptions | false;
  spacing: { stretch: number; shrink: number; pull?: number };
  protrusionCtx: ProtrusionSettings;
}

/** What the metrics pass needs from the controller that owns the paragraphs. */
export interface MetricsHost {
  /** The controller's layout configuration as it stands right now. */
  readonly layout: MetricsOptions;
  /** Stamped into every state this pass creates, so a paragraph another
   * controller has taken over is recognizable as no longer ours. */
  readonly owner: symbol;
  /** Where scans wait to be promoted, where a decline is recorded, and the
   * style attribute a re-read paragraph carries over. */
  readonly record: AdoptionRecord;
  /** Tell user code this paragraph was declined, and why. */
  emitSkip(p: HTMLElement, reason: string): void;
}

export type MetricsPass = ReturnType<typeof createMetricsPass>;

export function createMetricsPass(host: MetricsHost) {
  const { record } = host;
  const buildParts = (
    scan: ParagraphScan,
    runsMetrics: RunMetrics[],
    runEdges: readonly RunEdges[],
    specByKey: Map<string, FontSpec>,
  ): ParaPart[] => {
    const { buildOpts } = host.layout;
    // RTL paragraphs never letterspace: tracking inside Arabic cursive
    // joining is typographically wrong, and engines disagree on whether
    // joined pairs receive letter-spacing at all — the width model would
    // drift by pixels per word. (Hyphenation is likewise suppressed, via
    // noHyphens in buildRunMetrics.)
    const opts = scan.direction === "rtl" ? { ...buildOpts, tracking: false as const } : buildOpts;
    const texts = runTexts(scan, runEdges);
    const measure = measureFor(specByKey);
    const parts: ParaPart[] = [];
    let startRun = 0;
    const append = (endRun: number, breakAfter: HardBreak | null): void => {
      const para = buildItemsFromPieces(texts.slice(startRun, endRun), runsMetrics, opts, measure);
      // First-line protrusion is a property of the CSS paragraph, not of
      // each independently optimized hard-break segment. A leading <br>
      // consumes that first formatted line too, so every later segment
      // uses ordinary line-start protrusion from its first box onward.
      if (parts.length > 0) {
        for (const item of para.items) {
          if (item.type === ItemType.Box) item.lpFirst = item.lp;
        }
      }
      parts.push({ para, breakAfter });
      startRun = endRun;
    };
    for (const hardBreak of scan.hardBreaks) {
      append(hardBreak.afterRun, hardBreak);
    }
    append(texts.length, null);
    return parts;
  };

  /**
   * The strings each DOM-measured scan looked up in its last build. The same
   * scan under the same text asks for the same strings again, so a re-measure
   * can probe them up front without a discovery build of its own.
   */
  const domTextsByScan = new WeakMap<ParagraphScan, DomTexts>();

  /** Re-derive a live paragraph's metrics and items in place, against the
   * settings and font metrics as they stand now. */
  const rebuildMetrics = (state: ParaState): void => {
    const { expansion, spacing, protrusionCtx } = host.layout;
    type Built = { runsMetrics: RunMetrics[]; runEdges: readonly RunEdges[]; parts: ParaPart[] };
    const build = (): Built => {
      const runsMetrics = buildRunMetrics(state.scan, expansion, spacing, protrusionCtx);
      const runEdges = resolveRunEdges(state.scan);
      return {
        runsMetrics,
        runEdges,
        parts: buildParts(state.scan, runsMetrics, runEdges, state.specByKey),
      };
    };
    let built: Built;
    if (state.scan.specs.some(requiresDomMeasurement)) {
      const { result, texts } = measureExactly(build);
      domTextsByScan.set(state.scan, texts);
      built = result;
    } else built = build();
    state.runsMetrics = built.runsMetrics;
    state.runEdges = built.runEdges;
    state.parts = built.parts;
  };

  /**
   * Pre-shape every string that needs real DOM measurement, in ONE hidden
   * batch: variant-bearing runs (small-caps and friends) can't be measured on
   * canvas, and discovering them one paragraph at a time would pay a hidden
   * layout each. A scan that has been built before already says which strings
   * those are; any other is discovered by a build whose results are thrown
   * away. The real pass then finds its widths cached, and builds once. Throws
   * are swallowed: the real pass owns the per-paragraph fail-safe and will
   * bail that paragraph alone.
   */
  const warmDomWidths = (
    entries: readonly { scan: ParagraphScan; specByKey: Map<string, FontSpec> }[],
  ): void => {
    const { expansion, spacing, protrusionCtx } = host.layout;
    collectDomMeasurements(() => {
      for (const { scan, specByKey } of entries) {
        if (!scan.specs.some(requiresDomMeasurement)) continue;
        const known = domTextsByScan.get(scan);
        if (known !== undefined) {
          queueDomTexts(known);
          continue;
        }
        try {
          buildParts(
            scan,
            buildRunMetrics(scan, expansion, spacing, protrusionCtx),
            resolveRunEdges(scan),
            specByKey,
          );
        } catch {
          /* deliberately ignored; see above */
        }
      }
    });
  };

  /** The entries `warmDomWidths` needs for a batch of freshly scanned
   * paragraphs — only those whose runs actually require DOM measurement. */
  const domWidthEntriesFor = (
    scannable: readonly HTMLElement[],
  ): { scan: ParagraphScan; specByKey: Map<string, FontSpec> }[] =>
    scannable.flatMap((p) => {
      const scan = record.scanned.get(p);
      return scan === undefined || !scan.specs.some(requiresDomMeasurement)
        ? []
        : [{ scan, specByKey: new Map(scan.specs.map((spec) => [spec.key, spec])) }];
    });

  /** Phase 2: measurement + item building, against the fonts currently
   * rendering (still-loading faces measure as their fallbacks and
   * converge later). */
  const prepare = (p: HTMLElement): boolean => {
    // Any live state, enhanced or native one-line, belongs to a controller
    // that won the race (owned states are dropped before a re-adoption).
    if (states.has(p)) {
      record.scanned.delete(p); // drop our scan rather than overwrite theirs
      return true;
    }
    const scan = record.scanned.get(p);
    if (scan === undefined) return false;
    record.scanned.delete(p);

    try {
      // Keyed on the MEASUREMENT key, so specs that differ only in a
      // key-excluded field (`hyphens`) collapse to one entry — deliberately:
      // they measure identically. See FontSpec.key.
      const specByKey = new Map<string, FontSpec>();
      for (const spec of scan.specs) specByKey.set(spec.key, spec);
      const state: ParaState = {
        owner: host.owner,
        original: document.createDocumentFragment(),
        originalStyleAttr: record.carriedStyleAttr.has(p)
          ? (record.carriedStyleAttr.get(p) ?? null)
          : p.getAttribute("style"),
        originalDeclarations: declarationSet(p.style),
        scan,
        runsMetrics: [],
        runEdges: [],
        specByKey,
        parts: [],
        width: scan.contentWidth,
        lastPatch: "",
        enhanced: false,
        renderedFloat: null,
        nativeIndent: null,
        masked: [],
      };
      rebuildMetrics(state);
      states.set(p, state);
    } catch (error) {
      // Same fail-safe as the scan: this paragraph stays native.
      record.bailed.add(p);
      host.emitSkip(p, `threw while measuring: ${describeError(error)}`);
      return false;
    }
    return true;
  };

  return { domWidthEntriesFor, prepare, rebuildMetrics, warmDomWidths };
}
