/**
 * Re-reading a paragraph's author styling, and re-deciding what to do about it.
 *
 * An enhancement is built from what the author's CSS said at the moment it was
 * read. That answer can go stale — a class swap, a theme toggle, a media query
 * — and the paragraph then has to be restored, read again, and re-enhanced (or
 * declined) from scratch.
 *
 * The hard part is reading honestly. Justif's own inline declarations mask
 * several of the properties the scan depends on, and an inline declaration
 * outranks the author's stylesheet, so on those paragraphs the author's
 * current value is invisible until the mask is lifted. Worse, the drop-in
 * transitions those very properties, and a discretely-interpolated property
 * computes as its OLD value for as long as its transition runs — so a lift and
 * a read inside one frame reads back exactly what was just replaced. Every
 * read here is therefore fenced: transitions off, mask lifted, read, mask
 * back, transitions on.
 *
 * What survives a re-read is deliberately narrow: the paragraph's identity and
 * the author's own style attribute. Everything else is rebuilt, because the
 * whole point is that the previous answer is no longer trusted.
 */

import type { DrainQueues } from "./drain.js";
import {
  NO_TRANSITION_CLASS,
  type ParaState,
  releaseAuthorStyle,
  restoreManagedOutput,
  restoreStyleAttribute,
  states,
} from "./paragraph-state.js";
import {
  holdsSizingImage,
  paragraphStyleKey,
  type ParagraphScan,
  refreshAtomicWidths,
} from "./read.js";
import { disableTextAutosizing, TEXT_AUTOSIZING_DECLARATIONS } from "./write.js";

/**
 * The paragraph's styling as it computes right now.
 *
 * (One asymmetry worth knowing, on engines that autosize text: the scan reads
 * with autosizing suppressed and an enhanced paragraph keeps that suppression,
 * but a managed NATIVE one does not, so its `font-size` can read back
 * differently there. The cost is a redundant rescan, not a wrong one.)
 */
export function styleKeyNow(p: HTMLElement): string {
  const style = getComputedStyle(p);
  return `${paragraphStyleKey(style)} ${style.textIndent}`;
}

/**
 * Turn CSS transitions off on `targets` for the duration of a re-read, and
 * return the undo. Not an optimization — the re-read is wrong without it.
 *
 * An author `transition` can cover the very properties the scan reads (`all`
 * reaches `text-indent`, and `allow-discrete` extends it to `hyphens`), and a
 * transitioning property computes as its old value, or one partway to the new,
 * while it runs. So every style justif changes and then reads back inside one
 * frame — the lift below, and the declarations `unmaskAuthorStyle` takes off
 * before the fresh scan — reads back as the value it just replaced. Measured:
 * the scan saw `hyphens: manual`, the declaration it had removed a moment
 * earlier, and re-enhanced the paragraph as though the author had asked for it.
 *
 * It also means a re-read raises no transitions of its own, so neither the
 * page's transition listeners nor the drop-in's watcher hear anything of it.
 */
export function suppressTransitions(targets: readonly HTMLElement[]): () => void {
  // A class, selecting a rule in justif's own stylesheet — NOT an inline
  // declaration. The style attribute is the author's, saved and restored on
  // their behalf, and anything justif leaves in it while a re-read is under way
  // is liable to be captured as theirs.
  // Which of them had no class attribute at all: adding the class creates one,
  // and only those get it removed again. An author's own `class=""` stays.
  const unclassed = new Set(targets.filter((p) => !p.hasAttribute("class")));
  for (const p of targets) p.classList.add(NO_TRANSITION_CLASS);
  return () => {
    for (const p of targets) {
      p.classList.remove(NO_TRANSITION_CLASS);
      // An empty class attribute is not what the author wrote either.
      if (unclassed.has(p) && p.classList.length === 0 && p.getAttribute("class") === "") {
        p.removeAttribute("class");
      }
    }
  };
}

/**
 * Temporarily suppress text autosizing on every source run before the scan,
 * returning the undo. WebKit exposes an already-active autosizing multiplier
 * through computed font sizes; applying the permanent opt-out only when output
 * was written would therefore measure boosted text and render it unboosted. Do
 * all writes up front so the first computed-style read pays one batched style
 * recalculation, then restore every style attribute before measurement or user
 * code can observe the temporary declarations.
 *
 * Descendants are written too, not just the paragraph: `text-size-adjust`
 * inherits, but a descendant's own declaration (an author rule on `em`, say)
 * outranks an inherited value, and the scan reads every run's computed size.
 *
 * The undo puts the author's two declarations back through the CSSOM first and
 * only then the attribute's original text (`restoreStyleAttribute`): under a
 * Content-Security-Policy that forbids inline styles, a restored attribute
 * would not apply, and the opt-out would stay on every scanned element.
 */
