/**
 * DOM emission via native soft wrap: each line's content is one or more
 * INLINE `white-space: nowrap` segments carrying that line's word-spacing /
 * font-stretch, with the real break space (or a zero-width break span at
 * hyphen points) left between lines. Because the text stays inline:
 *   - assistive tech reads one continuous paragraph (no block boundaries),
 *     and hyphenated word fragments rejoin seamlessly;
 *   - original inline elements (links!) are cloned once and wrap across
 *     lines whole — one element, one tab stop, one accessible name;
 *   - find-in-page matches phrases across line breaks;
 *   - the source space remains in the text layer, while clipboard cleanup
 *     reconstructs the author text without visual hard breaks.
 * Mid-line spaces live inside the segments, so line boundaries are the only
 * soft-wrap opportunities regardless of sub-pixel rounding. Hyphens render
 * as pseudo-content, invisible to the clipboard and accessibility tree.
 *
 * This is the write half only: it installs the segment DOM and reads no
 * layout at all, which is what lets a whole batch of paragraphs cost one
 * forced layout instead of one each. Reading the result back and correcting
 * the model's drift against it is ./line-corrections.js, which every written
 * paragraph is handed to as a `PendingParagraph`.
 */

import {
  GENERATED_STYLE_PROPERTIES,
  type GeneratedText,
} from "./generated-content.js";
import type { AtomicBox } from "./read.js";
import { disableTextAutosizing } from "./paragraph-state.js";
import {
  hangCarrierShed,
  type RenderContent,
  type RenderSegment,
  terminalSplit,
  WRAP_SAFETY_PAD_PX,
} from "./render-segment.js";

// The segment model lives in ./render-segment.js. These names remain
// importable from here, where the passes that consume written paragraphs
// already find the writer's own exports.
export {
  hangCarrierShed,
  type RenderContent,
  type RenderSegment,
} from "./render-segment.js";

/** Correct every line measuring above this window; lines shorter than it
 * are ragged by design (paragraph endings) and keep their provisional
 * margins. Wide enough to re-capture set lines sitting on the safety pad. */
export const CORRECTION_WINDOW_PX = -(2 * WRAP_SAFETY_PAD_PX);
/** Physical slack retained beside a float. Firefox can reject an
 * exactly-equal later nowrap fragment after device-pixel rounding. */
export const FLOAT_WRAP_SPARE_PX = 0.25;
/**
 * Layout slack a corrected line keeps when it holds an ATOMIC OBJECT.
 *
 * Every other line can be set to its measure exactly, because once corrected
 * there is nowhere inside it the engine may break: its spaces live inside
 * nowrap segments. An object's own two junctions are the exception — they sit
 * BETWEEN segments, where nowrap cannot reach and only a word joiner forbids
 * the break — so such a line is the one that can still lose its tail to a
 * rounding unit. Measured: a corrected line came out 0.0167px (Firefox's
 * 1/60px layout unit, left behind when a spacing correction rounds to nothing)
 * over its 440px measure, and Firefox moved everything after the formula to
 * the next line; a quarter pixel of margin put it back.
 *
 * Held in the line's SPACING, not in an end margin: a margin behind the
 * junction does not change the advance the engine measures at it. The line
 * therefore paints a quarter pixel inside the measure — below the sub-pixel
 * flushness the corrections themselves guarantee, and invisible beside the
 * hanging punctuation that routinely stands further out than that.
 */
export const OBJECT_WRAP_SPARE_PX = 0.25;
const STYLE_ID = "justif-style";
/** U+2060 WORD JOINER: forbids a break at either of its sides, and is
 * stripped from copies by the clipboard cleanup like the ones segments.ts
 * writes at dash junctions. */
const WORD_JOINER = "\u2060";
export const px = (v: number): string => `${Math.round(v * 1000) / 1000}px`;

const generatedRule = (side: "before" | "after"): string =>
  `.justif-generated-${side}::${side}{` +
  GENERATED_STYLE_PROPERTIES.map(
    (property, index) => `${property}:var(--j-${side[0]}-${index})!important`,
  ).join(";") +
  "}";

const GENERATED_RESET_RULE =
  ".justif-generated-before::before,.justif-generated-after::after{" +
  "display:inline!important;position:static!important;float:none!important;" +
  "direction:inherit!important;writing-mode:horizontal-tb!important;" +
  "vertical-align:baseline!important;text-transform:none!important;" +
  "transform:none!important;scale:none!important;rotate:none!important;" +
  "translate:none!important;margin:0!important;" +
  "animation:none!important;transition:none!important}";

