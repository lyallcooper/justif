/**
 * Noticing that the page's CSS has changed under an enhancement.
 *
 * The drop-in is configured through `--justif-*` custom properties, and each
 * paragraph's scan reads a set of standard properties besides. Both can change
 * after boot: a media query, a container query, a class swap, a theme toggle,
 * an inline edit.
 *
 * Two answers come out of that, and they are deliberately different work. A
 * `--justif-*` change is a RECONFIGURATION: paragraphs may regroup, and the
 * controllers that survive take new options. A standard-property change is a
 * RESCAN of the paragraphs it landed on: their author styling now reads
 * differently from what their enhancement was built against.
 *
 * They are also noticed differently, because only one of them is justif's to
 * touch. The `--justif-*` properties are registered here and animated by a 1ms
 * transition on the paragraph, which fires an event whenever one of their
 * computed values moves, whatever moved it; those events are stopped at the
 * paragraph they ran on. Standard properties are never animated: a transition on
 * them, however short, makes a host script's `getComputedStyle()` read the old
 * value in the task that changed it, sends transition events to the page's own
 * listeners, and competes with the author's own `transition` for the one
 * declaration a paragraph can have. Instead, the events that can restyle a
 * paragraph (an attribute change on it or above it, a stylesheet added, edited
 * or loaded, a viewport resize, a change to its box, the end of an author
 * transition) wake a comparison of the computed values the scan reads, and only
 * paragraphs whose values moved are rescanned. Everything there is a read.
 *
 * The transition is not enough on its own, because it does not always run. A
 * re-read turns transitions off on the paragraphs it reads (src/dom/reread.ts),
 * and nothing transitions on an element without a box, so a `--justif-*` change
 * landing just before a re-read, or while its paragraph is not rendered, can
 * have its transition cancelled before it raises a single event, or never
 * start one. Both show on the paragraph itself, whatever caused them: the fence
 * is a class attribute put on it and taken off again, and a paragraph that
 * stops being rendered changes its box, and changes it again when it comes
 * back. So a comparison of a paragraph one of those reached also reads its
 * `--justif-*` values, against the ones its grouping was built from, and a
 * difference there is a reconfiguration. The transition stays the signal for a
 * change that comes with nothing else; the comparison is what keeps one whose
 * transition a fence or a missing box took away.
 *
 * That leaves standard-property changes nothing here hears about: ones that
 * leave every observed signal quiet, such as a CSSOM rule edit, an
 * `adoptedStyleSheets` swap, or a pseudo-class or media feature that restyles a
 * paragraph without resizing it. `window.justif.reconfigure()` re-reads those.
 *
 * Everything here is best-effort by design. Signals may over-fire: the
 * response is a read and a comparison, so a spurious wake-up costs a style read
 * in a frame that was already recalculating, not a re-layout. Under-firing is
 * the only real failure.
 */

import { CSS_PROPERTIES, KNOWN_PROPERTIES, PROPERTY_SYNTAX } from "./auto-options.js";
import { states } from "./dom/paragraph-state.js";

/** What the watcher does with what it notices. */
export interface WatchHost {
  /** A `--justif-*` value moved: re-read the configuration and bring
   * controllers into line with it. */
  reconcile(): void;
  /** These paragraphs' author styling moved: re-read them. */
  rescan(targets: readonly HTMLElement[]): void;
  /** `data-justif-debug`: report the liveness a paragraph did not get. */
  readonly debug: boolean;
}

export interface Watcher {
  /**
   * Make one paragraph watchable: take its styling as the baseline later
   * changes are compared against, and, where its transition longhands leave
   * room, mark it for the `--justif-*` signal. Re-run on every scan, which is
   * what notices an author transition introduced after boot.
   */
  arm(el: HTMLElement, style: CSSStyleDeclaration): void;
  /** Stop watching one paragraph, for one the loader no longer manages. */
  disarm(el: HTMLElement): void;
  /** Drop a reconciliation queued but not yet run, for a caller about to do
   * that work itself. */
  cancelPendingReconcile(): void;
  /** Remove everything this installed (listeners, observers, stylesheets,
   * property registrations, marks) and drop any pass still queued. */
  destroy(): void;
}

