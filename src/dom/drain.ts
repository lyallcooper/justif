/**
 * The resize drain: what is queued for a later frame, which paragraphs sit
 * near the viewport, and the frame-budgeted slices that work through both.
 *
 * Resize re-layouts run in slices, paragraphs in (or near) the viewport
 * first: a live width drag on a document with very many paragraphs keeps
 * frames short and updates the text the user is looking at immediately, while
 * below-the-fold paragraphs settle over the following frames. Ordering comes
 * from a passive IntersectionObserver (geometry reads at drain time would
 * force a layout), and the measured wrap-guarantee corrections are deferred
 * to their own trailing slices — every patched line carries a provisional
 * safety pad, so nothing can re-wrap while its correction is queued, and
 * during a continuous drag superseded corrections are simply dropped.
 */

import type { CorrectionPass, PatchEntry } from "./correction-pass.js";
import type { FloatTracking } from "./floats.js";
import type { ParaState } from "./paragraph-state.js";
import type { PatchPass } from "./patch.js";
import { contentWidthOf } from "./read.js";
import type { PendingParagraph } from "./write.js";

/**
 * The drain's shared mutable state: what is queued for a later frame, and
 * what the viewport observers currently report as near.
 *
 * One per controller, shared by every pass that touches it: the patch
 * pipeline queues a correction, the correction pass parks one, and the
 * scheduler below works through them all, without any of the three having to
 * call another to do it.
 */
export interface DrainQueues {
  /** Paragraphs whose measure has moved, with the width to re-break to. */
  readonly pendingWidths: Map<HTMLElement, number>;
  /** Paragraphs whose float geometry has changed under them. */
  readonly pendingFloatRelayout: Set<HTMLElement>;
  /** Patched paragraphs awaiting the measured wrap-guarantee correction. */
  readonly pendingCorrections: Map<HTMLElement, PendingParagraph>;
  /** Corrections that could not be measured because the paragraph's content
   * was layout-skipped (`content-visibility: auto` off-screen), or because an
   * image was still sizing one of its objects; retried when the paragraph
   * approaches the viewport, and when the image settles. */
  readonly hiddenCorrections: Map<HTMLElement, PendingParagraph>;
  /**
   * Paragraphs at or near the viewport, tracked passively. Drives drain
   * ordering, the measure-vs-park split in the correction pass, and the first
   * promotion stage for parked corrections: a paragraph entering the 50%
   * margin gets its parked correction measured (for plain content this lands
   * flush before the user sees it; content-visibility-skipped content
   * measures zero and re-parks — the reveal observer is the guaranteed second
   * stage, so no retry loop is possible).
   */
  readonly nearViewport: Set<Element>;
  /** Forget every queued width and correction for `p`. */
  drop(p: HTMLElement): void;
}

export function createDrainQueues(): DrainQueues {
  const pendingWidths = new Map<HTMLElement, number>();
  const pendingFloatRelayout = new Set<HTMLElement>();
  const pendingCorrections = new Map<HTMLElement, PendingParagraph>();
  const hiddenCorrections = new Map<HTMLElement, PendingParagraph>();
  const nearViewport = new Set<Element>();
  return {
    pendingWidths,
    pendingFloatRelayout,
    pendingCorrections,
    hiddenCorrections,
    nearViewport,
    drop(p) {
      pendingWidths.delete(p);
      pendingFloatRelayout.delete(p);
      pendingCorrections.delete(p);
      hiddenCorrections.delete(p);
    },
  };
}

/**
 * What the drain needs from the controller that owns the paragraphs. Named
 * rather than captured: this is the whole coupling between the two.
 */