const SHEET_TEXT =
  // Emergency-break licences are neutralized on the paragraph too, but
  // Firefox resolves them from the element AT the break point, so the
  // paragraph reset alone leaves it breaking whenever an author rule grants
  // one closer in — `!important`, or a nested inline the segments are cloned
  // into (`a{overflow-wrap:break-word}`). This rule is what covers Firefox
  // in those cases; Chromium consults the block container and ignores it.
  ".justif-seg,.justif-hyphen,.justif-break{overflow-wrap:normal;word-break:normal;line-break:auto}" +
  ".justif-seg{white-space:nowrap}" +
  '.justif-generated-weld-start::before{content:"\u2060";letter-spacing:0!important}' +
  '.justif-generated-weld-end::after{content:"\u2060";letter-spacing:0!important}' +
  '.justif-generated-outer-weld::before{content:"\u2060";letter-spacing:0!important}' +
  "[data-justif]::before,[data-justif]::after{content:none!important}" +
  ".justif-generated-before-none::before{content:none!important}" +
  ".justif-generated-after-none::after{content:none!important}" +
  GENERATED_RESET_RULE +
  generatedRule("before") +
  generatedRule("after") +
  '.justif-soft-break::after{content:"\\A";white-space:pre}' +
  // The break space beside a float, written with neither advance nor
  // leading (see RenderSegment.jointFlat). It still breaks: a space is a
  // break opportunity whatever it measures.
  ".justif-joint{font-size:0;line-height:0}" +
  // Once the source letter is a real float, Firefox retargets the
  // paragraph pseudo to the first normal-flow letter. Neutralize that
  // second pseudo; the real float carries the snapshotted author styles.
  "[data-justif-dropcap]::first-letter{all:unset!important}" +
  // nowrap on the hyphen carrier too, and it is the broadest of these
  // defenses: it is the only one that stops Chromium breaking between a
  // segment and the hyphen glyph ending the same line when the licence
  // reaches the break point past the resets above — an author `!important`,
  // or a rule on a nested inline. The wanted break stays on the following
  // `.justif-break`, outside this element.
  '.justif-hyphen{white-space:nowrap}.justif-hyphen::after{content:"-"}' +
  // Applied around a re-read, which has to read author values back the moment it
  // writes them — and a transitioning property computes as its OLD value until
  // its transition ends (see suppressTransitions). A class, not an inline
  // declaration: this must not touch the style attribute justif saves and
  // restores on the author's behalf.
  ".justif-no-transition{transition-property:none!important}" +
  // Zero-width joints carry their break opportunity as a generated ZWSP
  // instead of a <wbr>: DOM-walking annotation tools treat unrecognized
  // elements as word separators, splitting the hyphenated word a quote
  // must match. A bare hyphen-letter boundary is NOT sufficient in its
  // place: Firefox follows UAX14 in refusing to break a hyphen-digit
  // pair, so the ZWSP stays load-bearing.
  '.justif-break::after{content:"\u200B"}' +
  // A generated WORD JOINER preserves source text while suppressing the
  // fixed separator's native break at an unchosen same-line boundary.
  '.justif-weld-end::after{content:"\u2060"}' +
  '@supports (content:"-" / ""){.justif-hyphen::after{content:"-" / ""}' +
  '.justif-break::after{content:"\u200B" / ""}' +
  '.justif-weld-end::after{content:"\u2060" / ""}' +
  '.justif-generated-weld-start::before{content:"\u2060" / ""}' +
  '.justif-generated-weld-end::after{content:"\u2060" / ""}' +
  '.justif-generated-outer-weld::before{content:"\u2060" / ""}}';

/**
 * The sheet installed at each root (document or shadow root): the adopted
 * constructable sheet, or the fallback `<style>` element. Kept so a later
 * write can tell whether it is still in force: page code that assigns its
 * own `adoptedStyleSheets` list, or removes the element, takes it away.
 */
const rootSheets = new WeakMap<Document | ShadowRoot, CSSStyleSheet | HTMLStyleElement>();

/** Whether the sheet recorded for `root` still applies there. */
function sheetInForce(root: Document | ShadowRoot, sheet: CSSStyleSheet | HTMLStyleElement): boolean {
  // Duck-typed like the root check below: another realm's sheet would fail
  // an instanceof.
  return "replaceSync" in sheet
    ? root.adoptedStyleSheets.includes(sheet)
    : sheet.isConnected && sheet.getRootNode() === root;
}

/**
 * Install the segment rules at the paragraph's ROOT — the document, or the
 * shadow root it lives in (document-level styles don't pierce shadow
 * boundaries; without `.justif-seg{white-space:nowrap}` the entire line
 * model silently collapses). Constructable stylesheets are preferred: they
 * also work under a strict Content-Security-Policy, where an injected
 * inline `<style>` element is blocked by `style-src` without
 * 'unsafe-inline'. The `<style>` element is only the legacy fallback
 * (pre-2023 engines without adoptedStyleSheets).
 *
 * Runs on every write, and re-installs a sheet the page has since dropped,
 * so the next write after that recovers. The check is one short list scan.
 */