export function suppressAutosizingForScan(paragraphs: readonly HTMLElement[]): () => void {
  const saved: Array<{
    el: HTMLElement;
    style: string | null;
    /** The element's own inline values for each autosizing declaration, read
     * before either is written: the two are one property where both parse. */
    author: ReadonlyArray<readonly [value: string, priority: string]> | null;
  }> = [];
  const seen = new WeakSet<HTMLElement>();
  const disable = (el: HTMLElement): void => {
    if (seen.has(el)) return;
    seen.add(el);
    const style = el.getAttribute("style");
    saved.push({
      el,
      style,
      // No attribute, no inline declarations to put back.
      author:
        style === null
          ? null
          : TEXT_AUTOSIZING_DECLARATIONS.map(([property]) => [
              el.style.getPropertyValue(property),
              el.style.getPropertyPriority(property),
            ]),
    });
    disableTextAutosizing(el);
  };
  for (const p of paragraphs) {
    // Held by a controller already, so the scan will not read it.
    if (states.has(p)) continue;
    disable(p);
    for (const el of p.querySelectorAll("*")) {
      if (el instanceof HTMLElement) disable(el);
    }
  }
  return () => {
    for (const { el, style, author } of saved) {
      // Without an attribute to go back to, removing it takes every
      // declaration with it, under any policy.
      if (author !== null) {
        for (const [index, [property]] of TEXT_AUTOSIZING_DECLARATIONS.entries()) {
          const [value, priority] = author[index]!;
          if (value === "") el.style.removeProperty(property);
          else el.style.setProperty(property, value, priority);
        }
      }
      restoreStyleAttribute(el, style);
    }
  };
}

/**
 * What this controller has decided about each paragraph, and what it needs to
 * remember to be able to decide again.
 *
 * Shared, because both directions of the lifecycle touch it: the forward pass
 * records a decision as it scans and promotes, and the re-read pass compares
 * against those records and clears them. Per controller — a destroy() plus a
 * fresh justify() deliberately gets a clean slate, so content that previously
 * caused a decline gets another chance once it is fixed.
 */
export interface AdoptionRecord {
  /** Scans taken but not yet promoted into a live state. */
  readonly scanned: Map<HTMLElement, ParagraphScan>;
  /** Paragraphs declined for good — until a re-read gives them another go. */
  readonly bailed: WeakSet<HTMLElement>;
  /**
   * The author styling behind the current decision about each paragraph — the
   * scan it kept, or the styling it declined. A re-read compares against it to
   * answer "could reading again reach a different answer?", so a declined
   * paragraph is retried exactly when its styling changes, and an enhanced one
   * is left alone until its own does.
   */
  readonly decidedStyleKey: WeakMap<HTMLElement, string>;
  /** Float decisions depend on descendant CSS, which the paragraph-only style
   * key cannot see. An explicit rescan always re-reads these targets. */
  readonly floatDecisions: WeakSet<HTMLElement>;
  /** Paragraphs declined because an atomic box held an image still sizing it
   * (`IMAGE_STILL_LOADING`). Retried by a re-read once their images settle,
   * since nothing about their styling has to change for the answer to. */
  readonly awaitingImages: WeakSet<HTMLElement>;
  /**
   * A re-read paragraph's saved style attribute, handed from the state being
   * dropped to the one about to replace it. Without it the new state would save
   * the attribute as it stands, which the CSSOM has re-serialized — and
   * `destroy()`'s byte-for-byte restoration would quietly lose whatever does not
   * survive a round trip (a fallback declaration pair, a property this engine
   * does not parse).
   *
   * Carried only while the author has not touched the attribute: once they
   * have, it is theirs as it stands, and every later release honours it.
   */
  readonly carriedStyleAttr: WeakMap<HTMLElement, string | null>;
}

export function createAdoptionRecord(): AdoptionRecord {
  return {
    scanned: new Map(),
    bailed: new WeakSet(),
    decidedStyleKey: new WeakMap(),
    floatDecisions: new WeakSet(),
    awaitingImages: new WeakSet(),
    carriedStyleAttr: new WeakMap(),
  };
}

/** What the re-read pass needs from the controller that owns the paragraphs. */
export interface RereadHost {
  /** Every decision this controller has made about each paragraph. */
  readonly record: AdoptionRecord;
  ownedState(p: HTMLElement): ParaState | undefined;
  /** Read `targets` and enhance whatever of them can be — the same adoption
   * sequence the first pass runs. */
  adopt(targets: readonly HTMLElement[]): void;
  /** Tell user code a paragraph's rendering changed. */
  emitRelayout(p: HTMLElement): void;
  /** Point every observer at this paragraph as it now stands, or stop
   * observing it if this controller no longer manages it. */
  resyncObservation(p: HTMLElement): void;
  /** Take the font-probe baselines again, against the paragraphs as rebuilt. */
  reprobeBaselines(): void;
  /** Where a dropped paragraph's queued work is forgotten. */
  readonly queues: DrainQueues;
}

export type RereadPass = ReturnType<typeof createRereadPass>;

