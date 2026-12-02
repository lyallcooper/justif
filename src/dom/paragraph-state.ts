/**
 * The per-paragraph record the controller keeps, and the style bookkeeping that
 * goes with it.
 *
 * Justif writes inline declarations over the author's own, and every one has to
 * be givable back exactly as it was — their inline value, their `!important`,
 * or nothing at all. That is what makes this a vocabulary rather than a grab
 * bag: `ParaState` holds what was covered up, and the functions here are the
 * only sanctioned ways to cover and uncover it.
 */

import type { ParagraphItems, RunMetrics } from "../core/types.js";
import type { FontSpec } from "./measure.js";
import { clearAtomicRendered, type HardBreak, type ParagraphScan } from "./read.js";
import type { RunEdges } from "./run-edges.js";

export interface ParaPart {
  para: ParagraphItems;
  breakAfter: HardBreak | null;
}

/** One property justif has written over, with what the author had there. */
export interface MaskedDeclaration {
  property: string;
  /**
   * Does the style key read this property? Only those have to be lifted to
   * compare against the author's value, and lifting is not free: writing
   * `text-align` or the autosizing opt-out back and forth dirties layout, so a
   * check that lifted everything cost a forced layout and ~10ms per 400
   * paragraphs where the reads alone cost 0.3ms.
   */
  inKey: boolean;
  /** The value justif wrote, so a later author write can be recognized: if the
   * property no longer holds this, the author has taken it back and there is
   * nothing left to lift. */
  ours: string;
  /** Priority justif wrote it with — "important" for the autosizing opt-out,
   * whose whole point is that no author rule may override it after
   * measurement. Putting it back without this would quietly demote it. */
  oursPriority: string;
  /** The author's own inline declaration, "" when they had none. */
  author: string;
  authorPriority: string;
}

export interface ParaState {
  /** The controller that owns this enhancement (guards zombie observers). */
  owner: symbol;
  original: DocumentFragment;
  originalStyleAttr: string | null;
  /**
   * The inline declarations in force when `originalStyleAttr` was saved, as a
   * `declarationSet`. Usually just that text parsed, but not under a
   * Content-Security-Policy whose `style-src` lacks `'unsafe-inline'`: a style
   * attribute written in the markup is kept as text but never applied, so
   * none of its declarations are in force, and a parse of the text would call
   * every such paragraph edited.
   */
  originalDeclarations: string;
  scan: ParagraphScan;
  runsMetrics: RunMetrics[];
  /** Each run's inline boundaries, built with `runsMetrics` (generated
   * content is measured in the fonts those metrics were taken with). */
  runEdges: readonly RunEdges[];
  specByKey: Map<string, FontSpec>;
  parts: ParaPart[];
  width: number;
  /** Fingerprint of the last patch, to skip no-op re-renders. */
  lastPatch: string;
  enhanced: boolean;
  /** Live clone of an authored leading float while enhanced. */
  renderedFloat: Element | null;
  /** The `text-indent` px value written while this paragraph sets natively on
   * one line (author indent minus its line-start hang); null when none is
   * applied. Stored as WRITTEN, so a percentage indent re-resolving across a
   * resize is caught even though the hang itself is unchanged. */
  nativeIndent: number | null;
  /** Last inline size the ResizeObserver reported for this paragraph, so a
   * notification carrying no inline-size change costs nothing to dismiss.
   * Untransformed CSS pixels: only ever compared with its own previous value,
   * never with a measure (see `contentWidthOf`). */
  observedInline?: number;
  /**
   * Inline declarations of justif's that sit on a property `rescan()`'s
   * comparison reads—`hyphens`, a one-line hang's `text-indent`, and an
   * intrinsic-size repair's `min-width` or `contain`. An inline declaration outranks the
   * author's stylesheet, so the author's current value is invisible until each
   * of these is lifted (`authorStyleKeys`).
   */
  masked: MaskedDeclaration[];
}

/** Enhancement state is shared so unjustify() works from anywhere; each
 * state carries the owner of the controller that created it. */
export const states = new WeakMap<HTMLElement, ParaState>();

