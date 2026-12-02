/**
 * Keeping a copy of enhanced text identical to the author's text.
 *
 * The rendered DOM is not the paragraph the author wrote: lines are separate
 * `.justif-seg` elements joined by literal spaces, word joiners hold shaping
 * together across a segment boundary, and NBSPs stand in for spaces that must
 * not collapse. All of that is layout, and none of it belongs on the
 * clipboard — so a copy that touches a managed paragraph is rebuilt from the
 * cloned selection with the layout scaffolding taken back out.
 *
 * Only the managed paragraphs are rebuilt. Whatever else the selection
 * covers is left to the browser's own serializer, which knows things a
 * walk over cloned nodes cannot: what is hidden, where table cells and
 * block boundaries put tabs and line breaks.
 *
 * A drag of the selection carries the same data, so `dragstart` gets the
 * same cleanup.
 *
 * One listener for the whole document, not one per controller: see
 * `joinClipboardCleanup`.
 */

import {
  authorRewroteStyleAttribute,
  NO_TRANSITION_CLASS,
  restoreStyleAttribute,
  states,
} from "./paragraph-state.js";
import type { ParagraphScan } from "./read.js";
import { cloneSources } from "./write.js";

/** Block-level tags whose boundaries become blank lines in a plain-text copy. */
const BLOCKY_TAGS =
  /^(?:P|DIV|LI|UL|OL|BLOCKQUOTE|H[1-6]|PRE|TABLE|TR|SECTION|ARTICLE|HEADER|FOOTER|FIGURE|FIGCAPTION)$/;

/**
 * text/plain for a copied fragment. Taken from the cloned nodes rather than
 * Selection.toString(): Firefox's toString() folds NBSP to a plain space,
 * which would drop the very author NBSPs the cleanup guard exists to
 * preserve.
 */
function plainTextOf(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue ?? "";
  let out = "";
  for (let c = node.firstChild; c !== null; c = c.nextSibling) out += plainTextOf(c);
  if (node.nodeType === Node.ELEMENT_NODE) {
    const tag = (node as Element).tagName;
    if (tag === "BR") out += "\n";
    else if (BLOCKY_TAGS.test(tag)) out += "\n\n";
  }
  return out;
}

/** Text nodes that contribute at least one character to a live selection
 * range, in document order. Empty endpoint slices are deliberately omitted:
 * the first non-empty node is the one that determines whether a copied
 * fragment starts with a layout-only joint, even when the range starts at the
 * end of the preceding text node. */
function nonEmptyTextNodesInRange(range: Range): Text[] {
  const root = range.commonAncestorContainer;
  const out: Text[] = [];
  const visit = (node: Node): void => {
    if (node.nodeType !== Node.TEXT_NODE) return;
    const text = node as Text;
    if (!range.intersectsNode(text)) return;
    const start = text === range.startContainer ? range.startOffset : 0;
    const end = text === range.endContainer ? range.endOffset : text.data.length;
    if (start < end) out.push(text);
  };
  if (root.nodeType === Node.TEXT_NODE) visit(root);
  else {
    const walker = root.ownerDocument!.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      visit(node);
    }
  }
  return out;
}

/** The only ordinary whitespace text node the enhanced DOM emits outside a
 * `.justif-seg`: the literal space that carries a real soft-wrap joint.
 * Author whitespace is inside a segment, so this remains safe even when a
 * selection crosses non-enhanced content before or after a managed paragraph.
 */
function isJustifBoundaryJoint(node: Text): boolean {
  const parent = node.parentElement;
  return (
    node.data === " " &&
    parent !== null &&
    parent.closest(".justif-seg") === null &&
    parent.closest("[data-justif]") !== null
  );
}

/** Clone-side counterpart to isJustifBoundaryJoint(). The cloned fragment no
 * longer has the enhanced paragraph ancestor, so only its segment boundary
 * shape can be checked there; the live-node check already established the
 * paragraph provenance. */
function isClonedBoundaryJoint(node: Text): boolean {
  const parent = node.parentElement;
  return node.data === " " && (parent === null || parent.closest(".justif-seg") === null);
}

/** Remove leading/trailing layout-only joints from one copied range. The live
 * range identifies the first and last included text nodes before cloning;
 * cloneContents() may add empty endpoint text clones, so the corresponding
 * clone is found by its first/last NON-EMPTY text position instead. */