function ensureStylesheet(root: Document | ShadowRoot): void {
  const installed = rootSheets.get(root);
  if (installed !== undefined && sheetInForce(root, installed)) return;
  // Duck-typed, not instanceof: an iframe's document is another realm's
  // Document and instanceof would misclassify it.
  const isDoc = root.nodeType === 9; /* DOCUMENT_NODE */
  const doc = isDoc ? (root as Document) : (root as ShadowRoot).ownerDocument;
  const win = doc.defaultView;
  if (win !== null && "adoptedStyleSheets" in root) {
    try {
      let sheet = installed;
      if (sheet === undefined || !("replaceSync" in sheet)) {
        sheet = new win.CSSStyleSheet();
        sheet.replaceSync(SHEET_TEXT);
      }
      root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
      rootSheets.set(root, sheet);
      return;
    } catch {
      /* same-realm constraint or frozen list: fall through to <style> */
    }
  }
  const existing = isDoc ? doc.getElementById(STYLE_ID) : null;
  if (existing !== null) {
    rootSheets.set(root, existing as HTMLStyleElement);
    return;
  }
  const style = doc.createElement("style");
  style.id = STYLE_ID;
  style.textContent = SHEET_TEXT;
  (isDoc ? doc.head : (root as ShadowRoot)).append(style);
  rootSheets.set(root, style);
}

/**
 * The author element each rendered clone was made from: the shallow clones of
 * inline ancestors, and the deep clones of atomic objects and of a leading
 * float. Justif writes its own declarations and classes onto these clones, so
 * a copy restores the author's attributes from here (see ./clipboard.js); and
 * a re-render finds the clone that takes over focus through it.
 */
export const cloneSources = new WeakMap<Element, Element>();

/*
 * Replacing a paragraph's rendered DOM takes the user's place in it along:
 * a removed element loses focus, and a selection inside the removed nodes
 * collapses onto the paragraph. A re-render records both first and puts them
 * back on the new DOM. Focus is held by the author element the focused clone
 * renders, and the selection by text offset, which is the same in every
 * rendering of the paragraph once the layout-only characters are left out.
 */

interface HeldFocus {
  element: Element;
  /** Source of the nearest rendered clone at or above `element`. */
  source: Element;
  /** Child indices from that clone down to `element`; the new clone is a
   * clone of the same source, so the path leads to the same place. */
  path: number[];
  visible: boolean;
}

function holdFocus(p: HTMLElement): HeldFocus | null {
  const root = p.getRootNode();
  if (!("activeElement" in root)) return null;
  const active = (root as Document | ShadowRoot).activeElement;
  if (active === null || active === p || !p.contains(active)) return null;
  const path: number[] = [];
  for (let el: Element = active; el !== p; ) {
    const source = cloneSources.get(el);
    if (source !== undefined) {
      let visible = false;
      try {
        visible = active.matches(":focus-visible");
      } catch {
        // An engine that does not know the selector has no such state.
      }
      return { element: active, source, path, visible };
    }
    const parent = el.parentElement;
    if (parent === null) return null;
    path.unshift(Array.prototype.indexOf.call(parent.childNodes, el) as number);
    el = parent;
  }
  return null;
}

/** Characters of `text` before `end` that are the author's: not a layout
 * word joiner, and not inside a joint that stands for no character at all. */
function authorLength(text: Text, end = text.data.length): number {
  if (text.parentElement?.classList.contains("justif-joint-void")) return 0;
  let n = 0;
  for (let i = 0; i < end; i++) if (text.data.charCodeAt(i) !== 0x2060) n++;
  return n;
}

function textOffsetOf(p: HTMLElement, node: Node, offset: number): number {
  const doc = p.ownerDocument;
  const before = doc.createRange();
  before.setStart(p, 0);
  before.setEnd(node, offset);
  const walker = doc.createTreeWalker(p, NodeFilter.SHOW_TEXT);
  let count = 0;
  for (let t = walker.nextNode(); t !== null; t = walker.nextNode()) {
    if (t === node) return count + authorLength(t as Text, offset);
    if (!before.intersectsNode(t)) break;
    count += authorLength(t as Text);
  }
  return count;
}

/**
 * The boundary point `target` author characters into `p`. Where it falls
 * between two text nodes, `later` picks the start of the second, for the
 * start of a range or a caret, and otherwise the end of the first, so a
 * range does not reach over a node it never covered.
 */