/**
 * The computed properties a paragraph's scan depends on: what `styleKeyNow`
 * (src/dom/reread.ts) reads, by way of `paragraphStyleKey` and `fontSpecOf`.
 * A change to any of them is what makes `controller.rescan()` worth calling.
 * Listing one the key does not read costs a rescan that compares equal; missing
 * one the key does read is a change nobody hears about.
 */
const SCAN_PROPERTIES = [
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-stretch",
  "font-size-adjust",
  "font-variant-alternates",
  "font-variant-caps",
  "font-variant-east-asian",
  "font-variant-emoji",
  "font-variant-ligatures",
  "font-variant-numeric",
  "font-variant-position",
  "font-feature-settings",
  "font-variation-settings",
  "font-kerning",
  "text-rendering",
  "letter-spacing",
  "word-spacing",
  "text-transform",
  "hyphens",
  "direction",
  "display",
  "white-space",
  "writing-mode",
  "line-height",
  "min-width",
  "contain",
  "text-indent",
] as const;

/** Spellings engines report for a transitioning property that no prefix of the
 * list above covers. */
const SCAN_PROPERTY_ALIASES = new Set(["text-wrap-mode", "-webkit-hyphens", "font-width"]);

/**
 * Does a transition name a property the scan reads?
 *
 * Prefix-matched, because a transition names the longhand the engine actually
 * animated: `white-space` arrives as `white-space-collapse`, `font-variant` as
 * `font-variant-caps`. Over-matching costs at most a comparison that finds
 * nothing.
 */
function isScanProperty(property: string): boolean {
  if (SCAN_PROPERTY_ALIASES.has(property)) return true;
  return SCAN_PROPERTIES.some((watched) => property.startsWith(watched));
}

/**
 * The most paragraphs one frame compares while passes follow each other
 * closely (see check() in createWatcher). A comparison measured five to seven
 * microseconds on a desktop in Chromium and WebKit, so this keeps a frame's
 * share under half a millisecond there, and near a millisecond or two on a slow
 * phone. The price is latency under churn: a page of 2,000 paragraphs takes
 * about half a second to compare in full.
 */
const SLICE = 64;
/** How long the watcher must go without a pass before the next one may
 * compare every paragraph it was given in a single frame. */
const QUIET_MS = 100;
/** ...or this many times the last pass's own cost, if that is longer. */
const COOL_DOWN = 20;

/** The transition events the `--justif-*` signal raises on a paragraph. */
const TRANSITION_EVENTS = [
  "transitionrun",
  "transitionstart",
  "transitionend",
  "transitioncancel",
] as const;

/** Marks the paragraphs the `--justif-*` rule may transition. Separate from
 * watching: it is present only where no author transition would be replaced. */
const WATCH_ATTRIBUTE = "data-justif-watch";

/**
 * Live updates need `@property` (Safari 16.4) to make the properties
 * transitionable at all, and `transition-behavior: allow-discrete` (Safari 17.4)
 * to carry the keyword-valued ones, whose interpolation is discrete. Requiring
 * both rather than shipping percentage-only liveness keeps the surface from
 * being half-live in a way nobody can predict.
 */
function liveUpdatesSupported(): boolean {
  return (
    typeof CSS !== "undefined" &&
    typeof CSS.registerProperty === "function" &&
    CSS.supports("transition-behavior", "allow-discrete")
  );
}

/** Install `cssText` in the document, preferring a constructable sheet: it also
 * works under a strict Content-Security-Policy, where an inline `<style>` is
 * blocked by `style-src` without 'unsafe-inline'. Returns the uninstall.
 *
 * The document is the only root needed: the drop-in finds its paragraphs with
 * `document.querySelectorAll`, which never reaches into a shadow root. */