export interface DrainHost {
  /** True once the controller has been torn down; every slice checks it,
   * because a user callback may destroy mid-drain. */
  readonly destroyed: boolean;
  /** Every paragraph this controller holds, in document order. */
  readonly paragraphs: readonly HTMLElement[];
  /** What this scheduler works through. */
  readonly queues: DrainQueues;
  ownedState(p: HTMLElement): ParaState | undefined;
  /** Tell user code a paragraph's rendering changed. */
  emitRelayout(p: HTMLElement): void;
  /** Stop width observation of `p` for the rest of this frame, because it is
   * about to be re-broken inside the observer's own delivery. */
  suspendWidthObservation(p: HTMLElement): void;
  /** Re-measure every paragraph if the content's faces no longer measure what
   * they did; true if it did. */
  reconcileFonts(): boolean;
  /** Re-break and re-write one paragraph, never throwing. */
  readonly patch: Pick<PatchPass, "safePatch">;
  /** Measure and apply the wrap-guarantee corrections for a batch. A
   * paragraph the flush re-breaks or gives back is added to `relayouts` when
   * one is passed, for the caller to announce, and announced by the flush
   * itself otherwise. */
  readonly corrections: Pick<CorrectionPass, "flushPatches">;
  /** Take the live inline size of `p`'s leading element float, if it has
   * one, into its model. */
  readonly floats: Pick<FloatTracking, "refreshFloatInlineSize">;
}

/** What keeps a paragraph in view: the window, or a scrolling element. */
type Scroller = Element | Window;

/** A paragraph held in place across one slice, by scrolling `scroller`
 * back by however far the slice moved it from `offset`. */
interface ScrollAnchor {
  scroller: Scroller;
  anchor: HTMLElement;
  /** The anchor's top, measured from the scroller's top edge. */
  offset: number;
}

/** The parent in the flat tree: a slotted element lays out in its slot, and a
 * shadow root's children in its host. */
function layoutParent(el: Element): Element | null {
  return (
    el.assignedSlot ??
    el.parentElement ??
    ((el.parentNode as ShadowRoot | null)?.host as Element | undefined) ??
    null
  );
}

/**
 * The scroller whose offset decides where `el` sits on screen: its nearest
 * ancestor that is a user-scrollable box with content overflowing it, else
 * the window. Null when no scroll can hold it in place: it sits in a
 * fixed-position box, or in a clipped (`overflow: hidden`) one that already
 * overflows.
 *
 * A scrollable box that does not overflow is passed over: its height follows
 * its content (the usual `overflow-x: auto` wrapper, whose block axis then
 * computes to `auto` as well), so a change inside it moves everything after
 * it in the scroller further out, which is the one to compensate.
 *
 * `memo` caches the answer per ancestor for one slice, so sibling paragraphs
 * walk their shared chain once.
 */
function scrollerOf(el: Element, memo: Map<Element, Scroller | null>): Scroller | null {
  const doc = el.ownerDocument;
  const walked: Element[] = [];
  let result: Scroller | null = window;
  for (let node = layoutParent(el); node !== null; node = layoutParent(node)) {
    const known = memo.get(node);
    if (known !== undefined) {
      result = known;
      break;
    }
    walked.push(node);
    if (node === doc.documentElement) break;
    const style = getComputedStyle(node);
    // The body's overflow belongs to the viewport unless the root claims
    // its own, in which case the body is an ordinary box.
    const propagated =
      node === doc.body && getComputedStyle(doc.documentElement).overflowY === "visible";
    if (!propagated && node.scrollHeight > node.clientHeight) {
      const overflow = style.overflowY;
      if (overflow === "auto" || overflow === "scroll" || overflow === "overlay") {
        result = node;
        break;
      }
      if (overflow === "hidden" || overflow === "clip") {
        result = null;
        break;
      }
    }
    if (style.position === "fixed") {
      result = null;
      break;
    }
  }
  for (const node of walked) memo.set(node, result);
  return result;
}

/** Viewport y of the scroller's top edge (its padding box for an element). */
function scrollerTop(scroller: Scroller): number {
  return "nodeType" in scroller ? scroller.getBoundingClientRect().top + scroller.clientTop : 0;
}

/** The band of viewport y the reader can see through `scroller`. */
function visibleBand(scroller: Scroller): { top: number; bottom: number } {
  if (!("nodeType" in scroller)) return { top: 0, bottom: window.innerHeight };
  const top = scrollerTop(scroller);
  return {
    top: Math.max(top, 0),
    bottom: Math.min(top + scroller.clientHeight, window.innerHeight),
  };
}