export function createRereadPass(host: RereadHost) {
  const { record } = host;
  /**
   * The AUTHOR's key for each paragraph — what `styleKeyNow` would read if justif
   * had never touched it. Justif's own `hyphens`, one-line `text-indent`, and
   * intrinsic-size `min-width`/`contain` declarations can mask key properties.
   * An inline declaration outranks the author's stylesheet, so on those
   * paragraphs the author's current value is otherwise invisible.
   *
   * Each masked declaration is put back to what the author had there — their own
   * inline value, or nothing — rather than simply removed, since removing it
   * would let the read fall through to a rule their inline declaration had
   * overridden. Batched into write → read → write, so any number of paragraphs
   * costs two style recalculations, with no paint between them and every
   * declaration back where it was at the end.
   *
   * The lift IS a style change while it lasts, so on a page that transitions these
   * properties it produces transition events of its own. Recognizing that echo
   * belongs to whoever listens for those events — the drop-in, which knows it
   * asked for this — and not here.
   */
  const authorStyleKeys = (targets: readonly HTMLElement[]): Map<HTMLElement, string> => {
    const undo: Array<() => void> = [];
    for (const p of targets) {
      const lifting = (host.ownedState(p)?.masked ?? []).filter(
        // Not ours any more: the author (or a script, or the inspector) has
        // written this property since, so what computes IS their current value.
        (mask) => mask.inKey && p.style.getPropertyValue(mask.property) === mask.ours,
      );
      if (lifting.length === 0) continue;
      for (const { property, ours, oursPriority, author, authorPriority } of lifting) {
        if (author === "") p.style.removeProperty(property);
        else p.style.setProperty(property, author, authorPriority);
        undo.push(() => p.style.setProperty(property, ours, oursPriority));
      }
    }
    const keys = new Map(targets.map((p) => [p, styleKeyNow(p)]));
    for (const restoreMask of undo) restoreMask();
    return keys;
  };

  /**
   * The re-read itself: compare, then re-adopt whatever now reads differently.
   */
  const reread = (considered: readonly HTMLElement[]): readonly HTMLElement[] => {
    // Transitions come off only where this pass will actually write: the
    // paragraphs whose masked declarations have to be lifted for the comparison,
    // and then the ones being re-adopted. Suppressing on all of them would touch
    // the class attribute of every paragraph on the page for a check that in the
    // ordinary case changes nothing — visible to any MutationObserver the page
    // has of its own.
    const lifted = considered.filter((p) =>
      (host.ownedState(p)?.masked ?? []).some((mask) => mask.inKey),
    );
    const restoreLifted = suppressTransitions(lifted);
    let current: Map<HTMLElement, string>;
    try {
      current = authorStyleKeys(considered);
    } finally {
      restoreLifted();
    }
    // Descendant CSS is absent from the paragraph key. A live object whose
    // advance moved is enough evidence to do the destructive full reread;
    // unchanged object paragraphs retain their DOM and any selection in it.
    const atomicChanged = new Set(
      considered.filter((p) => {
        const state = host.ownedState(p);
        return state !== undefined && refreshAtomicWidths(state.scan);
      }),
    );
    const stale = considered.filter(
      (p) =>
        record.floatDecisions.has(p) ||
        atomicChanged.has(p) ||
        (record.awaitingImages.has(p) && !holdsSizingImage(p)) ||
        record.decidedStyleKey.get(p) !== current.get(p),
    );
    if (stale.length === 0) return [];
    const restoreStale = suppressTransitions(stale);
    try {
      return readapt(stale);
    } finally {
      restoreStale();
    }
  };

  /** Restore `stale` to author styling, read it again, and enhance what can be. */
  const readapt = (stale: readonly HTMLElement[]): readonly HTMLElement[] => {
    /** Had rendered output to lose, for the relayout report below. */
    const wasEnhanced = new Set<HTMLElement>();
    for (const p of stale) {
      const state = host.ownedState(p);
      if (state !== undefined) {
        if (state.enhanced) wasEnhanced.add(p);
        // The scan has to read author CSS, so justif's own declarations come
        // off first — one property at a time, so that an inline edit the author
        // made since is honoured rather than reverted.
        const saved = state.originalStyleAttr;
        if (releaseAuthorStyle(p, state)) {
          // Untouched: the author's own TEXT is back, and is carried across so
          // `destroy()` still restores it byte-for-byte however many times this
          // paragraph has been re-read.
          record.carriedStyleAttr.set(p, saved);
        } else {
          // Their attribute now, so let the next state save it as it stands.
          record.carriedStyleAttr.delete(p);
        }
        restoreManagedOutput(p, state, "keep");
        states.delete(p);
        host.queues.drop(p);
      }
      record.bailed.delete(p);
      record.awaitingImages.delete(p);
      record.floatDecisions.delete(p);
      record.scanned.delete(p);
    }
    host.adopt(stale);
    for (const p of stale) {
      record.carriedStyleAttr.delete(p);
      // A paragraph may have changed sides. Viewport tracking matters as much
      // as width tracking: an unobserved paragraph never enters nearViewport,
      // so its measured correction would park and never be promoted.
      host.resyncObservation(p);
      // Its segments are gone, which is a layout change like any other —
      // reported for the same consumers that track the one-line demotion.
      if (host.ownedState(p) === undefined && wasEnhanced.has(p)) host.emitRelayout(p);
    }
    host.reprobeBaselines();
    return stale;
  };

  return { reread };
}