function adopt(cssText: string): () => void {
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(cssText);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    return () => {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet);
    };
  } catch {
    // Pre-2023 engines: fall through to an element.
  }
  const style = document.createElement("style");
  style.textContent = cssText;
  document.head.append(style);
  return () => style.remove();
}

/**
 * Register the properties.
 *
 * Must run before the first computed read, or `calc()`, value validity, and
 * pages whose paragraphs all stay one-line would behave differently depending on
 * whether some other paragraph happened to be enhanced first.
 */
function registerProperties(): () => void {
  return adopt(
    CSS_PROPERTIES.map(
      (property) =>
        `@property ${property}{syntax:"${PROPERTY_SYNTAX[property]}";` +
        `inherits:true;initial-value:auto}`,
    ).join(""),
  );
}

/**
 * The `--justif-*` rule: a sub-millisecond transition on our own properties, so
 * a computed value change fires `transitionstart` whatever caused it: media
 * query, container query, class swap, theme toggle, inline edit, or setProperty.
 * Custom properties only, so no value a page script can read about its own
 * styling is ever mid-transition.
 *
 * Zero specificity via `:where()`, and gated on an attribute only added where
 * nothing would be replaced. Transition lists cannot merge through the cascade,
 * so whoever wins takes the whole declaration: an equal-specificity author rule
 * would otherwise LOSE to this one by source order (adopted sheets sort last)
 * and have its animation silently deleted.
 */
const watcherRule =
  `:where([${WATCH_ATTRIBUTE}]){transition-property:${CSS_PROPERTIES.join(",")};` +
  "transition-duration:1ms;transition-behavior:allow-discrete}";

/**
 * May the `--justif-*` rule apply here?
 *
 * Yes when the computed `transition-property` already covers our properties,
 * either because our own rule is in effect (every rescan sees that, since the
 * declaration we installed is the one that computed) or because the author's
 * declaration includes them, in which case their transition carries the signal
 * and nothing needs replacing.
 *
 * Otherwise only the untouched initial value counts as clear. Conservative on
 * purpose: transition lists cannot merge, so an unusual-but-deliberate author
 * declaration must cost configuration liveness on that paragraph rather than
 * cost the author their animation. `data-justif-debug` reports whatever this
 * blocks.
 */
function watcherViable(style: CSSStyleDeclaration): boolean {
  if (style.transitionProperty.includes("--justif-")) return true;
  return style.transitionProperty === "all" && parseFloat(style.transitionDuration) === 0;
}

/**
 * The scan properties `p`'s value for which is justif's own right now, not the
 * author's: the ones an enhancement's inline declaration still covers.
 *
 * An inline declaration outranks every stylesheet rule, so while one is in
 * place the computed value says nothing about the author's, and it changes when
 * the ENGINE writes or lifts it. Comparing such a property would read
 * enhancement, promotion to and from one-line layout, and every rescan's own
 * lift as author changes; skipping it is what keeps them from ever being
 * mistaken for one. An author write over the declaration ends this: the value is
 * then theirs again, and compared against the last one they had.
 */
function engineHeld(p: HTMLElement): Set<string> | null {
  const masked = states.get(p)?.masked;
  if (masked === undefined || masked.length === 0) return null;
  const held = new Set<string>();
  for (const mask of masked) {
    if (p.style.getPropertyValue(mask.property) !== mask.ours) continue;
    // One property under two names; the comparison reads the standard one.
    held.add(mask.property === "-webkit-hyphens" ? "hyphens" : mask.property);
  }
  return held;
}

/** Is `el`, or any element above it, in `set`? */
function reaches(el: Element, set: ReadonlySet<Element>): boolean {
  for (let node: Element | null = el; node !== null; node = node.parentElement) {
    if (set.has(node)) return true;
  }
  return false;
}

/** Inside an enhancement's rendered DOM (or, with `self`, the enhanced
 * paragraph itself): the engine's own writes, many per layout, none of which
 * can restyle the paragraph they sit in. */
