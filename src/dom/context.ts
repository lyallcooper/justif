/**
 * The one object a controller's passes share.
 *
 * A controller is assembled from passes that call each other in a cycle: the
 * resize drain re-patches paragraphs and flushes their corrections, the
 * correction pass re-patches, re-prices and asks float tracking to verify
 * what it measured, float tracking queues re-layouts back on the drain, and
 * the patch pass rebinds float observation after every write. No order of
 * construction satisfies every one of those edges, so none is attempted.
 * Every factory receives this context, keeps it, and reaches every other pass
 * through it at call time.
 *
 * Each pass module still declares exactly what it uses, as a narrow `*Host`
 * view of this context, and `createControllerContext` hands the context to
 * each factory typed as that view: what one pass may touch of another is
 * written down in one place per pass, and checked.
 *
 * The passes are filled in as their factories return, and reading one before
 * that throws. A factory that reached for another pass while it was still
 * being built would therefore fail on the spot, at construction, every time,
 * rather than find `undefined` at some later call.
 */

import type { JustifyOptions, ResolvedOptions } from "../options.js";
import { createCorrectionPass, type CorrectionPass } from "./correction-pass.js";
import { createDrain, createDrainQueues, type Drain, type DrainQueues } from "./drain.js";
import { createFloatTracking, type FloatTracking } from "./floats.js";
import { createMetricsPass, type MetricsPass } from "./metrics.js";
import { type ParaState, restoreParagraph, states } from "./paragraph-state.js";
import { createPatchPass, type PatchPass } from "./patch.js";
import {
  type AdoptionRecord,
  createAdoptionRecord,
  createRereadPass,
  type RereadPass,
} from "./reread.js";

/** The layout settings every pass reads at use time. Replaced as a whole by
 * `applyLayoutOptions()`, so a reader must not hold on to one across calls. */
export type LayoutSettings = Omit<ResolvedOptions, "hyphenate">;

/** The layout settings out of one resolution. `hyphenate` stays behind: it is
 * fixed for a controller's lifetime, and its memoized cache must survive a
 * reconfiguration. */
export function layoutSettingsOf(resolved: ResolvedOptions): LayoutSettings {
  const { breakOpts, buildOpts, lastLineMinWidth, expansion, spacing, protrusionCtx } = resolved;
  return { breakOpts, buildOpts, lastLineMinWidth, expansion, spacing, protrusionCtx };
}

/** The passes one controller is built from. */
export interface ControllerPasses {
  /** Scan → per-run metrics → breaker items. */
  readonly metrics: MetricsPass;
  /** Line measures, breaking and the segment write. */
  readonly patch: PatchPass;
  /** Float intrusion geometry: its re-reads, the float's own resize
   * observation, and the post-patch verification. */
  readonly floats: FloatTracking;
  /** The frame-budgeted resize drain and the viewport tracking that orders it. */
  readonly drain: Drain;
  /** The measured wrap guarantee and the width negotiation it depends on. */
  readonly corrections: CorrectionPass;
  /** Re-reading author styling and re-deciding from it. */
  readonly reread: RereadPass;
}

/**
 * What the controller itself provides to its passes: the operations that span
 * several of them, or belong to the controller's own lifecycle rather than to
 * any one pass.
 */
export interface ControllerOperations {
  /** Read `targets` and enhance whatever of them can be, by the same adoption
   * sequence the first pass runs. */
  adopt(targets: readonly HTMLElement[]): void;
  /** Point every observer at this paragraph as it now stands, or stop
   * observing it if this controller no longer manages it. */
  resyncObservation(p: HTMLElement): void;
  /** Stop width observation of `p` for the rest of this frame, because it is
   * about to be re-broken inside the observer's own delivery. */
  suspendWidthObservation(p: HTMLElement): void;
  /** Take the font-probe baselines again, against the paragraphs as they
   * stand. */
  reprobeBaselines(): void;
  /** If the content's faces no longer measure what the font-probe baselines
   * say, re-measure every paragraph against them, as a font load does, and
   * return true. For layout work that would otherwise reuse the measurements
   * on record: what a font string draws can change with no font event. */
  reconcileFonts(): boolean;
}