function pointAt(p: HTMLElement, target: number, later: boolean): [Node, number] {
  const walker = p.ownerDocument.createTreeWalker(p, NodeFilter.SHOW_TEXT);
  let count = 0;
  let last: [Node, number] = [p, 0];
  for (let t = walker.nextNode() as Text | null; t !== null; t = walker.nextNode() as Text | null) {
    const n = authorLength(t);
    if (n > 0 && (later ? count + n > target : count + n >= target)) {
      let need = target - count;
      let i = 0;
      while (need > 0) {
        if (t.data.charCodeAt(i) !== 0x2060) need--;
        i++;
      }
      return [t, i];
    }
    count += n;
    if (n > 0) last = [t, t.data.length];
  }
  return last;
}

/** Each end of the selection: a text offset into the paragraph, or the
 * boundary point itself for an end outside it, which the re-render leaves
 * alone. */
interface HeldSelection {
  anchor: number | [Node, number];
  focus: number | [Node, number];
}

/**
 * The nodes the selection's ends sat in when last read, per document, so a
 * write can usually tell without asking the engine that the selection is not
 * in its paragraph. Asking is not free: Chromium brings layout up to date for
 * a selection read, and a write phase leaves layout dirty after every
 * paragraph, so one read per write is one forced layout per paragraph. The
 * entry is dropped whenever the engine reports a selection change.
 */
const selectionEnds = new WeakMap<Document, readonly [Node | null, Node | null]>();

/**
 * The `selectionchange` listener that keeps a document's cached ends honest,
 * and how many live controllers are holding it there. A page that tears every
 * controller down is left with no listener of justif's at all.
 */
const selectionWatches = new WeakMap<Document, { holders: number; listener: () => void }>();

/**
 * Keep `doc`'s selection ends cacheable for as long as the caller lives:
 * returns the release, which removes the listener once nobody holds it.
 * Without a hold, writes still preserve the selection; they just ask the
 * engine every time.
 */
export function watchSelection(doc: Document): () => void {
  let watch = selectionWatches.get(doc);
  if (watch === undefined) {
    // Nothing invalidated ends cached while no listener was installed.
    selectionEnds.delete(doc);
    watch = { holders: 0, listener: () => selectionEnds.delete(doc) };
    selectionWatches.set(doc, watch);
    doc.addEventListener("selectionchange", watch.listener);
  }
  const held = watch;
  held.holders++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--held.holders > 0) return;
    doc.removeEventListener("selectionchange", held.listener);
    selectionWatches.delete(doc);
    selectionEnds.delete(doc);
  };
}

function selectionEndsIn(doc: Document): readonly [Node | null, Node | null] {
  let ends = selectionWatches.has(doc) ? selectionEnds.get(doc) : undefined;
  if (ends === undefined) {
    const sel = doc.getSelection();
    ends = [sel?.anchorNode ?? null, sel?.focusNode ?? null];
    if (selectionWatches.has(doc)) selectionEnds.set(doc, ends);
  }
  return ends;
}

function holdSelection(p: HTMLElement): HeldSelection | null {
  const inside = (node: Node | null): node is Node =>
    node !== null && p.contains(node) && (node !== p || p.hasChildNodes());
  const [lastAnchor, lastFocus] = selectionEndsIn(p.ownerDocument);
  if (!inside(lastAnchor) && !inside(lastFocus)) return null;
  const sel = p.ownerDocument.getSelection();
  // More than one range is Firefox's multi-range selection, which is left to
  // collapse as it would without justif's help.
  if (sel === null || sel.rangeCount !== 1) return null;
  const { anchorNode, anchorOffset, focusNode, focusOffset } = sel;
  if (!inside(anchorNode) && !inside(focusNode)) return null;
  if (anchorNode === null || focusNode === null) return null;
  const end = (node: Node, offset: number): number | [Node, number] =>
    inside(node) ? textOffsetOf(p, node, offset) : [node, offset];
  return { anchor: end(anchorNode, anchorOffset), focus: end(focusNode, focusOffset) };
}