function inRendering(node: Node, self = false): boolean {
  const from = self && node instanceof Element ? node : node.parentElement;
  return from?.closest("[data-justif]") != null;
}

/** A node that is, or carries, a stylesheet. */
function isSheet(node: Node): boolean {
  return node.nodeName === "STYLE" || node.nodeName === "LINK";
}

function holdsSheet(node: Node): boolean {
  return isSheet(node) || (node instanceof Element && node.querySelector("style,link") !== null);
}

/**
 * Elements with an author transition running on a scan property. A paragraph
 * at or below one is mid-interpolation: reading it now would lay it out for a
 * value it only passes through, and the transition's end brings it back anyway.
 *
 * `getAnimations()` also brings style up to date first, so a transition the
 * change that woke this pass has only just started is already in the list.
 * (Every engine with live updates at all has it.)
 */
function transitioning(): Set<Element> {
  const found = new Set<Element>();
  for (const animation of document.getAnimations()) {
    const property = (animation as Animation & { transitionProperty?: string }).transitionProperty;
    const effect = animation.effect as KeyframeEffect | null;
    if (property === undefined || effect?.target == null || effect.pseudoElement != null) continue;
    if (animation.playState === "running" && isScanProperty(property)) found.add(effect.target);
  }
  return found;
}

/**
 * Start watching for this page, or return null where the engine cannot support
 * it, in which case the configuration is read once and `reconfigure()` is the
 * only way to change it.
 *
 * Constructing this registers the properties, so it must happen before the
 * first computed read: otherwise paragraphs would be read under different
 * grammars depending on which one was enhanced first.
 */