export interface ControllerContext extends ControllerPasses, ControllerOperations {
  /** Stamped into every state this controller creates, so a paragraph another
   * controller has taken over is recognizable as no longer ours. */
  readonly owner: symbol;
  /** Every paragraph this controller holds, in document order. */
  readonly paragraphs: readonly HTMLElement[];
  /** Every decision this controller has made about each paragraph. */
  readonly record: AdoptionRecord;
  /** Everything queued for a later frame, plus the passive viewport state.
   * Shared because the patch pass queues a correction, the correction pass
   * parks one, float tracking queues a re-layout, and the drain works
   * through them all. */
  readonly queues: DrainQueues;
  /** True once the controller has been torn down. Checked by everything that
   * runs later than the call that scheduled it, because a user callback may
   * destroy the controller mid-pass. */
  destroyed: boolean;
  /** The layout configuration as it stands right now. */
  layout: LayoutSettings;
  /** Owned live state for `p`: undefined when another controller took it
   * over, or none manages it at all. */
  ownedState(p: HTMLElement): ParaState | undefined;
  /** Tell user code this paragraph was declined, and why. */
  emitSkip(p: HTMLElement, reason: string): void;
  /** Tell user code a paragraph's rendering changed. */
  emitRelayout(p: HTMLElement): void;
  /** Leave `p` in its author DOM for good and tell user code why. Returns
   * whether its rendering changed (a relayout notification is then due). */
  bailToNative(p: HTMLElement, reason: string): boolean;
}

/** Build one controller's context and every pass in it. */
export function createControllerContext(
  paragraphs: readonly HTMLElement[],
  /** Read at call time for its callbacks, never copied. */
  options: JustifyOptions,
  layout: LayoutSettings,
  operations: ControllerOperations,
): ControllerContext {
  const built: { -readonly [K in keyof ControllerPasses]?: ControllerPasses[K] } = {};
  const pass = <K extends keyof ControllerPasses>(name: K): ControllerPasses[K] => {
    const found = built[name];
    if (found === undefined) {
      throw new Error(`justif: the ${name} pass was used before it was built`);
    }
    return found;
  };
  const owner = Symbol("justif-controller");
  const record = createAdoptionRecord();

  const ctx: ControllerContext = {
    owner,
    paragraphs,
    record,
    queues: createDrainQueues(),
    destroyed: false,
    layout,
    ownedState(p) {
      const state = states.get(p);
      return state !== undefined && state.owner === owner ? state : undefined;
    },
    // Isolated like emitRelayout: a throwing onSkip must never disturb the
    // fail-safe path that is busy leaving a paragraph native.
    emitSkip(p, reason) {
      try {
        options.onSkip?.(p, reason);
      } catch (err) {
        console.error("justif: onSkip callback threw", err);
      }
    },
    // User callbacks are isolated like observer callbacks: one throwing
    // onRelayout must not abort the batch or kill a drain slice.
    emitRelayout(p) {
      try {
        options.onRelayout?.(p);
      } catch (err) {
        console.error("justif: onRelayout callback threw", err);
      }
    },
    bailToNative(p, reason) {
      const changed = states.get(p)?.enhanced === true;
      restoreParagraph(p);
      record.bailed.add(p);
      ctx.emitSkip(p, reason);
      return changed;
    },
    adopt: operations.adopt,
    resyncObservation: operations.resyncObservation,
    suspendWidthObservation: operations.suspendWidthObservation,
    reprobeBaselines: operations.reprobeBaselines,
    reconcileFonts: operations.reconcileFonts,
    get metrics() {
      return pass("metrics");
    },
    get patch() {
      return pass("patch");
    },
    get floats() {
      return pass("floats");
    },
    get drain() {
      return pass("drain");
    },
    get corrections() {
      return pass("corrections");
    },
    get reread() {
      return pass("reread");
    },
  };

  built.metrics = createMetricsPass(ctx);
  built.patch = createPatchPass(ctx);
  built.drain = createDrain(ctx);
  built.floats = createFloatTracking(ctx);
  built.reread = createRereadPass(ctx);
  built.corrections = createCorrectionPass(ctx);
  return ctx;
}