function restoreSelection(p: HTMLElement, held: HeldSelection): void {
  const sel = p.ownerDocument.getSelection();
  if (sel === null) return;
  const settle = (
    end: number | [Node, number],
    other: number | [Node, number],
  ): [Node, number] => {
    if (typeof end !== "number") return end;
    // The start of a range (or a caret) settles later at a node boundary.
    const isStart =
      typeof other === "number"
        ? end <= other
        : (p.compareDocumentPosition(other[0]) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 &&
          !p.contains(other[0]);
    return pointAt(p, end, isStart);
  };
  const [anchorNode, anchorOffset] = settle(held.anchor, held.focus);
  const [focusNode, focusOffset] = settle(held.focus, held.anchor);
  try {
    sel.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
    // The change event comes later; the rest of this write phase needs the
    // new ends now.
    if (selectionWatches.has(p.ownerDocument)) {
      selectionEnds.set(p.ownerDocument, [anchorNode, focusNode]);
    }
  } catch {
    // An outside end the page has since moved or removed: nothing to restore
    // it against.
  }
}

function restoreFocus(held: HeldFocus, clone: Element | null): void {
  // Still in the document (inside a float kept in place): never lost.
  if (held.element.isConnected || clone === null) return;
  let target: Node | null = clone;
  for (const index of held.path) target = target?.childNodes[index] ?? null;
  if (target === null || !("focus" in target)) return;
  // `focusVisible` carries a keyboard focus ring over where the engine
  // honours it; elsewhere its own heuristics decide.
  const options = { preventScroll: true, focusVisible: held.visible } as FocusOptions;
  (target as HTMLElement).focus(options);
}

export interface LineEntry {
  el: HTMLElement;
  seg: RenderSegment | null;
  marginEndEl: HTMLElement;
  /** Closing decorated-inline clone, when its border edge is the line's
   * physical painted end even though it carries no protrusion margin. */
  paintEndEl?: HTMLElement;
}

/**
 * A paragraph whose segments are in the DOM but whose measured wrap
 * guarantee has not run yet — the handle this module hands to
 * ./line-corrections.js. Produce with `writeParagraph`, then batch any number
 * of these through `measureCorrections` (reads) + `applyCorrections`
 * (writes): interleaving the phases per paragraph would force a full layout
 * per paragraph, batching costs one for the whole flush.
 */
export interface PendingParagraph {
  doc: Document;
  paragraph: HTMLElement;
  lineElements: LineEntry[][];
  /** Target width per line (index-aligned with lineElements): lines under
   * a text-indent have a different measure than the rest. */
  lineWidths: readonly number[];
  /** Content width the paragraph had before its segment DOM was installed.
   * Enhancement may change line breaks and height, never its own measure. */
  contentWidth: number;
  /** Leading lines whose coordinate edge depends on a float. Correct these
   * from their measured physical width rather than the paragraph edge. */
  physicalFitLines: number;
  /** Live deep clone of an authored leading float, when present. */
  renderedFloat: Element | null;
  /** Reconstructed source for a floated `::first-letter`, wherever its
   * authored inline ancestry places it. */
  floatSource: HTMLElement | null;
  /** Reconstructed pseudo owners checked against the scan before correction. */
  generatedOwners: readonly {
    clone: HTMLElement;
    snapshots: readonly [GeneratedText | null, GeneratedText | null];
  }[];
}


/** Write phase: build and install the segment DOM. No layout reads. */
export function writeParagraph(
  p: HTMLElement,
  contents: readonly RenderContent[],
  lineWidths: readonly number[],
  contentWidth: number,
  physicalFitLines = 0,
  leadingFloat?: { source: Element; leadingTrivia: readonly Node[] },
  /** The float this paragraph is already rendering, from the previous patch.
   * Kept in place rather than re-cloned: a resize drag patches once per
   * frame, and a fresh clone each time would restart the float's CSS
   * transitions and image decode, drop listeners the page attached to it,
   * and blur anything focused inside it. */
  previousFloat?: Element | null,
  generated: ReadonlyMap<
    Element,
    readonly [GeneratedText | null, GeneratedText | null]
  > = new Map(),
): PendingParagraph {
  const doc = p.ownerDocument;
  const root = p.getRootNode();
  ensureStylesheet(
    root.nodeType === 9 || (root.nodeType === 11 && "host" in root)
      ? (root as Document | ShadowRoot)
      : doc,
  );
  const heldFocus = holdFocus(p);
  const heldSelection = holdSelection(p);
  let focusClone: Element | null = null;
  const noteClone = (clone: Element, source: Element): void => {
    cloneSources.set(clone, source);
    if (source === heldFocus?.source) focusClone = clone;
  };
  /** Per intended line: its visual elements (with their segment data);
   * the last one takes the corrective margin. */
  const lineElements: LineEntry[][] = [[]];
  /** Installed only after the fragment itself succeeds, so a failed write
   * never points an atomic model at a detached provisional clone. */
  const atomicBindings: Array<{ box: AtomicBox; clone: Element }> = [];
  const generatedOwners: Array<{
    clone: HTMLElement;
    snapshots: readonly [GeneratedText | null, GeneratedText | null];
  }> = [];

  const fragment = doc.createDocumentFragment();
  let renderedFloat: Element | null = null;
  /** The reused float, still attached to `p` — so the install below has to
   * replace its FOLLOWING siblings rather than every child. */
  let keptFloat: Element | null = null;
  if (leadingFloat !== undefined) {
    // The enhanced DOM always opens with the trivia then the float, so a
    // still-attached float from the previous patch is already in position
    // together with its trivia: only what follows needs rewriting.
    if (previousFloat != null && previousFloat.parentNode === p) {
      keptFloat = previousFloat;
      renderedFloat = previousFloat;
    } else {
      for (const node of leadingFloat.leadingTrivia) fragment.append(node.cloneNode(true));
      renderedFloat = leadingFloat.source.cloneNode(true) as Element;
      noteClone(renderedFloat, leadingFloat.source);
      fragment.append(renderedFloat);
    }
  }
  // One clone per source element for the whole paragraph: segments of the
  // same source element are contiguous, so a plain stack suffices and
  // elements never need duplicating (ids, tab stops, and accessible names
  // stay singular).
  const stack: Array<{ src: Element; clone: Element; weldAfter: boolean }> = [];
  const containerAt = (depth: number): ParentNode =>
    depth === 0 ? fragment : stack[depth - 1]!.clone;

  const commonDepth = (chain: readonly Element[]): number => {
    let i = 0;
    while (i < stack.length && i < chain.length && stack[i]!.src === chain[i]) i++;
    return i;
  };

  const generatedWeld = (): HTMLElement => {
    const weld = doc.createElement("span");
    weld.className = "justif-generated-outer-weld";
    weld.ariaHidden = "true";
    return weld;
  };

  const closeTo = (depth: number): void => {
    while (stack.length > depth) {
      const entry = stack.pop()!;
      if (entry.weldAfter) entry.clone.after(generatedWeld());
    }
  };

  const pinGenerated = (
    clone: HTMLElement,
    side: "before" | "after",
    snapshot: GeneratedText | null,
  ): void => {
    if (snapshot === null) {
      clone.classList.add(`justif-generated-${side}-none`);
      return;
    }
    clone.classList.add(`justif-generated-${side}`);
    for (let index = 0; index < snapshot.style.length; index++) {
      clone.style.setProperty(`--j-${side[0]}-${index}`, snapshot.style[index]!);
    }
  };

  const containerFor = (chain: readonly Element[]): ParentNode => {
    let depth = commonDepth(chain);
    closeTo(depth);
    for (; depth < chain.length; depth++) {
      const src = chain[depth]!;
      const snapshots = generated.get(src);
      const parent = containerAt(depth);
      if (snapshots?.[0] !== null && snapshots?.[0] !== undefined) {
        parent.append(generatedWeld());
      }
      const clone = src.cloneNode(false) as HTMLElement;
      noteClone(clone, src);
      if (snapshots !== undefined) {
        pinGenerated(clone, "before", snapshots[0]);
        pinGenerated(clone, "after", snapshots[1]);
        generatedOwners.push({ clone, snapshots });
      }
      parent.append(clone);
      stack.push({ src, clone, weldAfter: snapshots?.[1] != null });
    }
    return containerAt(chain.length);
  };

  const cloneFor = (
    src: Element | undefined,
    chain: readonly Element[],
  ): HTMLElement | undefined => {
    if (src === undefined) return undefined;
    const depth = chain.indexOf(src);
    return depth < 0 ? undefined : (stack[depth]?.clone as HTMLElement | undefined);
  };

  let prevContainer: ParentNode = fragment;
  let floatSource: HTMLElement | null = null;
  const segments = contents.filter(
    (content): content is RenderSegment => !("kind" in content),
  );
  const floatBaseStyle = new Map(
    segments.find((segment) => segment.floatedStyle !== undefined)?.floatedStyle ?? [],
  );
  const floatInnerProperties = new Set(
    segments.flatMap((segment) =>
      (segment.floatedInnerStyle ?? []).map(([property]) => property),
    ),
  );
  let lastWasHardBreak = false;
  for (const content of contents) {
    if ("kind" in content) {
      const container = containerFor(content.ancestors);
      container.append(content.source.cloneNode(false));
      prevContainer = container;
      lineElements.push([]);
      lastWasHardBreak = true;
      continue;
    }
    const segment = content;
    lastWasHardBreak = false;
    if (segment.joint === "hyphen") {
      const hyphen = doc.createElement("span");
      hyphen.className = "justif-hyphen";
      disableTextAutosizing(hyphen);
      // The line's trailing protrusion margin must sit AFTER the hyphen —
      // on the preceding text segment it would pull the hyphen glyph back
      // into the word it belongs to. (RTL paragraphs never hyphenate, so
      // this path is LTR-only in practice; logical margins keep it
      // direction-correct regardless.)
      const entries = lineElements[lineElements.length - 1]!;
      const prevEntry = entries[entries.length - 1];
      if (prevEntry !== undefined && prevEntry.marginEndEl.style.marginInlineEnd !== "") {
        hyphen.style.marginInlineEnd = prevEntry.marginEndEl.style.marginInlineEnd;
        prevEntry.marginEndEl.style.marginInlineEnd = "";
      }
      // Beside a float the hyphen's optical hang is removed from its
      // physical advance rather than carried in the margin above (see
      // RenderSegment.hyphenEndHangPx).
      if (prevEntry?.seg?.hyphenLetterSpacingPx !== undefined) {
        hyphen.style.letterSpacing = px(prevEntry.seg.hyphenLetterSpacingPx);
      }
      prevContainer.append(hyphen);
      entries.push({ el: hyphen, seg: null, marginEndEl: hyphen });
    }
    if (segment.joint !== "none") {
      lineElements.push([]);
      // The joint lives at the deepest container common to both sides, so a
      // break inside a link keeps its space/wbr inside the link.
      const depth = Math.min(commonDepth(segment.ancestors), stack.length);
      closeTo(depth);
      const container = containerAt(depth);
      if (segment.joint === "space") {
        const space = doc.createTextNode(" ");
        if (segment.jointFlat !== true && segment.jointVoid !== true) {
          container.append(space);
        } else {
          // Beside a float the break space is written without an advance
          // (see RenderSegment.jointFlat). Its leading goes with it: a
          // zero-size box still takes the inherited line-height, half of it
          // below a baseline it has nothing hanging under, which would
          // deepen every line box on the float's side of the paragraph.
          // An object junction's space is written the same way, for the
          // same reason and one more: the model priced no advance there
          // (see RenderSegment.jointVoid).
          const flat = doc.createElement("span");
          flat.className =
            segment.jointVoid === true ? "justif-joint justif-joint-void" : "justif-joint";
          flat.append(space);
          container.append(flat);
        }
      } else {
        // Zero-width break opportunity via generated content, not a <wbr>
        // element and not a ZWSP text node (see SHEET_TEXT): the text
        // layer — selection, clipboard, find-in-page — stays byte-identical
        // to the source.
        const brk = doc.createElement("span");
        brk.className = "justif-break";
        container.append(brk);
      }
      if (segment.jointFlat) {
        const softBreak = container.appendChild(doc.createElement("span"));
        softBreak.className = "justif-soft-break";
        softBreak.ariaHidden = "true";
      }
    }

    const container = containerFor(segment.ancestors);
    if (segment.floatedPrefix !== undefined) {
      if (floatSource === null) {
        floatSource = doc.createElement("span");
        floatSource.className = "justif-float-source";
        disableTextAutosizing(floatSource);
        for (const [property, value] of segment.floatedStyle ?? []) {
          floatSource.style.setProperty(property, value);
        }
        container.append(floatSource);
      }
      if (floatInnerProperties.size === 0) {
        floatSource.append(doc.createTextNode(segment.floatedPrefix));
      } else {
        const innerStyle = new Map(segment.floatedInnerStyle ?? []);
        const fragment = doc.createElement("span");
        fragment.className = "justif-float-fragment";
        // The real float is nested under the first source run's cloned
        // ancestors. For every property any floated run overrides, later
        // fragments must either apply their own override or reset to the
        // snapshotted pseudo value instead of inheriting that first run.
        for (const property of floatInnerProperties) {
          const value = innerStyle.get(property) ?? floatBaseStyle.get(property);
          if (value !== undefined) fragment.style.setProperty(property, value);
        }
        fragment.append(doc.createTextNode(segment.floatedPrefix));
        floatSource.append(fragment);
      }
    }
    if (segment.atomic !== undefined) {
      const el = doc.createElement("span");
      el.className = "justif-seg";
      disableTextAutosizing(el);
      const clone = segment.atomic.box.source.cloneNode(true) as HTMLElement;
      noteClone(clone, segment.atomic.box.source);
      // Pinned on the CLONE, not on this segment: the segment must stay
      // nowrap (it is a line fragment like any other), while the object
      // inside it has to lay out under the values it was measured under.
      for (const [property, value] of segment.atomic.box.style) {
        clone.style?.setProperty(property, value);
      }
      atomicBindings.push({ box: segment.atomic.box, clone });
      if (segment.atomic.weldStart) el.append(WORD_JOINER);
      el.append(clone);
      if (segment.atomic.weldEnd) el.append(WORD_JOINER);
      // Margins and their carriers work exactly as they do for text: a
      // painted inline opening or closing on this object owns the edge.
      const marginStartEl = cloneFor(segment.marginStartOwner, segment.ancestors) ?? el;
      const marginEndEl = cloneFor(segment.marginEndOwner, segment.ancestors) ?? el;
      const paintEndEl = cloneFor(segment.decorEndOwner, segment.ancestors);
      if (segment.marginStartPx !== 0) {
        marginStartEl.style.marginInlineStart = px(segment.marginStartPx);
      }
      if (segment.marginEndPx !== 0) marginEndEl.style.marginInlineEnd = px(segment.marginEndPx);
      container.append(el);
      prevContainer = container;
      lineElements[lineElements.length - 1]!.push({
        el,
        seg: segment,
        marginEndEl,
        paintEndEl,
      });
      continue;
    }
    // A first-letter range can consume a whole styling run. Its source text
    // still belongs in the cloned DOM, but there is no normal-flow segment
    // to measure or correct for that run.
    if (segment.text.length === 0) {
      prevContainer = container;
      continue;
    }
    const el = doc.createElement("span");
    el.className = [
      "justif-seg",
      segment.weldEnd === true ? "justif-weld-end" : "",
      segment.generatedWeldStart === true ? "justif-generated-weld-start" : "",
      segment.generatedWeldEnd === true ? "justif-generated-weld-end" : "",
    ].filter(Boolean).join(" ");
    disableTextAutosizing(el);
    // Always written (even "0px"): an inherited word-spacing from ancestor
    // CSS must not leak into a segment whose computed adjustment is zero.
    el.style.wordSpacing = px(segment.wordSpacingPx);
    if (segment.letterSpacingPx !== null) {
      el.style.letterSpacing = px(segment.letterSpacingPx);
      if (segment.fontFeatureSettings !== undefined) {
        el.style.fontFeatureSettings = segment.fontFeatureSettings;
      }
    }
    if (segment.isolateShaping === true) el.style.unicodeBidi = "isolate";
    if (segment.fontStretchPct !== 100) {
      el.style.fontStretch = `${Math.round(segment.fontStretchPct * 100) / 100}%`;
    }
    const marginStartEl = cloneFor(segment.marginStartOwner, segment.ancestors) ?? el;
    const marginEndEl = cloneFor(segment.marginEndOwner, segment.ancestors) ?? el;
    const paintEndEl = cloneFor(segment.decorEndOwner, segment.ancestors);
    if (segment.marginStartPx !== 0) {
      marginStartEl.style.marginInlineStart = px(segment.marginStartPx);
    }
    if (segment.marginEndPx !== 0) marginEndEl.style.marginInlineEnd = px(segment.marginEndPx);
    if (segment.cjk === true) {
      // Match the measurement model (isolated cluster advances, no
      // cross-cluster kerning — see RenderSegment.cjk).
      el.style.fontKerning = "none";
      // Chromium-only: its DOM trims fullwidth punctuation pairs by
      // default (text-spacing-trim: normal) while its canvas doesn't;
      // space-all disables the trim. A no-op in other engines.
      el.style.setProperty("text-spacing-trim", "space-all");
    }
    const shedPx = hangCarrierShed(segment);
    if (shedPx > 0) {
      const { before, terminal, after } = terminalSplit(segment.text);
      if (terminal === undefined) el.textContent = segment.text;
      else {
        el.append(before);
        const span = doc.createElement("span");
        span.className = "justif-hanging-end";
        span.style.letterSpacing = px(segment.resolvedLetterSpacingPx - shedPx);
        // Take the pair kern this boundary costs out of the engine's hands
        // and put it back as layout (see RenderSegment.terminalKernPx).
        if (segment.terminalKernPx !== undefined) {
          span.style.fontKerning = "none";
          span.style.marginInlineStart = px(segment.terminalKernPx);
        }
        span.textContent = terminal;
        el.append(span, after);
      }
    } else el.textContent = segment.text;
    container.append(el);
    prevContainer = container;
    lineElements[lineElements.length - 1]!.push({
      el,
      seg: segment,
      marginEndEl,
      paintEndEl,
    });
  }

  closeTo(0);

  // A trailing <br> terminates the current line but does not create another
  // line box after itself. Consecutive breaks retain all preceding empty
  // entries, so <br><br> still contributes two native-height lines.
  if (lastWasHardBreak) lineElements.pop();
  if (keptFloat === null) p.replaceChildren(fragment);
  else {
    while (keptFloat.nextSibling !== null) keptFloat.nextSibling.remove();
    p.append(fragment);
  }
  // Selection first: focusing an element leaves the selection alone, but
  // the reverse is not promised for every element in every engine.
  if (heldSelection !== null) restoreSelection(p, heldSelection);
  if (heldFocus !== null) restoreFocus(heldFocus, focusClone);
  for (const { box, clone } of atomicBindings) box.rendered = clone;
  return {
    doc,
    paragraph: p,
    lineElements,
    lineWidths,
    contentWidth,
    physicalFitLines,
    renderedFloat,
    floatSource,
    generatedOwners,
  };
}