function removeCopiedBoundaryJoints(range: Range, fragment: DocumentFragment): void {
  const included = nonEmptyTextNodesInRange(range);
  if (included.length === 0) return;
  const trimLeading = isJustifBoundaryJoint(included[0]!);
  const trimTrailing = isJustifBoundaryJoint(included[included.length - 1]!);
  if (!trimLeading && !trimTrailing) return;

  const cloned = nonEmptyTextNodesInRange(
    // A detached fragment is not a live selection range, so collect its text
    // nodes directly rather than reusing the range helper above.
    (() => {
      const cloneRange = fragment.ownerDocument!.createRange();
      cloneRange.selectNodeContents(fragment);
      return cloneRange;
    })(),
  );
  const remove = new Set<Text>();
  const first = cloned[0];
  const last = cloned[cloned.length - 1];
  if (trimLeading && first !== undefined && isClonedBoundaryJoint(first)) {
    remove.add(first);
  }
  if (trimTrailing && last !== undefined && isClonedBoundaryJoint(last)) {
    remove.add(last);
  }
  for (const node of remove) node.remove();
}
/**
 * Drop the joints that stand for no author character at all, wherever they
 * fall in the copy — not only at its edges, as the boundary joints above are.
 *
 * The distinction is what each one replaces. An ordinary line-boundary space
 * IS the author's word space, so an interior one belongs in the copy; the
 * space closing a line broken at an atomic object's junction replaces
 * nothing, and exists only because Firefox honors no zero-width break
 * opportunity between two objects (see RenderSegment.jointVoid). Copying a
 * wrapped formula must not put a space inside it.
 */
function removeVoidJoints(fragment: DocumentFragment): void {
  for (const joint of fragment.querySelectorAll(".justif-joint-void")) joint.remove();
}

/** Remove pseudo snapshot metadata from semantic inline clones in copied HTML. */
function removeGeneratedMetadata(fragment: DocumentFragment): void {
  for (const el of fragment.querySelectorAll<HTMLElement>(
    ".justif-generated-before,.justif-generated-after," +
    ".justif-generated-before-none,.justif-generated-after-none",
  )) {
    el.classList.remove(
      "justif-generated-before",
      "justif-generated-after",
      "justif-generated-before-none",
      "justif-generated-after-none",
    );
    if (el.classList.length === 0) el.removeAttribute("class");
    for (let i = el.style.length - 1; i >= 0; i--) {
      const property = el.style.item(i);
      if (property.startsWith("--j-b-") || property.startsWith("--j-a-")) {
        el.style.removeProperty(property);
      }
    }
    if (el.style.length === 0) el.removeAttribute("style");
  }
}

/** Rendering elements that hold no author content: carriers whose only glyph
 * is generated content, and the aria-hidden soft-break marker. */
const SCAFFOLD_EMPTY =
  ".justif-hyphen,.justif-break,.justif-soft-break,.justif-generated-outer-weld";

/** Rendering wrappers around author content; a copy keeps only their
 * children. */
const SCAFFOLD_WRAPPERS =
  ".justif-seg,.justif-hanging-end,.justif-joint,.justif-float-source,.justif-float-fragment";

function removeScaffolding(fragment: DocumentFragment): void {
  for (const el of fragment.querySelectorAll(SCAFFOLD_EMPTY)) el.remove();
  // Document order, so an outer wrapper goes first and hands its children,
  // nested wrappers included, up to its parent.
  for (const el of fragment.querySelectorAll(SCAFFOLD_WRAPPERS)) el.replaceWith(...el.childNodes);
}

/**
 * Pair each element of `fragment`, which is `range.cloneContents()`, with the
 * live element it was cloned from. cloneContents() clones exactly the
 * elements below the common ancestor that the range intersects, in document
 * order, so the two sequences line up. Null if they do not, and the caller
 * falls back to cleaning up by class name alone.
 */
