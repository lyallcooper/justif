/**
 * justif — text justification for perfectionists.
 *
 * `justify(document.querySelectorAll("p"))` re-lays-out existing paragraphs
 * with Knuth-Plass optimal line breaking, character protrusion (optical
 * margin alignment, per-font via measured glyph geometry), font expansion
 * on variable fonts with a wdth axis, and optional letterfit tracking
 * (Bringhurst's ±3%). A resize re-breaks and re-renders from the scan already
 * taken, then re-measures each line's correction; `destroy()` restores the
 * original DOM.
 */

import { describeError } from "./core/errors.js";
import { clearCalibrationCache } from "./dom/calibrate.js";
import { clearOpticalCache } from "./dom/optical.js";
import { clearMeasureCache } from "./dom/measure.js";
import { joinClipboardCleanup } from "./dom/clipboard.js";
import { createControllerContext, layoutSettingsOf } from "./dom/context.js";
import type { PatchEntry } from "./dom/correction-pass.js";
import {
  collectFontProbes,
  type FontProbe,
  probesChanged,
  probesMatchLastClear,
  recordClearAdvances,
  reprobeBaselines,
} from "./dom/font-probes.js";
import { createWidthObserver, type WidthObserver } from "./dom/observe.js";
import { restoreParagraph, states, suppressAutosizingForScan } from "./dom/paragraph-state.js";
import {
  contentWidthOf,
  IMAGE_STILL_LOADING,
  type ParagraphScan,
  readParagraph,
  refreshAtomicWidths,
  supportsSpec,
  unsupportedSpecReason,
} from "./dom/read.js";
import { styleKeyNow } from "./dom/reread.js";
import { beginScanBatch, endScanBatch, type ScanBatch } from "./dom/scan-batch.js";
import { clearComposedProtrusionCache } from "./dom/protrusion-tables.js";
import { watchSelection } from "./dom/write.js";
import {
  type JustifyOptions,
  LAYOUT_OPTION_KEYS,
  type LayoutOptions,
  resolveOptions,
} from "./options.js";

export { kinsokuNotAtLineEnd, kinsokuNotAtLineStart } from "./core/cjk.js";
export type { ExpansionOptions, Line, ProtrusionTable, TrackingOptions } from "./core/types.js";
export {
  composeProtrusion,
  type HangingPunctuationMode,
  hangingCharacters,
  hangingPunctuation,
  latinProtrusion,
} from "./core/protrusion.js";
export { fontProtrusion } from "./core/protrusion-fonts.js";
export type { HangingPunctuationOptions, JustifyOptions, LayoutOptions } from "./options.js";
export { layoutDefaults } from "./options.js";