export function createWatcher(host: WatchHost): Watcher | null {
  if (!liveUpdatesSupported()) return null;
  /** Everything `destroy()` has to undo, in installation order. */
  const uninstall: Array<() => void> = [registerProperties()];

  /** Whether the document carries the rule, the observers and the listeners. */
  let installed = false;
  let frame = 0;

  /**
   * Coalesce every signal in a burst into one pass, and read only after the
   * watcher's own transition has finished.
   *
   * TWO frames, not one: `transitionstart` fires before the value has moved, and
   * a keyword-valued property interpolates discretely: it flips at the halfway
   * point of the duration. Reading in the first frame can therefore still see
   * the OLD value, which was reproducible in WebKit: the configuration change
   * was detected, then applied from a stale read. One frame is longer than the
   * 1ms transition, so by the second the computed value has settled.
   */
  const scheduleReconcile = (): void => {
    if (frame !== 0) return;
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        frame = 0;
        host.reconcile();
      });
    });
  };

  /**
   * The `--justif-*` signal, heard on the paragraph it ran on and stopped
   * there: these transitions exist only for justif, so listeners above the
   * paragraph never see them bubble. (A capture listener above it runs first
   * and does, as does any listener on the paragraph itself.)
   */
  const onSignal = (event: Event): void => {
    if (!KNOWN_PROPERTIES.has((event as TransitionEvent).propertyName)) return;
    event.stopPropagation();
    if (event.type === "transitionstart") scheduleReconcile();
  };

  /** Every paragraph armed, marked for the `--justif-*` rule or not. */
  const watched = new Set<HTMLElement>();
  /**
   * The last value of each scan property that was the AUTHOR's, per paragraph,
   * aligned with SCAN_PROPERTIES. A slot the engine holds keeps the value from
   * before it took over, so an author change made underneath is still found the
   * moment the engine lets go.
   */
  const baselines = new WeakMap<HTMLElement, Array<string | undefined>>();
  /**
   * The `--justif-*` values each marked paragraph's grouping was read from,
   * aligned with CSS_PROPERTIES: what a comparison checks a configuration
   * change against when the change's own transition may not have run (see the
   * top of this file). Only marked paragraphs have one. Elsewhere the
   * configuration is documented as read once, and a comparison that applied it
   * on some signals and not others would make those paragraphs live in a way
   * nobody could predict.
   *
   * Never moved by a comparison, only by `arm()`: a difference schedules a
   * reconciliation, whose scan re-arms every paragraph it keeps.
   */
  const configurations = new WeakMap<HTMLElement, string[]>();
  /**
   * Paragraphs whose own attributes or box changed since a comparison last read
   * them: the ones whose `--justif-*` transition may have gone missing. A
   * re-read's fence is a class put on the paragraph and taken off again, and a
   * paragraph that stops being rendered, and is rendered again, changes its box
   * both times. So only these have their configuration read. Reading it at
   * every comparison was measured at a quarter to a third more per paragraph in
   * Chromium and WebKit, paid on every pass under churn, for changes the
   * transition reports anyway.
   */
  const suspects = new WeakSet<HTMLElement>();
  const configurationMoved = (p: HTMLElement, style: CSSStyleDeclaration): boolean => {
    const read = configurations.get(p);
    if (read === undefined) return false;
    for (let index = 0; index < CSS_PROPERTIES.length; index++) {
      if (style.getPropertyValue(CSS_PROPERTIES[index]!) !== read[index]) return true;
    }
    return false;
  };

  /**
   * Read `p`'s scan properties and compare them with its baseline. Returns the
   * baseline the author's values call for if any of them moved, or null if none
   * did. A slot read for the first time is adopted on the spot: there was
   * nothing to compare it with.
   */
  const compare = (
    p: HTMLElement,
    style: CSSStyleDeclaration = getComputedStyle(p),
  ): Array<string | undefined> | null => {
    let baseline = baselines.get(p);
    if (baseline === undefined) baselines.set(p, (baseline = []));
    // Only asked once a value differs: most comparisons find none, and this
    // reads the paragraph's inline style besides.
    let held: Set<string> | null | undefined;
    let next: Array<string | undefined> | null = null;
    for (let index = 0; index < SCAN_PROPERTIES.length; index++) {
      const property = SCAN_PROPERTIES[index]!;
      const value = style.getPropertyValue(property);
      if (baseline[index] === value) continue;
      if (held === undefined) held = engineHeld(p);
      if (held?.has(property)) continue;
      if (baseline[index] === undefined) baseline[index] = value;
      else (next ??= baseline.slice())[index] = value;
    }
    return next;
  };

  /**
   * Where something that can restyle a paragraph happened since the last pass:
   * an element whose subtree (and so every paragraph at or below it) is worth
   * comparing, or every paragraph at once.
   */
  const touched = new Set<Element>();
  let touchedAll = false;
  let checkFrame = 0;
  /** Paragraphs a signal reached and no pass has compared since, in the order
   * they were reached. */
  const queue = new Set<HTMLElement>();
  /** Until when passes stay sliced: see check(). */
  let coolUntil = 0;

  /**
   * Compare the paragraphs that might have changed, and rescan the ones that
   * did. One frame later rather than at once, so a burst of mutations costs one
   * pass, read where the frame was about to recalculate style anyway.
   *
   * A comparison is a style read of some thirty properties, a few microseconds
   * a paragraph, and the signals are coarse: one class flipped on `<body>`, an
   * inline style animated on any child of it, or a viewport resize reaches
   * every paragraph on the page. A host script doing that every frame would
   * otherwise have every paragraph compared every frame, milliseconds a frame
   * on a long page for comparisons that find nothing. So the first pass after a
   * quiet spell compares everything it was given at once, which is what a
   * one-off change (a theme toggle) wants, and the passes that follow it
   * closely compare at most SLICE paragraphs a frame, carrying the rest to the
   * next frame. Under sustained churn that caps the cost per frame whatever the
   * page's length, and costs detection latency instead: every queued paragraph
   * is still compared, at most ceil(paragraphs / SLICE) frames late. A spell is
   * quiet once no pass has run for QUIET_MS, or for COOL_DOWN times the last
   * pass's cost if that is longer, which keeps a whole-page pass on a page long
   * enough to make one expensive to a few percent of the main thread however
   * often the page's own changes come.
   */
  const check = (): void => {
    checkFrame = 0;
    if (touchedAll || touched.size > 0) {
      for (const p of watched) if (touchedAll || reaches(p, touched)) queue.add(p);
      touched.clear();
      touchedAll = false;
    }
    if (queue.size === 0) return;
    const start = performance.now();
    const limit = start >= coolUntil ? Infinity : SLICE;
    const moves: Array<[HTMLElement, Array<string | undefined>]> = [];
    let compared = 0;
    // Once one paragraph's configuration has moved, the reconciliation re-reads
    // every paragraph's, so the rest need not be checked.
    let reconfigured = false;
    for (const p of queue) {
      if (compared === limit) break;
      queue.delete(p);
      if (!p.isConnected) continue;
      compared++;
      const style = getComputedStyle(p);
      const next = compare(p, style);
      if (next !== null) moves.push([p, next]);
      if (suspects.delete(p) && !reconfigured) reconfigured = configurationMoved(p, style);
    }
    if (reconfigured) scheduleReconcile();
    // Only a paragraph that moved can be mid-transition in a way that matters,
    // so the page's animations are only listed when one did.
    const settling = moves.length > 0 ? transitioning() : null;
    const changed: HTMLElement[] = [];
    for (const [p, next] of moves) {
      // A settling paragraph keeps its baseline, so the transition's end
      // compares against what was there before it began.
      if (settling!.size > 0 && reaches(p, settling!)) continue;
      baselines.set(p, next);
      changed.push(p);
    }
    const end = performance.now();
    coolUntil = end + Math.max(QUIET_MS, COOL_DOWN * (end - start));
    if (queue.size > 0) checkFrame = requestAnimationFrame(check);
    if (changed.length > 0) host.rescan(changed);
  };
  const touch = (el: Element | null): void => {
    if (el === null) touchedAll = true;
    else touched.add(el);
    if (checkFrame === 0) checkFrame = requestAnimationFrame(check);
  };

  /**
   * Mutations that can restyle a paragraph. An attribute change counts at the
   * element's PARENT, so the siblings a `+` or `~` selector reaches from it are
   * compared too; a stylesheet arriving, leaving or changing counts everywhere.
   * Child-list changes count only for stylesheets: the engine inserts and
   * removes measurement probes and rendered lines all the time, and those
   * restyle nothing.
   */
  const onMutations = (records: MutationRecord[]): void => {
    for (const record of records) {
      const target = record.target;
      if (record.type === "attributes") {
        // The engine's and the watcher's own markers. Not the class a re-read
        // fences transitions with, though: it is the signal for a `--justif-*`
        // change the fence kept from transitioning.
        if (record.attributeName!.startsWith("data-justif") || inRendering(target)) continue;
        if (watched.has(target as HTMLElement)) suspects.add(target as HTMLElement);
        if (isSheet(target)) touch(null);
        else touch((target as Element).parentElement ?? (target as Element));
      } else if (isSheet(target) || (target.parentNode !== null && isSheet(target.parentNode))) {
        // A `<style>` whose text was edited or replaced.
        touch(null);
      } else if (
        record.type === "childList" &&
        !inRendering(target, true) &&
        [...record.addedNodes, ...record.removedNodes].some(holdsSheet)
      ) {
        touch(null);
      }
    }
  };

  /** The first notification for each paragraph only reports its initial size. */
  const sized = new WeakSet<Element>();
  const onResize = (entries: ResizeObserverEntry[]): void => {
    for (const { target } of entries) {
      if (sized.has(target)) {
        // Only paragraphs are observed.
        suspects.add(target as HTMLElement);
        touch(target);
      } else sized.add(target);
    }
  };
  let boxes: ResizeObserver | null = null;

  const install = (): void => {
    installed = true;
    uninstall.push(adopt(watcherRule));
    const mutations = new MutationObserver(onMutations);
    mutations.observe(document, {
      subtree: true,
      attributes: true,
      childList: true,
      characterData: true,
    });
    boxes = new ResizeObserver(onResize);
    const observers = boxes;
    // An author transition on a scan property, ending at or above a paragraph:
    // the settled value the pass that saw it running deferred to. Captured, so
    // a page listener stopping it on the way up cannot hide it.
    const onTransitionEnd = (event: Event): void => {
      const { target, propertyName } = event as TransitionEvent;
      if (target instanceof Element && isScanProperty(propertyName)) touch(target);
    };
    // A stylesheet finishing its load (or an `@import` inside one).
    const onLoad = (event: Event): void => {
      if (event.target instanceof Node && isSheet(event.target)) touch(null);
    };
    // Viewport media queries, which can change a property without resizing
    // anything the ResizeObserver watches.
    const onViewport = (): void => touch(null);
    const listeners: Array<[EventTarget, string, (event: Event) => void]> = [
      [document, "transitionend", onTransitionEnd],
      [document, "transitioncancel", onTransitionEnd],
      [document, "load", onLoad],
      [window, "resize", onViewport],
    ];
    for (const [target, type, listener] of listeners) {
      target.addEventListener(type, listener, true);
    }
    uninstall.push(() => {
      mutations.disconnect();
      observers.disconnect();
      for (const [target, type, listener] of listeners) {
        target.removeEventListener(type, listener, true);
      }
    });
  };

  const unmark = (el: HTMLElement): void => {
    configurations.delete(el);
    el.removeAttribute(WATCH_ATTRIBUTE);
    for (const type of TRANSITION_EVENTS) el.removeEventListener(type, onSignal);
  };

  const arm = (el: HTMLElement, style: CSSStyleDeclaration): void => {
    // Installed with the first paragraph armed, so a page with nothing to watch
    // gets neither the rule nor the observers.
    if (!installed) install();
    if (!watched.has(el)) {
      watched.add(el);
      boxes!.observe(el);
    }
    // Every arm comes just before the paragraph is read afresh (the boot's
    // justify(), or the full rescan that ends reconcile()), so what it reads
    // now is what its enhancement is built from.
    const next = compare(el, style);
    if (next !== null) baselines.set(el, next);
    if (watcherViable(style)) {
      // The same declaration the grouping was just read from.
      configurations.set(
        el,
        CSS_PROPERTIES.map((property) => style.getPropertyValue(property)),
      );
      el.setAttribute(WATCH_ATTRIBUTE, "");
      for (const type of TRANSITION_EVENTS) el.addEventListener(type, onSignal);
      return;
    }
    unmark(el);
    if (host.debug) {
      console.info(
        "justif: live --justif-* updates off for",
        el,
        `: an author transition occupies it (${style.transitionProperty} /` +
          ` ${style.transitionDuration}). Add justif's own properties to that` +
          ` declaration (${CSS_PROPERTIES.join(", ")}),` +
          " or call window.justif.reconfigure() after a change.",
      );
    }
  };

  const disarm = (el: HTMLElement): void => {
    unmark(el);
    if (!watched.delete(el)) return;
    boxes?.unobserve(el);
    sized.delete(el);
    baselines.delete(el);
    suspects.delete(el);
    queue.delete(el);
  };

  const cancelPendingReconcile = (): void => {
    if (frame === 0) return;
    cancelAnimationFrame(frame);
    frame = 0;
  };

  return {
    arm,
    disarm,
    cancelPendingReconcile,
    destroy: () => {
      cancelPendingReconcile();
      cancelAnimationFrame(checkFrame);
      checkFrame = 0;
      for (const el of [...watched]) disarm(el);
      for (const undo of uninstall.splice(0)) undo();
      for (const el of document.querySelectorAll<HTMLElement>(`[${WATCH_ATTRIBUTE}]`)) unmark(el);
      touched.clear();
      queue.clear();
    },
  };
}