function pairClones(range: Range, fragment: DocumentFragment): Map<Element, Element> | null {
  const copies = fragment.querySelectorAll("*");
  const pairs = new Map<Element, Element>();
  const walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_ELEMENT, {
    // A node outside the range has no descendant inside it.
    acceptNode: (node) =>
      range.intersectsNode(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT,
  });
  let index = 0;
  for (let live = walker.nextNode(); live !== null; live = walker.nextNode()) {
    const copy = copies[index++];
    if (copy === undefined || copy.localName !== (live as Element).localName) return null;
    pairs.set(copy, live as Element);
  }
  return index === copies.length ? pairs : null;
}

/**
 * Give a copied clone its author element's attributes back. The renderer
 * writes protrusion margins, pinned measurement styles and generated-content
 * metadata onto its clones of inline ancestors and atomic objects; none of
 * that is the author's markup.
 */
function restoreCloneAttributes(copy: Element, source: Element): void {
  for (const name of copy.getAttributeNames()) {
    if (!source.hasAttribute(name)) copy.removeAttribute(name);
  }
  for (const name of source.getAttributeNames()) {
    if (name !== "style") copy.setAttribute(name, source.getAttribute(name)!);
  }
  restoreStyleAttribute(copy as HTMLElement, source.getAttribute("style"));
}

/**
 * Take the enhancement's own state off a copied managed paragraph: its
 * marker attributes, the transition guard class, and every inline
 * declaration it wrote over the author's. A declaration that no longer holds
 * the enhancement's value is the author's, written since, and stays.
 */
function restoreParagraphAttributes(copy: Element, live: HTMLElement): void {
  copy.removeAttribute("data-justif");
  copy.removeAttribute("data-justif-dropcap");
  if (copy.classList.contains(NO_TRANSITION_CLASS)) {
    copy.classList.remove(NO_TRANSITION_CLASS);
    if (copy.classList.length === 0) copy.removeAttribute("class");
  }
  const state = states.get(live);
  if (state === undefined || !(copy instanceof HTMLElement)) return;
  for (const mask of state.masked) {
    if (copy.style.getPropertyValue(mask.property) !== mask.ours) continue;
    if (mask.author === "") copy.style.removeProperty(mask.property);
    else copy.style.setProperty(mask.property, mask.author, mask.authorPriority);
  }
  // Unchanged since enhancement: the author's attribute text, byte for byte.
  if (!authorRewroteStyleAttribute(copy, state.originalStyleAttr)) {
    restoreStyleAttribute(copy, state.originalStyleAttr);
  }
}

/** Is `node` a managed paragraph or inside one of them? */
function managedAncestor(node: Node | null, managed: ReadonlySet<Node>): Node | null {
  for (let n = node; n !== null; n = n.parentNode) if (managed.has(n)) return n;
  return null;
}

/** `range` narrowed to the contents of `el`, which it intersects. */
function clampTo(range: Range, el: Element): Range {
  const piece = document.createRange();
  piece.selectNodeContents(el);
  if (range.compareBoundaryPoints(Range.START_TO_START, piece) > 0) {
    piece.setStart(range.startContainer, range.startOffset);
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, piece) < 0) {
    piece.setEnd(range.endContainer, range.endOffset);
  }
  return piece;
}

function sameRange(a: Range, b: Range): boolean {
  return (
    a.compareBoundaryPoints(Range.START_TO_START, b) === 0 &&
    a.compareBoundaryPoints(Range.END_TO_END, b) === 0
  );
}

/**
 * The browser's own text/plain for a range: Selection.toString(), which is
 * the serializer a native copy uses and the only one that knows rendering
 * (hidden content, block and table-cell breaks). It reads the live selection,
 * so the selection is pointed at the range for the call, and `restore`
 * puts the user's back, direction included.
 */
class NativeText {
  private saved: {
    ranges: Range[];
    anchor: Node | null;
    anchorOffset: number;
    focus: Node | null;
    focusOffset: number;
  } | null = null;

  constructor(private readonly sel: Selection) {}

  of(range: Range): string {
    const sel = this.sel;
    if (this.saved === null && sel.rangeCount === 1 && sameRange(sel.getRangeAt(0), range)) {
      return sel.toString();
    }
    if (this.saved === null) {
      const ranges: Range[] = [];
      for (let i = 0; i < sel.rangeCount; i++) ranges.push(sel.getRangeAt(i).cloneRange());
      this.saved = {
        ranges,
        anchor: sel.anchorNode,
        anchorOffset: sel.anchorOffset,
        focus: sel.focusNode,
        focusOffset: sel.focusOffset,
      };
    }
    sel.removeAllRanges();
    sel.addRange(range);
    return sel.toString();
  }