export interface JustifyController {
  /**
   * Resolves once the content's font faces have settled (loaded or
   * failed) and the layout converged on them. The text is enhanced
   * earlier than this — justify() commits synchronously against
   * whatever fonts are rendering at call time, so a still-loading
   * webfont shows its fallback justified until the faces settle.
   */
  readonly ready: Promise<void>;
  /**
   * Re-measure with the currently loaded font files and re-layout. The same
   * happens automatically when webfonts finish loading, and when a later
   * layout (a resize, `rescan()`, `applyLayoutOptions()`) finds that the fonts
   * now measure differently, as when an engine switches the system fallback
   * it draws a script with. The original scan is reused, so CSS changes need
   * `rescan()` and content changes a fresh controller.
   */
  refresh(): void;
  /**
   * Re-read author CSS and re-enhance wherever it now reads differently: what to
   * call after changing the styling of managed paragraphs — `hyphens`, the font,
   * `letter-spacing`, `white-space`, `line-height`, `text-indent` — from a
   * stylesheet, a class, a theme toggle, or the devtools inspector.
   *
   * Returns the paragraphs it re-read. Ones whose styling is unchanged are left
   * strictly alone, so calling this on every suspicion is cheap: the check is one
   * computed-style read each. Paragraphs previously DECLINED are retried on the
   * same terms, since a style change is exactly what can make one eligible;
   * so is one declined while an image was still sizing an atomic box, once
   * that image has settled (which the controller also does by itself).
   *
   * `targets` narrows the work to some of this controller's paragraphs; omitted,
   * it considers all of them. Paragraphs released by `unjustify()` stay released.
   *
   * A re-read paragraph is restored to its author DOM and enhanced again, so a
   * selection, caret or focus inside one does not survive. (`refresh()` and a
   * resize re-render in place, and put focus and a single-range selection back.)
   * Text `content` changes are still out of scope: what gets re-read is the CSS.
   */
  rescan(targets?: Iterable<Element>): readonly HTMLElement[];
  /**
   * Replace this controller's layout settings and re-lay out its paragraphs,
   * reusing the existing scan. Cheaper than `destroy()` + `justify()`, and it
   * keeps observers, clipboard registration, and paragraph identity.
   *
   * `config` is COMPLETE, not a patch: a field left out takes the library
   * default, which is how a caller restores one. Anything outside
   * `LayoutOptions` is untouched — notably `hyphenate` (with its memoized
   * cache), `onSkip`, and `onRelayout`. `cleanClipboard` and `observeResize`
   * are deliberately not reconfigurable: the first registers a shared copy
   * handler once, and the second attaches observers once, so changing either
   * needs a fresh controller.
   */
  applyLayoutOptions(config: LayoutOptions): void;
  /**
   * Restore the original DOM and disconnect observers. A style attribute
   * nothing else has touched comes back exactly as written; one edited since
   * the enhancement keeps those edits, losing only justif's declarations.
   */
  destroy(): void;
  readonly paragraphs: readonly HTMLElement[];
  /**
   * The subset of `paragraphs` this controller still manages. Absent are ones
   * it declined, ones released by `destroy()` or `unjustify()`, and ones whose
   * enhancement was removed from the DOM from outside.
   *
   * Paragraphs sitting in native one-line layout ARE managed: they carry no
   * `data-justif` attribute, but the controller still holds their measurements
   * and watches for a measure narrow enough to make line breaking useful. Test
   * this rather than the attribute to ask "is this enhancement still live?".
   *
   * The attribute answers the OTHER question, "is justif's rendering on the
   * page right now?": every enhancement sets `data-justif` and every restore
   * removes it, so a managed paragraph without the attribute is one the
   * controller is watching but currently renders natively — a paragraph
   * short enough for one line, or one whose leading float leaves no room to
   * set beside it. Both signals are supported; they are two questions.
   */
  readonly managed: readonly HTMLElement[];
}

// Paragraph state and author-style masking: ./dom/paragraph-state.js.

/**
 * Every face in the document's font set, with the load status it had when the
 * shared measurement caches were last dropped; null before the first drop.
 */
let fontsAtLastClear: Array<readonly [FontFace, FontFaceLoadStatus]> | null = null;

function fontSetNow(): Array<readonly [FontFace, FontFaceLoadStatus]> {
  const faces: Array<readonly [FontFace, FontFaceLoadStatus]> = [];
  document.fonts.forEach((face) => faces.push([face, face.status]));
  return faces;
}

/** What every live controller shares with the others about its fonts. */
interface LiveController {
  /** Its font probes, read when the caches are dropped so that each probe
   * knows what it measured at that moment. */
  fontProbes(): readonly FontProbe[];
  /** Its probe guard (`reconcileFonts` in `justify`), run when another
   * controller finds that the faces changed without a font event. */
  reconcileFonts(): boolean;
}

const liveControllers = new Set<LiveController>();

/** True while one controller's finding is being passed on to the others, so
 * that each of them reacts to it without passing it on again. */
let reconcilingOthers = false;

/**
 * Drop the measurement caches every controller shares, which describe the
 * letterforms that were rendering when each entry was measured.
 *
 * `unlessCurrentFor` is for font-load handlers, which pass their controller's
 * probes. Every controller runs its own handler on one load (the drop-in
 * starts one per language), and each used to drop the caches, throwing away
 * what the controllers before it had just re-measured against the very same
 * faces. So a handler keeps them when nothing they were measured against has
 * moved since the last drop: no face added, removed, or changed in status, and
 * every one of its probes measuring what it did at that drop. Comparing faces,
 * rather than recognizing the event or promise that delivered the load, is
 * what covers each controller's own `fonts.load()` promise too, which no other
 * controller shares; and a face that finishes loading between two handlers
 * changes its status, so the later handler still drops what was measured
 * before it arrived.
 *
 * The probes are needed as well because the face set does not decide what a
 * font string draws. A face edited in place (its `unicode-range`, its
 * `family`) keeps its identity and status, and an engine can switch the
 * system fallback it uses for a script the first-listed face lacks; neither
 * is announced. A handler that kept the caches for an unchanged face set
 * after such a change would re-lay out from the old widths and then adopt the
 * new ones as its baseline, so nothing would ever notice again. The probes
 * are read for every live controller at each drop, which is what lets the
 * second controller on one load recognize that the first has already dropped
 * against the widths it sees now.
 *
 * Anything else (`refresh()`, a teardown) drops them unconditionally.
 */