export type Drain = ReturnType<typeof createDrain>;

/** Bind the drain to one controller. */
export function createDrain(host: DrainHost) {
  const { queues } = host;
  const {
    hiddenCorrections,
    nearViewport,
    pendingCorrections,
    pendingFloatRelayout,
    pendingWidths,
  } = queues;

  let pendingOrder: HTMLElement[] = [];
  let pendingCursor = 0;
  let sliceQueued = false;
  const SLICE_BUDGET_MS = 10;
  /** Corrections measured per trailing slice; bounds the geometry reads
   * (the dominant cost per slice — WebKit pays ~0.1ms per rect call). */
  const CORRECTION_CHUNK = 100;

  /** False until IntersectionObserver has supplied the passive viewport state. */
  let viewObserverReady = false;

  /** Synchronous fallback for the observer's initial asynchronous report. */
  const seedNearViewport = (batch: readonly { p: HTMLElement }[]): void => {
    const root = document.documentElement;
    const width = root.clientWidth || window.innerWidth;
    const height = root.clientHeight || window.innerHeight;
    // One margin for all four sides, deliberately: the observer resolves a
    // percentage against the matching axis (top and bottom against the
    // root's HEIGHT), so on a landscape viewport this seed calls "near" a
    // band the observer would not. That bias is the right one for a
    // fallback — measuring a paragraph the observer would skip costs one
    // correction pass, while skipping one it would measure leaves that
    // paragraph on its provisional pad until the first report lands. Do not
    // "fix" this to match the observer without that trade in mind.
    const margin = width / 2;
    for (const { p } of batch) {
      const r = p.getBoundingClientRect();
      if (
        r.bottom >= -margin &&
        r.top <= height + margin &&
        r.right >= -margin &&
        r.left <= width + margin
      ) {
        nearViewport.add(p);
      } else nearViewport.delete(p);
    }
  };

  const viewObserver =
    typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver(
          (entries) => {
            viewObserverReady = true;
            let promoted = false;
            for (const e of entries) {
              if (e.isIntersecting) {
                nearViewport.add(e.target);
                if (promoteParked(e.target as HTMLElement)) promoted = true;
              } else {
                nearViewport.delete(e.target);
                // Removed-from-DOM paragraphs would otherwise pin their
                // detached segment DOM in the queues until destroy(), and a
                // queued re-layout would re-break one that is off the page.
                if (!e.target.isConnected) queues.drop(e.target as HTMLElement);
              }
            }
            if (promoted) scheduleSlice();
          },
          { rootMargin: "50%" },
        );
  /**
   * Reveal trigger for parked corrections, margin 0: content-visibility
   * guarantees that content intersecting the actual viewport is rendered,
   * so a correction measured from this callback cannot see zero rects
   * again (a wider margin could fire while the paragraph is still
   * layout-skipped, parking its correction with no transition to retry).
   */
  const revealObserver =
    typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver((entries) => {
          let revealed = false;
          for (const e of entries) {
            if (e.isIntersecting && promoteParked(e.target as HTMLElement)) revealed = true;
          }
          if (revealed) scheduleSlice();
        });

  /**
   * Move a parked correction back into the measurable queue — unless the
   * paragraph is no longer this controller's live enhancement (restored by
   * unjustify, taken over, destroyed), in which case the stale entry is
   * dropped so its detached nodes are released instead of re-measured as
   * zeros on every viewport transition.
   */
  const promoteParked = (el: HTMLElement): boolean => {
    const parked = hiddenCorrections.get(el);
    if (parked === undefined) return false;
    hiddenCorrections.delete(el);
    const s = host.ownedState(el);
    if (s === undefined || !s.enhanced) return false;
    pendingCorrections.set(el, parked);
    return true;
  };

  const scheduleSlice = (): void => {
    if (sliceQueued) return;
    sliceQueued = true;
    requestAnimationFrame(drainPending);
  };

  const visibleFirst = (els: HTMLElement[]): HTMLElement[] => {
    if (els.length > 1) {
      // Visible before off-screen, float paragraphs before the rest: while
      // a float paragraph waits for its patch, the engine renders its stale
      // segments thrown below the float — the worst-degraded pending state,
      // so it gets the first slice's budget. Stable sort: document order
      // survives within each rank.
      const rank = (p: HTMLElement): number =>
        (viewObserver !== null && !nearViewport.has(p) ? 2 : 0) +
        ((host.ownedState(p)?.scan.floatIntrusion ?? null) !== null ? 0 : 1);
      els.sort((a, b) => rank(a) - rank(b));
    }
    return els;
  };

  /** Re-order the drain queue around a newly queued paragraph and run it.
   * Entries already dealt with delete their own queue slots, so replaying the
   * order from the start costs a skipped lookup each and nothing more. */
  const restartPendingOrder = (): void => {
    pendingOrder = visibleFirst([...new Set([...pendingWidths.keys(), ...pendingFloatRelayout])]);
    pendingCursor = 0;
    scheduleSlice();
  };

  const drainPending = (): void => {
    sliceQueued = false;
    if (host.destroyed) {
      reset();
      return;
    }
    // A pass re-breaks from the measurements on record, never re-measuring,
    // and those describe the letterforms as they were when last measured.
    // What a font string draws can change with no font event at all (an
    // engine switching the system fallback for a script, a face edited in
    // place), so the first slice of each pass checks the font probes, once
    // for the whole pass. On a change every paragraph is re-measured and
    // re-broken at the width it has now, and a queued width that matches it
    // is then skipped below as already done.
    if (pendingCursor === 0 && pendingOrder.length > 0 && host.reconcileFonts()) {
      if (host.destroyed) return;
    }
    const start = performance.now();
    // Scroll anchoring: off-screen patches land frames after the visible
    // ones (viewport-first slicing) and change paragraph heights ABOVE the
    // viewport, which would shift the text the user is looking at moments
    // after each width change. Native scroll anchoring can't help — the
    // anchor's contents get replaced — but the <p> elements themselves
    // persist. The anchor must be a paragraph whose TOP is inside the
    // viewport: anchoring a paragraph that straddles the viewport's top
    // edge holds its (invisible) top while its own re-break shifts
    // everything below it — the text visibly bounced by the straddler's
    // height delta on every step. Correction-only slices write no heights
    // and skip the geometry reads entirely.
    //
    // "Viewport" is the paragraph's own scroller: the window, or the
    // overflowing pane it sits in (an app shell's article column). Each
    // scroller holding a near-viewport paragraph gets its own anchor and is
    // compensated by what moved inside it, so a pane is held steady and the
    // window is never moved by a shift that happened inside a pane.
    const anchors: ScrollAnchor[] = [];
    if (pendingCursor < pendingOrder.length) {
      const byScroller = new Map<
        Scroller,
        {
          top: number;
          bottom: number;
          anchor?: HTMLElement;
          above?: HTMLElement;
          below?: HTMLElement;
        }
      >();
      const memo = new Map<Element, Scroller | null>();
      for (const p of host.paragraphs) {
        if (!nearViewport.has(p)) continue;
        const scroller = scrollerOf(p, memo);
        if (scroller === null) continue;
        let entry = byScroller.get(scroller);
        if (entry === undefined) {
          entry = visibleBand(scroller);
          byScroller.set(scroller, entry);
        }
        if (entry.anchor !== undefined) continue;
        const top = p.getBoundingClientRect().top;
        if (top >= entry.top && top < entry.bottom) {
          entry.anchor = p;
          continue;
        }
        // Fallbacks when no top is inside the band (a single tall
        // paragraph fills it): prefer the paragraph NEAREST above (the
        // last one seen), so patches between it and the band are still
        // compensated; the first below-band paragraph is the final resort.
        if (top < entry.top) entry.above = p;
        else entry.below ??= p;
      }
      for (const [scroller, entry] of byScroller) {
        const anchor = entry.anchor ?? entry.above ?? entry.below;
        if (anchor === undefined) continue;
        anchors.push({
          scroller,
          anchor,
          offset: anchor.getBoundingClientRect().top - scrollerTop(scroller),
        });
      }
    }
    let wrote = false;
    const hasFloat = (el: HTMLElement): boolean =>
      (host.ownedState(el)?.scan.floatIntrusion ?? null) !== null;
    /** Float paragraphs re-broken in this slice. Their corrections are
     * flushed below, in the same slice, and that flush can re-break one
     * again, so each is announced once, after it. */
    const announceAfterFlush = new Set<HTMLElement>();
    while (pendingCursor < pendingOrder.length) {
      if (wrote && performance.now() - start > SLICE_BUDGET_MS) break;
      const el = pendingOrder[pendingCursor++]!;
      const width = pendingWidths.get(el);
      const floatRelayout = pendingFloatRelayout.delete(el);
      // Reachable: the observer callback deletes entries superseded by a
      // revert to the current width while the stale order still lists them.
      if (width === undefined && !floatRelayout) continue;
      if (width !== undefined) pendingWidths.delete(el);
      const state = host.ownedState(el);
      if (state === undefined) continue;
      if (width !== undefined) {
        if (Math.abs(width - state.width) < 0.05 && !floatRelayout) continue;
        state.width = width;
        // A float sized against the paragraph has already taken its new size,
        // and one whose box does not change (a fixed width with percentage
        // margins) gets no resize notification of its own to say so. Read it
        // now, or this re-break sets its lines beside the previous width's
        // float and the post-patch verification has to re-break it again.
        host.floats.refreshFloatInlineSize(el);
      }
      if (floatRelayout) state.lastPatch = "";
      const outcome = host.patch.safePatch(el);
      if (outcome.changed) {
        if (outcome.pending !== null) pendingCorrections.set(el, outcome.pending);
        wrote = true;
        if (outcome.pending !== null && hasFloat(el)) {
          announceAfterFlush.add(el);
          continue;
        }
        host.emitRelayout(el);
        // onRelayout may call destroy(); stop before touching anything else.
        if (host.destroyed) return;
      }
    }
    if (wrote) {
      // Every delta is read before anything scrolls. Each is measured from
      // its own scroller's edge, so scrolling the window does not change a
      // pane's, but reads and scroll writes are still kept from interleaving.
      const deltas = anchors.map(
        ({ scroller, anchor, offset }) =>
          anchor.getBoundingClientRect().top - scrollerTop(scroller) - offset,
      );
      anchors.forEach(({ scroller }, i) => {
        if (Math.abs(deltas[i]!) > 0.5) scroller.scrollBy(0, deltas[i]!);
      });
    }
    // Float paragraphs cannot wait for the deferred correction slices: a
    // beside-float line still wearing its provisional wrap-safety pad can
    // momentarily fail the engine's fit test and drop below the float — a
    // one-frame hole beside the ornament on every resize step. Flush their
    // corrections in this same rendering update (they are few — typically
    // one per article — so the extra forced layout stays bounded); everything
    // else keeps the batched read slices.
    if (wrote) {
      const floats = [...pendingCorrections.keys()].filter(hasFloat);
      const reannounced = new Set<HTMLElement>();
      if (floats.length > 0) {
        const batch: PatchEntry[] = floats.map((el) => {
          const pending = pendingCorrections.get(el)!;
          pendingCorrections.delete(el);
          return { p: el, pending };
        });
        host.corrections.flushPatches(batch, reannounced);
        if (host.destroyed) return;
      }
      for (const el of new Set([...announceAfterFlush, ...reannounced])) {
        // Given back to the engine during the flush by the float check, which
        // announces that itself.
        if (!reannounced.has(el) && host.ownedState(el)?.enhanced !== true) continue;
        host.emitRelayout(el);
        if (host.destroyed) return;
      }
    }
    if (pendingCursor < pendingOrder.length) {
      scheduleSlice();
      return;
    }
    // All patches written: measure corrections in bounded chunks, visible
    // paragraphs first, one forced layout per slice.
    if (!wrote && pendingCorrections.size > 0) {
      const els = visibleFirst([...pendingCorrections.keys()]);
      const batch: PatchEntry[] = [];
      for (const el of els.slice(0, CORRECTION_CHUNK)) {
        batch.push({ p: el, pending: pendingCorrections.get(el)! });
        pendingCorrections.delete(el);
      }
      host.corrections.flushPatches(batch);
    }
    if (pendingCorrections.size > 0 || pendingWidths.size > 0 || pendingFloatRelayout.size > 0) {
      scheduleSlice();
    }
  };

  /**
   * The width-observer delivery: queue what actually changed, then run the
   * first slice inline.
   */
  const onWidths = (widths: ReadonlyMap<Element, number>): void => {
    for (const [el, observed] of widths) {
      const state = host.ownedState(el as HTMLElement);
      // Most notifications here are a paragraph's own height moving under
      // a re-break, with its inline size untouched. The observed size
      // settles those without a layout read — it cannot be compared with
      // `state.width` (that is client-rect geometry, and an ancestor
      // transform scales one and not the other) but it is exact against
      // ITSELF from tick to tick.
      if (state === undefined || state.observedInline === observed) continue;
      state.observedInline = observed;
      // A real inline-size change: re-read it in the coordinate space the
      // scans and the correction pass both use.
      const width = contentWidthOf(el as HTMLElement);
      if (typeof width === "string") continue;
      if (Math.abs(width - state.width) < 0.05) {
        // Reverted to the current width: drop any queued intermediate
        // width, or a stale patch would land after the resize settled.
        pendingWidths.delete(el as HTMLElement);
        continue;
      }
      pendingWidths.set(el as HTMLElement, width);
      // About to be re-broken inside this same delivery — keep its own
      // height change out of the observer loop (see createWidthObserver).
      host.suspendWidthObservation(el as HTMLElement);
    }
    // Delivered inside the ResizeObserver callback — after layout,
    // before paint — so the first slice patched here replaces the
    // engine's reflow of stale segments in the SAME rendering update:
    // the invalid intermediate (a float paragraph's prose pushed below
    // its drop cap) never paints. Order the queue (no reads —
    // visibility is tracked passively) and run the first slice now —
    // unless a slice is already queued for this frame chain, which
    // would double the drain (and its forced layout) in one frame.
    if (pendingWidths.size > 0) {
      for (const p of pendingFloatRelayout) host.suspendWidthObservation(p);
      pendingOrder = visibleFirst([...new Set([...pendingWidths.keys(), ...pendingFloatRelayout])]);
      pendingCursor = 0;
      if (!sliceQueued) drainPending();
    }
  };

  /** Drop everything queued. For teardown, and for a slice that finds the
   * controller already destroyed under it. */
  const reset = (): void => {
    pendingWidths.clear();
    pendingFloatRelayout.clear();
    pendingCorrections.clear();
    hiddenCorrections.clear();
    pendingOrder = [];
  };

  return {
    /** False when the environment has no IntersectionObserver, in which case
     * nothing is ever parked and every paragraph is corrected in full. */
    tracksViewport: viewObserver !== null,
    /** False until the observers have supplied the passive viewport state. */
    viewportReady: () => viewObserverReady,
    seedNearViewport,
    restartPendingOrder,
    onWidths,
    /** Measure `p`'s parked correction in the next slice, if it has one. */
    promote: (p: HTMLElement): void => {
      if (promoteParked(p)) scheduleSlice();
    },
    /** Track `p`'s viewport proximity. Both observers, always together: the
     * 50% one drives drain ordering and the first promotion stage, the
     * margin-0 one is the guaranteed reveal for parked corrections. */
    observe: (p: HTMLElement): void => {
      viewObserver?.observe(p);
      revealObserver?.observe(p);
    },
    unobserve: (p: HTMLElement): void => {
      viewObserver?.unobserve(p);
      revealObserver?.unobserve(p);
    },
    disconnect: (): void => {
      viewObserver?.disconnect();
      revealObserver?.disconnect();
    },
    reset,
  };
}