  restore(): void {
    const saved = this.saved;
    if (saved === null) return;
    this.saved = null;
    const sel = this.sel;
    if (saved.ranges.length === 1 && saved.anchor !== null && saved.focus !== null) {
      sel.setBaseAndExtent(saved.anchor, saved.anchorOffset, saved.focus, saved.focusOffset);
      return;
    }
    sel.removeAllRanges();
    for (const range of saved.ranges) sel.addRange(range);
  }
}

/** What a copy or drag of the current selection should carry. */
interface CleanedSelection {
  plain: string;
  html: string;
}

/**
 * Serialize the selection with justif's rendering taken back out of every
 * managed paragraph it touches, and everything else as the browser would.
 * Null when it touches no managed paragraph. With `native` null (a drag,
 * during which the selection is not to be moved), a range that reaches
 * outside the managed paragraphs takes its text from `fallbackPlain`
 * instead, with the layout characters removed.
 */
function cleanSelection(
  sel: Selection,
  native: NativeText | null,
  fallbackPlain: string,
): CleanedSelection | null {
  const managed = new Set<Node>();
  let authorNbsp = false;
  for (const participant of clipboardParticipants) {
    for (const [p, scan] of participant.enhanced()) {
      if (!sel.containsNode(p, true)) continue;
      managed.add(p);
      if (scan.authorHasNbsp) authorNbsp = true;
    }
  }
  if (managed.size === 0) return null;

  const clean = (v: string): string => {
    const noWj = v.replace(/⁠/g, "");
    return authorNbsp ? noWj : noWj.replace(/ /g, " ");
  };
  const cleanTextIn = (node: Node, only?: (text: Node) => boolean): void => {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
      if (only === undefined || only(n)) n.nodeValue = clean(n.nodeValue ?? "");
    }
  };
  /** text/plain for a range that lies inside one managed paragraph. Taken
   * from the cloned nodes rather than Selection.toString(); see plainTextOf. */
  const managedText = (range: Range): string => {
    const frag = range.cloneContents();
    removeCopiedBoundaryJoints(range, frag);
    removeVoidJoints(frag);
    cleanTextIn(frag);
    return plainTextOf(frag).replace(/\n+$/, "");
  };
  /**
   * text/plain for a range that reaches outside the managed paragraphs: the
   * browser's serialization of the whole range, with each managed
   * paragraph's share of it swapped for that paragraph's cleaned text. Each
   * share is found by serializing it alone, so the breaks the browser puts
   * between blocks stay exactly its own. Null if a share cannot be found.
   */
  const mixedText = (range: Range, native: NativeText): string | null => {
    const shares = [...managed]
      .filter((p) => range.intersectsNode(p) && managedAncestor(p.parentNode, managed) === null)
      .sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    const whole = native.of(range);
    let out = "";
    let cursor = 0;
    for (const p of shares) {
      const share = clampTo(range, p as Element);
      if (share.collapsed) continue;
      const ours = managedText(share);
      const theirs = native.of(share);
      if (theirs === "") {
        if (ours === "") continue;
        return null;
      }
      const at = whole.indexOf(theirs, cursor);
      if (at < 0) return null;
      out += whole.slice(cursor, at) + ours;
      cursor = at + theirs.length;
    }
    return out + whole.slice(cursor);
  };

  const html = document.createElement("div");
  let plain = "";
  let allManaged = true;
  for (let i = 0; i < sel.rangeCount; i++) {
    const range = sel.getRangeAt(i).cloneRange();
    const owner = managedAncestor(range.commonAncestorContainer, managed);
    if (owner === null) allManaged = false;

    const frag = range.cloneContents();
    const pairs = pairClones(range, frag);
    removeCopiedBoundaryJoints(range, frag);
    removeVoidJoints(frag);
    if (owner !== null || pairs === null) cleanTextIn(frag);
    else {
      const managedCopies = new Set<Node>();
      for (const [copy, live] of pairs) if (managed.has(live)) managedCopies.add(copy);
      cleanTextIn(frag, (text) => managedAncestor(text, managedCopies) !== null);
    }
    if (pairs !== null) {
      for (const [copy, live] of pairs) {
        const source = cloneSources.get(live);
        if (source !== undefined) restoreCloneAttributes(copy, source);
        else if (managed.has(live)) restoreParagraphAttributes(copy, live as HTMLElement);
      }
    } else {
      for (const copy of frag.querySelectorAll("[data-justif]")) {
        copy.removeAttribute("data-justif");
        copy.removeAttribute("data-justif-dropcap");
      }
    }
    removeGeneratedMetadata(frag);
    removeScaffolding(frag);
    html.append(frag);

    if (owner !== null) plain += managedText(range);
    else if (native !== null) plain += mixedText(range, native) ?? managedText(range);
  }
  // A drag must not move the selection, so a range reaching outside the
  // managed paragraphs keeps the browser's text with only the layout
  // characters taken out of it.
  if (!allManaged && native === null) plain = clean(fallbackPlain);
  return { plain, html: html.innerHTML };
}