function clearFontCaches(unlessCurrentFor?: readonly FontProbe[]): void {
  const now = fontSetNow();
  const last = fontsAtLastClear;
  if (
    unlessCurrentFor !== undefined &&
    last !== null &&
    last.length === now.length &&
    now.every(([face, status], i) => last[i]![0] === face && last[i]![1] === status) &&
    probesMatchLastClear(unlessCurrentFor)
  ) {
    return;
  }
  fontsAtLastClear = now;
  for (const controller of liveControllers) recordClearAdvances(controller.fontProbes());
  clearMeasureCache();
  clearCalibrationCache();
  // Measured protrusion is derived from rasterized glyphs, so it goes stale
  // for exactly the same reason widths do: a table measured before the
  // webfont arrived describes the fallback's letterforms.
  clearOpticalCache();
  clearComposedProtrusionCache();
}

function noopController(): JustifyController {
  return {
    ready: Promise.resolve(),
    refresh() {},
    rescan: () => [],
    applyLayoutOptions() {},
    destroy() {},
    paragraphs: [],
    managed: [],
  };
}

export function justify(
  targets: Element | Iterable<Element>,
  options: JustifyOptions = {},
): JustifyController {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return noopController();
  }

  const paragraphs: HTMLElement[] = [];
  for (const el of targets instanceof Element ? [targets] : targets) {
    if (el instanceof HTMLElement) paragraphs.push(el);
  }

  /** Membership, for the `rescan(targets)` filter: the drop-in hands every
   * controller the same set of changed paragraphs, so this is asked once per
   * target per controller and a linear scan of `paragraphs` showed up as real
   * time on long pages. */
  const owned = new Set(paragraphs);

  const initialResolution = resolveOptions(options);
  /** Fixed for this controller's lifetime: `hyphenate` is outside the
   * reconfigurable subset, and its memoized cache must survive one. */
  const { hyphenate } = initialResolution;
  /**
   * The options a reconfiguration must preserve — callbacks, the hyphenator,
   * breaker penalties. The layout keys are stripped so that a field omitted
   * from applyLayoutOptions() resolves to the LIBRARY default instead of to
   * whatever this controller happened to be constructed with.
   */
  const fixedOptions: JustifyOptions = { ...options };
  for (const key of LAYOUT_OPTION_KEYS) delete fixedOptions[key];

  // Every pass, and the state they share, lives in ./dom/context.js. The
  // operations handed over here belong to this controller rather than to any
  // one pass.
  const ctx = createControllerContext(paragraphs, options, layoutSettingsOf(initialResolution), {
    adopt,
    resyncObservation,
    suspendWidthObservation,
    reprobeBaselines: reprobeFontBaselines,
    reconcileFonts,
  });
  const { emitRelayout, emitSkip, ownedState, queues, bailToNative } = ctx;
  const { awaitingImages, bailed, decidedStyleKey, floatDecisions, scanned } = ctx.record;
  const { drain, floats } = ctx;
  const { domWidthEntriesFor, prepare, rebuildMetrics, warmDomWidths } = ctx.metrics;
  const { safePatch } = ctx.patch;
  const { flushPatches } = ctx.corrections;
  const { reread } = ctx.reread;

  /** Declines found by `scanParagraph`, reported once the scan batch has
   * restored the styles it borrowed. */
  const pendingSkips: Array<{ p: HTMLElement; reason: string }> = [];
  /** Phase 1: normalized computed-style and DOM reads; no font measurement. */
  const scanParagraph = (p: HTMLElement, batch: ScanBatch): boolean => {
    // Held already, enhanced or in native one-line layout: idempotent, and a
    // foreign controller's paragraph is never re-read over its live state.
    // (This controller drops its own state before re-adopting one.)
    if (states.has(p)) return true;
    if (bailed.has(p)) return false;
    if (scanned.has(p)) return true;
    // Fail-safe: this library's contract is "enhance or leave native" —
    // an unexpected exception on one paragraph (a bug, hostile content)
    // must downgrade THAT paragraph to native rendering, never abort the
    // controller or poison its siblings.
    let scan: ParagraphScan | string;
    try {
      scan = readParagraph(p, batch);
      if (typeof scan !== "string") {
        if (scan.floatIntrusion?.kind === "element") floatDecisions.add(p);
        const bad = scan.specs.find((sp) => !supportsSpec(sp));
        if (bad !== undefined) scan = unsupportedSpecReason(bad)!;
      }
    } catch (error) {
      scan = `threw while scanning: ${describeError(error)}`;
    }
    // Recorded either way, and here rather than after the enhancement lands:
    // this is the last moment the paragraph is in its author styling, which is
    // exactly what the key has to describe.
    decidedStyleKey.set(p, styleKeyNow(p));
    if (typeof scan === "string") {
      if (/float|shape-outside/i.test(scan)) floatDecisions.add(p);
      if (scan.endsWith(IMAGE_STILL_LOADING)) awaitingImages.add(p);
      bailed.add(p);
      // The batch's temporary autosizing declarations are still present;
      // notify user code only after the finally block has restored them.
      pendingSkips.push({ p, reason: scan });
      return false;
    }
    scanned.set(p, scan);
    return true;
  };

  /**
   * Measurement + patch + flush for scanned paragraphs — fully synchronous,
   * no awaits, so a caller who runs it inside one task (e.g. a
   * render-blocking script, or the same task that reveals a font) gets the
   * enhanced text and everything it depends on painted in a single frame.
   * Measurement targets whatever fonts are RENDERING right now: a face
   * that is still loading is measured as its fallback — consistently, in
   * canvas and DOM alike — and the layout converges once it settles, via
   * the probe guard in onFontsLoaded.
   */
  const commit = (scannable: readonly HTMLElement[]): void => {
    warmDomWidths(domWidthEntriesFor(scannable));
    const batch: PatchEntry[] = [];
    const changed = new Set<HTMLElement>();
    for (const p of scannable) {
      if (!prepare(p)) continue;
      const outcome = safePatch(p);
      if (outcome.pending !== null) batch.push({ p, pending: outcome.pending });
      if (outcome.changed) changed.add(p);
    }
    flushPatches(batch, changed);
    for (const p of changed) emitRelayout(p);
  };

  /** Font probes for this controller's content; baselines are refreshed at
   * every commit and re-measure. */
  let fontProbes: FontProbe[] = [];
  /** This controller's entry in `liveControllers`, registered for as long as
   * its font listeners are. */
  const live: LiveController = { fontProbes: () => fontProbes, reconcileFonts };
  /** True once the needed faces settled (loaded or failed) and the layout
   * was reconciled with them — the module-level measure caches then hold
   * settled-font metrics that a future controller may safely reuse. */
  let fontsConverged = false;

  /**
   * `fonts` says what may have happened to the faces. "stale" (the default)
   * drops the measurement caches and re-probes baselines: what a font change
   * needs, because every cached advance may now describe the wrong letterforms.
   * "loaded" is a font-load handler's, and does the same except that the
   * shared caches are kept if neither the faces nor what this controller's
   * probes measure have changed since another controller dropped them
   * (`clearFontCaches`).
   *
   * A configuration change passes "unchanged": glyph advances are unaffected,
   * so re-measuring the document would be pure waste, and nothing else needs
   * invalidating either. Calibration keys already include the expansion limits
   * (`calibrate.ts`), and composed protrusion tables are keyed on the settings
   * object's identity, which a re-resolution replaces.
   */
  const remeasureAll = (
    floatGeometryFresh = false,
    fonts: "stale" | "loaded" | "unchanged" = "stale",
  ): void => {
    if (ctx.destroyed) return;
    // Atomic widths are scan inputs too. Refresh them before deriving any
    // items so a font swap or explicit refresh can never be mistaken for
    // correctable prose drift. Read from `paragraphs` rather than from a list
    // of owned ones taken before `refreshIntrusions`, which can disown a
    // paragraph mid-pass.
    for (const p of paragraphs) {
      const state = ownedState(p);
      if (state !== undefined) refreshAtomicWidths(state.scan);
    }
    if (!floatGeometryFresh) floats.refreshIntrusions();
    if (fonts !== "unchanged") {
      clearFontCaches(fonts === "loaded" ? fontProbes : undefined);
      reprobeFontBaselines();
    }
    // Taken after the float pass above, which can disown a paragraph.
    const mine = paragraphs.filter((p) => ownedState(p) !== undefined);
    // All width reads first, then all patches, then one correction flush —
    // interleaving reads with the DOM writes would force a layout per
    // paragraph.
    const widths = new Map(mine.map((p) => [p, contentWidthOf(p)]));
    warmDomWidths(mine.map((p) => states.get(p)!));
    const batch: PatchEntry[] = [];
    const changed = new Set<HTMLElement>();
    for (const p of mine) {
      const state = states.get(p)!;
      const width = widths.get(p)!;
      // "not rendered" is not a verdict: a paragraph under `display: none` (a
      // closed tab, a collapsed accordion) has no boxes to measure, but nothing
      // is wrong with it. Its metrics and breaks depend on the fonts and the
      // options, not on its boxes, so it is re-laid out at the width on record;
      // the correction pass parks its measured correction until it is shown,
      // and a width that differs by then arrives through the resize observer.
      // A paragraph that HAS boxes and measures nothing has been collapsed
      // while rendered, which is a different answer (see `fragmentBoxesOf`).
      if (typeof width === "string" && width !== "not rendered") {
        queues.drop(p);
        if (bailToNative(p, width)) changed.add(p);
        continue;
      }
      rebuildMetrics(state);
      if (typeof width === "number") state.width = width;
      state.lastPatch = "";
      const outcome = safePatch(p);
      if (outcome.pending !== null) batch.push({ p, pending: outcome.pending });
      if (outcome.changed) changed.add(p);
    }
    flushPatches(batch, changed);
    for (const p of changed) emitRelayout(p);
  };

  /** This controller's contribution to the shared copy handler. */
  const leaveClipboardCleanup =
    options.cleanClipboard === false
      ? null
      : joinClipboardCleanup({
          *enhanced() {
            for (const p of paragraphs) {
              const state = ownedState(p);
              if (state !== undefined && state.enhanced) yield [p, state.scan] as const;
            }
          },
        });

  /** Holds on the selection tracking of each document this controller
   * writes into, released at teardown. */
  const releaseSelectionWatches = [...new Set(paragraphs.map((p) => p.ownerDocument))].map(
    watchSelection,
  );

  let observer: WidthObserver | null = null;
  /**
   * A face that starts loading AFTER the initial convergence. WebKit fires
   * `loading` for it but never `loadingdone` — verified for FontFace-API
   * loads in all three engines — so on that path this `loading` listener is
   * the only notice a controller would ever get, and a font arriving late
   * would be rendered with the fallback's widths indefinitely. `fonts.ready` is
   * the portable signal for "this batch settled": it is replaced by a fresh
   * pending promise each time loading restarts, and resolves in every engine
   * once the new face is measurable. Re-entry is harmless because
   * `probesChanged()` still arbitrates, so the engines that DO fire
   * loadingdone simply find nothing left to do.
   */
  const onFontsLoading = (): void => {
    document.fonts.ready.then(
      () => {
        if (!ctx.destroyed) onFontsLoaded();
      },
      () => {},
    );
  };

  /** Late font loads only matter if they change what canvas measures: a
   * loadingdone fired moments after a commit that already measured those
   * faces (the async path's own loads, a page-driven re-justify) would
   * otherwise rewrite every paragraph for nothing. Probe advances are the
   * arbiter — the same net that catches engines whose check() reports a
   * still-loading face as available (WebKit with a loaded fallback in the
   * font string; it also fires no loadingdone for CSS-initiated loads). */
  const onFontsLoaded = (): void => {
    const metricsChanged = probesChanged(fontProbes);
    let atomicChanged = false;
    for (const p of paragraphs) {
      const state = ownedState(p);
      if (state !== undefined && refreshAtomicWidths(state.scan)) atomicChanged = true;
    }
    const floatChanged = metricsChanged
      ? floats.refreshNativeIntrusions()
      : floats.refreshIntrusions();
    if (metricsChanged || atomicChanged || floatChanged) remeasureAll(true, "loaded");
  };

  /**
   * The same probe guard, for the layout work that would otherwise reuse the
   * measurements on record: a re-break at a new width, a re-read, a
   * reconfiguration, an object resized by its image. Font events are not the
   * only way widths change. An engine can switch the system fallback it draws
   * a script with (Chromium does so while capturing a full-page screenshot,
   * for text the first-listed face has no glyphs for), and a FontFace edited
   * in place changes what its family draws; neither fires anything. Without
   * this, such a change would surface only as lines laid out short of their
   * measure, which the correction pass cannot tell from deliberate raggedness.
   *
   * Costs two canvas measurements per distinct font in the content, and the
   * callers run it once per operation, never per paragraph.
   *
   * A change found here is passed on to every other live controller, which
   * re-measures if its own probes moved too. With no font event, nothing else
   * would tell one whose paragraphs happen not to be laid out again (a fixed
   * width the resize did not reach, a language the drop-in gave a controller
   * of its own) that its widths, measured in the same fonts, are stale.
   */
  function reconcileFonts(): boolean {
    if (ctx.destroyed || !probesChanged(fontProbes)) return false;
    // The drain runs this inside the width observer's delivery, where
    // rewriting a paragraph the observer is still watching trips its loop
    // guard (see createWidthObserver), and this rewrites all of them, not
    // just the ones whose width moved. Suspending is harmless anywhere else:
    // observation resumes next frame by reporting the size already on record.
    for (const p of paragraphs) {
      if (ownedState(p) !== undefined) suspendWidthObservation(p);
    }
    floats.refreshNativeIntrusions();
    remeasureAll(true, "loaded");
    if (!reconcilingOthers) {
      reconcilingOthers = true;
      try {
        for (const other of [...liveControllers]) {
          if (other === live) continue;
          // Isolated: another controller's failure must not abort this
          // controller's own work, which may be a drain slice.
          try {
            other.reconcileFonts();
          } catch (err) {
            console.error("justif: re-measuring after a font change threw", err);
          }
        }
      } finally {
        reconcilingOthers = false;
      }
    }
    return true;
  }

  /**
   * Re-lay out `p` if one of its atomic objects has changed width: an image
   * inside one has loaded since the object was measured. Nothing else would
   * notice, because the paragraph's own measure does not move when an object
   * grows inside a line set without wrapping. Otherwise its correction, parked
   * while the image was loading, can be measured now.
   */
  const relayoutResizedObjects = (p: HTMLElement): void => {
    const state = ownedState(p);
    if (ctx.destroyed || state === undefined) return;
    // The re-measure refreshes every object's width too, this one included.
    if (reconcileFonts()) return;
    if (!refreshAtomicWidths(state.scan)) {
      drain.promote(p);
      return;
    }
    rebuildMetrics(state);
    state.lastPatch = "";
    const changed = new Set<HTMLElement>();
    const outcome = safePatch(p);
    if (outcome.changed) changed.add(p);
    flushPatches(outcome.pending === null ? [] : [{ p, pending: outcome.pending }], changed);
    for (const el of changed) emitRelayout(el);
  };

  /**
   * One capturing listener per paragraph whose layout an image can still
   * change: `load` and `error` do not bubble, but they do pass through every
   * ancestor on the way to the image. Kept while the paragraph is managed with
   * an image inside an atomic object (a lazy loader can give one its source
   * at any time), and while it waits on one to retry a decline.
   */
  const imageWatches = new Map<HTMLElement, () => void>();
  const syncImageWatch = (p: HTMLElement): void => {
    const state = ownedState(p);
    const wanted =
      !ctx.destroyed &&
      (awaitingImages.has(p) ||
        (state !== undefined &&
          state.scan.runs.some(
            (run) => run.atomic?.inFlow === true && run.atomic.source.querySelector("img") !== null,
          )));
    const stop = imageWatches.get(p);
    if (wanted === (stop !== undefined)) return;
    if (stop !== undefined) {
      stop();
      imageWatches.delete(p);
      return;
    }
    const onImage = (event: Event): void => {
      if ((event.target as Node | null)?.nodeName !== "IMG") return;
      if (ownedState(p) !== undefined) relayoutResizedObjects(p);
      // Re-read once every image has settled; the pass checks that itself.
      // The faces are checked first, as rescan() does.
      else if (awaitingImages.has(p)) {
        reconcileFonts();
        reread([p]);
      }
      // Released, or taken over by another controller.
      else syncImageWatch(p);
    };
    p.addEventListener("load", onImage, true);
    p.addEventListener("error", onImage, true);
    imageWatches.set(p, () => {
      p.removeEventListener("load", onImage, true);
      p.removeEventListener("error", onImage, true);
    });
  };

  const attachObservers = (): void => {
    // Viewport tracking is independent of resize observation: the initial
    // flush seeds nearViewport itself, but only for what is on screen THEN —
    // every paragraph below the fold still parks, on any page. So both
    // viewport observers must run even with observeResize: false, or those
    // parked corrections would never fire at all.
    for (const p of paragraphs) {
      if (ownedState(p) !== undefined) drain.observe(p);
      syncImageWatch(p);
    }
    if (options.observeResize !== false) {
      floats.attachObserver();
      observer = createWidthObserver(drain.onWidths);
      for (const p of paragraphs) {
        const state = ownedState(p);
        if (state !== undefined) {
          observer.observe(p);
          floats.rebind(p, state);
        }
      }
    }
    document.fonts.addEventListener("loadingdone", onFontsLoaded);
    document.fonts.addEventListener("loading", onFontsLoading);
    liveControllers.add(live);
  };

  /**
   * Read `targets` and enhance whatever of them can be: the whole adoption
   * sequence, shared by the first pass and by every later `rescan()`.
   */
  function adopt(targets: readonly HTMLElement[]): void {
    const restoreScanStyles = suppressAutosizingForScan(targets);
    let scannable: HTMLElement[];
    const scanBatch = beginScanBatch(targets.length);
    try {
      scannable = targets.filter((p) => scanParagraph(p, scanBatch));
    } finally {
      // Ends here, not at controller teardown: the batch's conclusions about
      // author CSS are only sound while no page script has run.
      endScanBatch(scanBatch);
      restoreScanStyles();
    }
    // Drained, so a later pass reports only what it declined itself.
    for (const { p, reason } of pendingSkips.splice(0)) emitSkip(p, reason);
    commit(scannable);
    // Probes cover every paragraph this controller holds, not just the ones this
    // pass read: a rescan of ONE paragraph must not discard the faces the others
    // are still waiting to converge on, or a webfont landing afterwards would
    // leave them on their fallback line breaks forever. Collected after the
    // commit, which is where each state's scan becomes reachable.
    fontProbes = collectFontProbes(
      paragraphs.flatMap((p) => ownedState(p)?.scan ?? []),
      hyphenate !== undefined,
    );
  }

  /** Point every observer at this paragraph as it now stands, or stop
   * observing it if this controller no longer manages it. */
  function resyncObservation(p: HTMLElement): void {
    const state = ownedState(p);
    floats.rebind(p, state);
    if (state === undefined) {
      observer?.unobserve(p);
      drain.unobserve(p);
    } else {
      observer?.observe(p);
      drain.observe(p);
    }
    syncImageWatch(p);
  }

  function suspendWidthObservation(p: HTMLElement): void {
    observer?.suspend(p);
  }

  function reprobeFontBaselines(): void {
    reprobeBaselines(fontProbes);
  }

  let ready: Promise<void>;
  try {
    // The initial enhancement commits SYNCHRONOUSLY inside this justify()
    // call, whatever the font situation: canvas measures the fonts that are
    // RENDERING right now, so while webfonts are still loading the reader
    // gets the FALLBACK rendering fully justified — every visible state is
    // a justified one. Run from a render-blocking script, this puts
    // justified text in the first frame the page ever paints. When the real
    // faces settle, onFontsLoaded's probe guard re-measures only if their
    // metrics actually differ, and that convergence rides the same repaint
    // as the font swap. (Awaiting document.fonts.ready instead would forfeit
    // all of this — it can only resolve after the layout work that triggers
    // font loads, i.e. after the browser has painted native text. And
    // document.fonts.check() is no arbiter either: WebKit answers true for
    // a still-loading face whenever the font string carries an available
    // fallback family. Probe advances are the only ground truth used here.)
    adopt(paragraphs);
    reprobeFontBaselines();
    attachObservers();
    // `ready` keeps its contract — it resolves only once the needed faces
    // settled (loaded or failed) and the layout converged on them. The
    // load() calls also TRIGGER fetches for gated faces nothing has
    // rendered yet, and cover engines that never fire loadingdone for
    // CSS-initiated loads (WebKit). A face that fails to load settles
    // too: probes then match the fallback the commit measured, no work.
    if (fontProbes.length === 0) {
      fontsConverged = true;
      ready = Promise.resolve();
    } else {
      ready = Promise.all(
        fontProbes.map((f) => document.fonts.load(f.font, f.sample + f.kernSample).catch(() => {})),
      ).then(() => {
        fontsConverged = true;
        if (!ctx.destroyed) onFontsLoaded();
      });
    }
  } catch (error) {
    // Unexpected controller-level failures surface through `ready`,
    // never as a synchronous justify() throw.
    ready = Promise.reject(error instanceof Error ? error : new Error(describeError(error)));
  }
  // Fire-and-forget callers must not trigger unhandled-rejection noise;
  // callers who await `ready` still observe failures.
  ready.catch(() => {});

  return {
    ready,
    paragraphs,
    get managed() {
      return paragraphs.filter((p) => {
        const state = ownedState(p);
        if (state === undefined) return false;
        // Our record says enhanced but the DOM disagrees: something outside
        // restored this paragraph, so the enhancement is no longer live. A
        // native one-line paragraph legitimately has no attribute.
        return !state.enhanced || p.hasAttribute("data-justif");
      });
    },
    refresh() {
      floats.refreshNativeIntrusions();
      remeasureAll(true);
    },
    rescan(targets) {
      if (ctx.destroyed) return [];
      const candidates =
        targets === undefined
          ? paragraphs
          : [...targets].filter(
              (el): el is HTMLElement => el instanceof HTMLElement && owned.has(el),
            );
      // Whose answer could actually change. A paragraph this controller has
      // released — unjustify(), a teardown from outside — is neither managed nor
      // declined, and stays released: that was a decision, not a state.
      const considered = candidates.filter(
        (p) => ownedState(p) !== undefined || bailed.has(p),
      );
      // Before the re-read, so that a paragraph it re-enhances is measured
      // with caches that describe the faces rendering now.
      reconcileFonts();
      return reread(considered);
    },
    applyLayoutOptions(config) {
      if (ctx.destroyed) return;
      // Only the layout subset is taken: a caller handing over a whole option
      // object must not replace the breaker penalties or callbacks this
      // controller was constructed with.
      const given: LayoutOptions = config ?? {};
      const layout: LayoutOptions = {};
      for (const key of LAYOUT_OPTION_KEYS) {
        if (given[key] !== undefined) Object.assign(layout, { [key]: given[key] });
      }
      const resolved = resolveOptions({ ...fixedOptions, ...layout });
      // Keep the memoized hyphenator: re-resolving wraps the same function in
      // a fresh, empty cache, which would re-split every word in the document.
      resolved.buildOpts.hyphenate = hyphenate;
      ctx.layout = layoutSettingsOf(resolved);
      // Float geometry on record stands: it is the author's CSS that sizes a
      // float, never these options, and re-reading it natively would restore
      // every float paragraph first (a fresh clone, a lost selection) for an
      // answer that cannot have changed. refresh() is the path that re-reads.
      // Unless the faces have changed under the layout since it was last
      // measured, in which case this is a font change as well.
      if (!reconcileFonts()) remeasureAll(true, "unchanged");
    },
    destroy() {
      ctx.destroyed = true;
      // Destroyed before the faces settled: the module-level measure
      // caches hold fallback-font metrics that nothing would ever
      // invalidate now (spec keys carry no font-load state, and this
      // controller's listeners die here) — a later justify() over the
      // same specs would silently reuse them against the loaded face.
      // Sacrifice the caches instead; live controllers merely re-measure
      // on their next layout.
      if (!fontsConverged) clearFontCaches();
      drain.reset();
      leaveClipboardCleanup?.();
      document.fonts.removeEventListener("loadingdone", onFontsLoaded);
      document.fonts.removeEventListener("loading", onFontsLoading);
      liveControllers.delete(live);
      drain.disconnect();
      observer?.disconnect();
      observer = null;
      floats.disconnect();
      for (const stop of imageWatches.values()) stop();
      imageWatches.clear();
      for (const p of paragraphs) {
        if (ownedState(p) !== undefined) restoreParagraph(p);
      }
      for (const release of releaseSelectionWatches) release();
    },
  };
}

/** Restore paragraphs enhanced by any controller to their original DOM. */
export function unjustify(targets: Element | Iterable<Element>): void {
  for (const el of targets instanceof Element ? [targets] : targets) {
    if (el instanceof HTMLElement) restoreParagraph(el);
  }
}