/**
 * Put an inline style attribute's TEXT back exactly, after CSSOM writes have
 * re-serialized it. A no-op when the text already matches.
 *
 * Only the text: callers put the DECLARATIONS back first, through the CSSOM
 * (`setProperty`/`removeProperty`). Under a Content-Security-Policy whose
 * `style-src` lacks `'unsafe-inline'`, `setAttribute("style", …)` changes the
 * attribute but the engine refuses to apply it, and reports the attempt,
 * while CSSOM writes are not governed by the policy (verified in Chromium and
 * WebKit). So this write either re-parses to the declarations already in
 * force or, under such a policy, leaves them alone — and skipping it when the
 * text matches is what keeps a policy that refuses it from being asked.
 *
 * Removal resets the attribute first: Chromium can rematerialize `style=""`
 * on an element whose CSSStyleDeclaration was written to, even after
 * removeAttribute(). Setting the empty attribute severs that stale
 * declaration, and is neither refused nor reported under such a policy.
 */
export function restoreStyleAttribute(el: HTMLElement, style: string | null): void {
  if (el.getAttribute("style") === style) return;
  if (style === null) {
    el.setAttribute("style", "");
    el.removeAttribute("style");
  } else {
    el.setAttribute("style", style);
  }
}

/**
 * The text-autosizing opt-out, as data. Both spellings are the same property
 * where each is recognized, so a caller that records what it writes over has
 * to read the author's values for both BEFORE writing either (see
 * maskAuthorStyles).
 */
export const TEXT_AUTOSIZING_DECLARATIONS = [
  ["-webkit-text-size-adjust", "100%"],
  ["text-size-adjust", "100%"],
] as const;

/**
 * Pin rendered text to the CSS font size. iOS Safari's automatic text
 * autosizing is a post-CSS multiplier that can change after measurement and
 * can differ between the nowrap fragments that make up adjacent lines.
 * Inline !important is intentional: these metrics are as load-bearing as the
 * emitted px spacing, and neither a more-specific host rule nor a declaration
 * on an intervening cloned element may change them after measurement.
 */