/**
 * Clipboard cleanup is a DOCUMENT-level concern, so all controllers share one
 * listener: registering per controller meant a page that re-justifies without
 * destroying accumulated handlers, each one cloning the whole selection on
 * every copy, and whichever ran last decided the NBSP question for everyone —
 * so an author NBSP in one controller's paragraph could be normalized away by
 * another's handler. One listener, unioning every participant, removes both.
 */
export interface ClipboardParticipant {
  /** Enhanced paragraphs this controller owns, with their scans. */
  enhanced(): Iterable<readonly [HTMLElement, ParagraphScan]>;
}

const clipboardParticipants = new Set<ClipboardParticipant>();

const onDocumentCopy = (e: ClipboardEvent): void => {
  // A page handler that ran first and cancelled the event has written the
  // clipboard itself; what it put there is not justif's to replace.
  if (e.clipboardData === null || e.defaultPrevented) return;
  const sel = document.getSelection();
  if (sel === null || sel.rangeCount === 0 || sel.isCollapsed) return;
  const native = new NativeText(sel);
  let cleaned: CleanedSelection | null;
  try {
    cleaned = cleanSelection(sel, native, "");
  } finally {
    native.restore();
  }
  if (cleaned === null) return;
  e.clipboardData.setData("text/plain", cleaned.plain);
  e.clipboardData.setData("text/html", cleaned.html);
  e.preventDefault();
};

/**
 * A drag of the selection carries what a copy of it would. The engine has
 * already filled the drag data with its own serialization by the time
 * dragstart fires; that is replaced, and the drag itself is left to go
 * ahead.
 *
 * Only a drag of the selection as it stands is touched: one whose data a page
 * handler has not already rewritten (it would no longer match the
 * selection's text), and not a link, image or file drag, which carries a URL
 * or files rather than the selected text.
 */
const onDocumentDragStart = (e: DragEvent): void => {
  const data = e.dataTransfer;
  if (data === null || e.defaultPrevented) return;
  if (data.types.includes("Files") || data.types.includes("text/uri-list")) return;
  const sel = document.getSelection();
  if (sel === null || sel.rangeCount === 0 || sel.isCollapsed) return;
  if (!(e.target instanceof Node) || !sel.containsNode(e.target, true)) return;
  const enginePlain = sel.toString();
  if (data.getData("text/plain") !== enginePlain) return;
  const cleaned = cleanSelection(sel, null, enginePlain);
  if (cleaned === null) return;
  data.setData("text/plain", cleaned.plain);
  if (data.types.includes("text/html")) data.setData("text/html", cleaned.html);
};

/** Join the shared copy and drag handlers; returns the leave function. The
 * document listeners exist only while at least one controller wants
 * cleanup. */
export function joinClipboardCleanup(participant: ClipboardParticipant): () => void {
  if (clipboardParticipants.size === 0) {
    document.addEventListener("copy", onDocumentCopy);
    document.addEventListener("dragstart", onDocumentDragStart);
  }
  clipboardParticipants.add(participant);
  return () => {
    if (!clipboardParticipants.delete(participant)) return;
    if (clipboardParticipants.size === 0) {
      document.removeEventListener("copy", onDocumentCopy);
      document.removeEventListener("dragstart", onDocumentDragStart);
    }
  };
}