export function disableTextAutosizing(el: HTMLElement): void {
  for (const [property, value] of TEXT_AUTOSIZING_DECLARATIONS) {
    el.style.setProperty(property, value, "important");
  }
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
 * Of the declarations the enhancement writes, the ones `paragraphStyleKey` and
 * `styleKeyNow` read — so the ones whose author value has to be uncovered before
 * a comparison means anything. Everything else justif writes is invisible to the
 * key, and lifting it would be pure cost.
 *
 * `text-size-adjust` is deliberately NOT here even though it can move a computed
 * `font-size` on engines that autosize text: it is written on every enhanced
 * paragraph and read back on every check, so both sides of the comparison see it
 * consistently, and lifting it would both dirty layout and make the two sides
 * disagree.
 */
const KEY_PROPERTIES = new Set([
  "hyphens",
  "-webkit-hyphens",
  "text-indent",
  "min-width",
  "contain",
]);

/** Selects the rule in justif's stylesheet that turns transitions off for the
 * duration of a re-read (see `suppressTransitions`). */
export const NO_TRANSITION_CLASS = "justif-no-transition";

/**
 * Write an inline declaration that covers an author value `rescan()` reads,
 * remembering what was underneath. Re-writing a property justif already owns
 * (a one-line hang whose indent changed) updates what to recognize later,
 * without forgetting the author's original.
 */
export function maskAuthorStyle(
  p: HTMLElement,
  state: ParaState,
  property: string,
  value: string,
  priority = "",
): void {
  maskAuthorStyles(p, state, [[property, value]], priority);
}

/**
 * The same, for declarations that have to be recorded as a GROUP: every author
 * value is read before any of them is written.
 *
 * That ordering is the whole point where two of the properties are one property.
 * `-webkit-hyphens` and `hyphens` are aliases, so masking them one after the other
 * reads the first write back as the author's own value for the second — and the
 * comparison then puts justif's value back as though the author had asked for it,
 * leaving native hyphenation on and the paragraph unable to notice its own state.
 */
export function maskAuthorStyles(
  p: HTMLElement,
  state: ParaState,
  declarations: ReadonlyArray<readonly [property: string, value: string]>,
  priority = "",
): void {
  const authored = declarations.map(([property]) => ({
    author: p.style.getPropertyValue(property),
    authorPriority: p.style.getPropertyPriority(property),
  }));
  for (const [index, [property, value]] of declarations.entries()) {
    const existing = state.masked.find((mask) => mask.property === property);
    if (existing === undefined) {
      state.masked.push({
        property,
        inKey: KEY_PROPERTIES.has(property),
        ours: value,
        oursPriority: priority,
        ...authored[index]!,
      });
    } else {
      existing.ours = value;
      existing.oursPriority = priority;
    }
    p.style.setProperty(property, value, priority);
  }
}

/**
 * Has the author written to this paragraph's style attribute since justif saved a
 * copy of it? Asked once justif's own declarations are off, and compared as
 * DECLARATIONS rather than text: the saved copy is the author's original text,
 * which need not equal its own round trip, so comparing it to the live attribute
 * directly would call every paragraph edited.
 *
 * The comparison is with the declarations that were in force when the copy was
 * saved, not with a parse of the copy: under a Content-Security-Policy that
 * forbids inline styles, an attribute from the markup applies nothing, and
 * neither does the element once justif's declarations are off again.
 */
export function authorRewroteStyleAttribute(el: HTMLElement, state: ParaState): boolean {
  return declarationSet(el.style) !== state.originalDeclarations;
}

/**
 * A style attribute's declarations as one order-independent string.
 *
 * Not its serialization: re-setting a property moves it to the end of the list, so
 * taking justif's declarations off — which puts an author value back where there
 * was one — reorders what it touched, and comparing text would then report every
 * such paragraph as rewritten.
 */
export function declarationSet(style: CSSStyleDeclaration): string {
  const declarations: string[] = [];
  for (let index = 0; index < style.length; index++) {
    const property = style.item(index);
    declarations.push(
      `${property}:${style.getPropertyValue(property)}:${style.getPropertyPriority(property)}`,
    );
  }
  return declarations.sort().join(";");
}

/**
 * Undo justif's own inline declarations, one property at a time, leaving every
 * other declaration exactly as it stands — including any the author has written
 * since the enhancement landed. When `property` is provided, remove only that
 * temporary probe and retain ownership records for every other declaration.
 *
 * The alternative, restoring the whole style attribute from the saved copy,
 * would revert an author's later inline edit rather than honour it — and under
 * a Content-Security-Policy that forbids inline styles it would not even apply.
 * `releaseAuthorStyle` builds on this to give the saved text back where it can.
 */
export function unmaskAuthorStyle(p: HTMLElement, state: ParaState, property?: string): void {
  const kept: MaskedDeclaration[] = [];
  for (const mask of state.masked) {
    if (property && mask.property !== property) {
      kept.push(mask);
      continue;
    }
    // Already the author's again: they have written this property since, so
    // there is nothing of ours here to take back.
    if (p.style.getPropertyValue(mask.property) !== mask.ours) continue;
    if (mask.author === "") p.style.removeProperty(mask.property);
    else p.style.setProperty(mask.property, mask.author, mask.authorPriority);
  }
  state.masked = kept;
}

/**
 * Give the author their inline styling back, by the one route every transition
 * uses — going native, promotion, a re-read, teardown.
 *
 * Justif's own declarations come off one property at a time
 * (`unmaskAuthorStyle`), so an inline edit made since by the author, a page
 * script or the inspector is honoured rather than reverted. Where the
 * declarations left are exactly the ones saved, the saved TEXT goes back too, so
 * what a CSSOM round trip drops — a fallback declaration pair, a property this
 * engine does not parse — survives. Returns whether it did: true when the
 * attribute is the author's untouched original again.
 */
export function releaseAuthorStyle(p: HTMLElement, state: ParaState): boolean {
  unmaskAuthorStyle(p, state);
  if (authorRewroteStyleAttribute(p, state)) return false;
  restoreStyleAttribute(p, state.originalStyleAttr);
  return true;
}

/** The author's own first-line indent in px. Percentage indents resolve
 * against the LIVE width (a scan-time resolution goes stale across
 * resizes). */
export function firstLineIndentPx(state: ParaState): number {
  return state.scan.textIndentPct !== null
    ? state.scan.textIndentPct * state.width
    : state.scan.textIndent;
}

/** Forget a native one-line hang. Undoing the declarations themselves is the
 * caller's, by whichever route it restores author styling. */
function forgetNativeHang(state: ParaState): boolean {
  if (state.nativeIndent === null) return false;
  state.nativeIndent = null;
  return true;
}

/** Drop the inline `text-indent` hang written for a native one-line
 * paragraph, giving the author their styling back (`releaseAuthorStyle`). Only
 * ever applied while `enhanced` is false, when the hang's declarations are the
 * only ones justif has written — promotion clears it before the enhancement
 * writes its own. */
export function clearNativeHang(p: HTMLElement, state: ParaState): boolean {
  if (!forgetNativeHang(state)) return false;
  releaseAuthorStyle(p, state);
  return true;
}

/**
 * Hanging punctuation for a paragraph left in native rendering: its opening
 * mark still owes the margin its hang — a paragraph whose opener sits flush
 * beside neighbours whose openers hang reads as a ragged left edge (issue
 * #14) — and a negative `text-indent` buys exactly that without the DOM
 * rewrite the one-line fast path exists to avoid. `text-indent` is line-START
 * relative, hanging into the right margin in an RTL paragraph, and it must
 * carry the author's own first-line indent because an inline declaration
 * replaces it. The same computed hang is used by the enhanced path.
 */
export function nativeHangIndent(state: ParaState, hangPx: number): number | null {
  // This hang costs an inline style on the author's own element, so it has to
  // earn it: measured protrusion gives most letters a fraction of a pixel, which
  // no reader can see at a line start but which would rewrite the style
  // attribute of every short paragraph on the page. It applies to fallback
  // values too, where it drops the 50‰ letters (an 'A' at 16px is ~0.55px):
  // the threshold is about what a reader can see, not where the number came
  // from.
  if (hangPx < state.scan.specs[state.scan.baseSpec]!.sizePx * 0.04) {
    return null;
  }
  return Number((firstLineIndentPx(state) - hangPx).toFixed(3));
}

export function applyNativeHang(
  p: HTMLElement,
  state: ParaState,
  indent: number | null,
): boolean {
  if (indent === null) return clearNativeHang(p, state);
  if (indent === state.nativeIndent) return false;
  state.nativeIndent = indent;
  maskAuthorStyle(p, state, "text-indent", `${indent}px`);
  // Neutralized for the same reason as in beginEnhancement: a CSS
  // hanging-punctuation hang would compound with this one.
  maskAuthorStyle(p, state, "hanging-punctuation", "none");
  return true;
}

/** Add inline-axis size containment without discarding any containment the
 * author already requested. The shorthand aliases cannot be combined with
 * other values, so expand `content` before adding the missing component. */
export function withInlineSizeContainment(authorContain: string): string {
  if (authorContain === "strict" || authorContain.includes("size")) return authorContain;
  if (authorContain === "content") return "inline-size layout style paint";
  return !authorContain || authorContain === "none"
    ? "inline-size"
    : `${authorContain} inline-size`;
}

/** Put a managed paragraph back into its exact author DOM without releasing
 * its measurements or controller ownership. A one-line paragraph uses this
 * native state while ResizeObserver keeps watching for a narrower measure
 * that makes total-fit line breaking useful again. */
export function restoreManagedOutput(
  p: HTMLElement,
  state: ParaState,
  /**
   * How to give the author their inline styling back. "release" does it here
   * (`releaseAuthorStyle`): justif's declarations off, an author's later
   * inline edit kept, the saved text back where nothing else changed. "keep"
   * leaves the live attribute alone, for a caller that has already released
   * it itself — a re-read, which needs to know how that went.
   */
  styleAttribute: "release" | "keep" = "release",
): boolean {
  // The native one-line hang is the one inline declaration justif writes
  // WITHOUT enhancing, so it has to be undone before that early return —
  // otherwise destroy(), unjustify() and a bail would all leak it.
  const clearedHang =
    styleAttribute === "release" ? clearNativeHang(p, state) : forgetNativeHang(state);
  if (!state.enhanced) return clearedHang;
  p.replaceChildren(state.original);
  clearAtomicRendered(state.scan);
  if (styleAttribute === "release") releaseAuthorStyle(p, state);
  p.removeAttribute("data-justif");
  p.removeAttribute("data-justif-dropcap");
  state.lastPatch = "";
  state.enhanced = false;
  state.renderedFloat = null;
  return true;
}

/** Restore a paragraph enhanced by any controller to its original DOM, and
 * forget its state: the controller that held it no longer manages it. */
export function restoreParagraph(p: HTMLElement): void {
  const state = states.get(p);
  if (state === undefined) return;
  restoreManagedOutput(p, state);
  states.delete(p);
}

/**
 * Take over a paragraph: stash its author DOM and neutralize the CSS that
 * would fight the model's own line breaking. Everything written here is an
 * inline declaration on the paragraph, recorded so that `releaseAuthorStyle`
 * can take exactly these off again.
 */
export function beginEnhancement(p: HTMLElement, state: ParaState): void {
  state.original.append(...p.childNodes);
  state.enhanced = true;
  p.setAttribute("data-justif", "");
  if (state.scan.floatIntrusion?.kind === "first-letter") {
    p.setAttribute("data-justif-dropcap", "");
  }
  // Recorded, since the enhancement is answerable for every declaration it leaves
  // on the author's element — as one group, because these two are one property.
  maskAuthorStyles(p, state, TEXT_AUTOSIZING_DECLARATIONS, "important");
  // Neutralize the author's text-align: justify (the browser must not
  // re-justify our exactly-filled lines) — toward the line-START edge,
  // which is the right edge in an RTL paragraph.
  maskAuthorStyle(p, state, "text-align", state.scan.direction === "rtl" ? "right" : "left");
  // text-align-last also applies to lines terminated by <br>. The core
  // has already implemented its `justify` case by setting each segment
  // ending as a rectangle, so neutralize that native second pass.
  // Other author alignments remain useful: the browser can center/end-
  // align our already-sized ragged ending without changing its breaks.
  if (state.scan.justifyAll) {
    const last = state.scan.direction === "rtl" ? "right" : "left";
    maskAuthorStyle(p, state, "text-align-last", last);
  }
  // Neutralize CSS hanging-punctuation (Safari): it would hang quotes
  // and stops on top of our protrusion — a double hang — and shift
  // rendered widths our wrap model doesn't know about. A no-op in
  // engines that don't support the property. Use a `hangingPunctuation`
  // mode for the full-hang style instead.
  maskAuthorStyle(p, state, "hanging-punctuation", "none");
  // Reset the properties that decide where the engine MAY break. The
  // model chose every break and each glyph run is `nowrap`, so neither
  // the permissive values (which license a break where the text offers
  // no opportunity) nor the restrictive ones (`keep-all`, `strict`,
  // `loose`) have legitimate work left in the enhanced DOM: measured
  // identical layout for CJK either way, and a too-wide token overflows
  // the same as before, `break-all` or not. What the permissive values do
  // have is a way to break the wrap guarantee. A line's ink deliberately
  // overhangs the measure (a hanging hyphen protrudes, and every line
  // carries the provisional wrap-safety pad), and Chromium and Firefox
  // read that overhang as "this line overflows" and re-break it at the one
  // boundary still available: between a segment and the `.justif-hyphen`
  // carrying its hyphen glyph, which then paints at the START of the next
  // line. WebKit takes the same break far more rarely, but does take it.
  // `line-break: anywhere` would be the most destructive — its
  // opportunities apply *inside* a nowrap run. The segment rules cover the
  // licences an author rule grants closer to the break point than this
  // (see SHEET_TEXT).
  maskAuthorStyle(p, state, "overflow-wrap", "normal");
  maskAuthorStyle(p, state, "word-break", "normal");
  maskAuthorStyle(p, state, "line-break", "auto");
  // Neutralize CSS `hyphens: auto`: the model chose every break, so
  // auto-hyphenation has no work left in the enhanced DOM (the
  // `hyphenate` option is the replacement) — and it makes Chromium's
  // beside-float fit test stop hanging the trailing break space,
  // dropping every line planned to wrap a drop cap below the float at
  // its narrow measure. Written only when it changes the computed
  // value: setting -webkit-hyphens at all (even to its initial
  // `manual`) moves WebKit onto a text path with subtly different
  // glyph advances. An author's `hyphens: auto !important` still wins,
  // deliberately: like text-align above (and unlike text-size-adjust,
  // where measurement integrity is at stake), enhancement never
  // escalates against an explicit author override.
  if (state.scan.specs[state.scan.baseSpec]!.hyphens === "auto") {
    // Recorded as one group, because these two ARE one property (see
    // maskAuthorStyles). From here on this paragraph's computed `hyphens` is
    // justif's, so rescan() looks underneath it — and, unavoidably, a later author
    // change to it no longer computes differently, which is how the drop-in
    // notices a change at all. Neutralizing on the SEGMENTS instead would leave
    // the author's value visible, and was tried: it brings back the Chromium
    // beside-float bug this declaration exists to prevent (#4/#5), whose fit test
    // reads the value from the paragraph.
    maskAuthorStyles(p, state, [
      ["hyphens", "manual"],
      ["-webkit-hyphens", "manual"],
    ]);
  }
}
