import { expect, type Page, test } from "@playwright/test";
import { enhance, openFixture } from "./helpers/fixture.js";

/**
 * What leaves the page as text: copies and drags of justified lines, and
 * find-in-page across them. The layout adds segment boundaries, joiners and
 * no-break spaces of its own, and none of them may reach the reader.
 */

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

test("find-in-page matches phrases across line breaks", async ({ page }) => {
  await enhance(page, {
    hyphenate: true,
    protrusion: false,
    hangingPunctuation: "none",
    expansion: false,
  });
  const result = await page.evaluate(() => {
    // Build a cross-line phrase from rendered geometry: last word of line 1
    // + first word of line 2 of p1. __justifLines orders each line's texts
    // by left position (sub-pixel top noise makes top order unreliable);
    // "-" entries are pseudo-content hyphen glyphs — not document text, so
    // they can't take part in a find phrase.
    const { lines } = window.__justifLines(document.getElementById("p1")!);
    const lastOf1 = lines[0]!.texts.filter((t) => t !== "-").at(-1);
    const firstOf2 = lines[1]!.texts[0];
    const phrase = `${lastOf1} ${firstOf2}`;
    const found = window.find(phrase, false, false, false);
    getSelection()?.removeAllRanges();
    return { phrase, found };
  });
  expect(result.found, `phrase "${result.phrase}"`).toBe(true);
});

test("selection across a line break copies a space, not a newline", async ({ page }) => {
  await enhance(page, { hyphenate: true, protrusion: false, hangingPunctuation: "none" });
  const copied = await page.evaluate(() => {
    const p = document.getElementById("p1")!;
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    const s = sel.toString();
    sel.removeAllRanges();
    return s;
  });
  expect(copied).not.toContain("\n");
  expect(copied.replace(/\s+/g, " ")).toContain("olden times when wishing still helped");
});

test("copy cleanup removes line-boundary spaces for every range shape", async ({ page }) => {
  await enhance(page, { hyphenate: true, protrusion: false, hangingPunctuation: "none" });
  const r = await page.evaluate(() => {
    const p = document.getElementById("p1")!;
    const children = [...p.childNodes];
    const boundaryIndex = children.findIndex(
      (node) => node.nodeType === Node.TEXT_NODE && node.nodeValue === " ",
    );
    if (boundaryIndex < 1 || boundaryIndex + 1 >= children.length) {
      throw new Error("fixture did not produce a line-boundary space");
    }
    const boundary = children[boundaryIndex] as Text;
    const previous = children[boundaryIndex - 1] as HTMLElement;
    const following = children[boundaryIndex + 1] as HTMLElement;
    const previousText = previous.firstChild as Text;
    const followingText = following.firstChild as Text;
    const copy = (ranges: Range[]) => {
      const sel = getSelection()!;
      sel.removeAllRanges();
      for (const range of ranges) sel.addRange(range);
      const e = new ClipboardEvent("copy", {
        clipboardData: new DataTransfer(),
        cancelable: true,
      });
      document.dispatchEvent(e);
      const result = {
        rangeCount: sel.rangeCount,
        prevented: e.defaultPrevented,
        plain: e.clipboardData!.getData("text/plain"),
        html: e.clipboardData!.getData("text/html"),
      };
      sel.removeAllRanges();
      return result;
    };
    const range = (start: Node, startOffset: number, end: Node, endOffset: number): Range => {
      const result = document.createRange();
      result.setStart(start, startOffset);
      result.setEnd(end, endOffset);
      return result;
    };

    // The boundary node itself is the start container.
    const leadingText = copy([range(boundary, 0, followingText, followingText.length)]);
    // The element contains the boundary at startOffset.
    const leadingElement = copy([range(p, boundaryIndex, followingText, followingText.length)]);
    // The start endpoint contributes no text; the boundary is the first
    // non-empty text node in the copied range.
    const leadingEmpty = copy([
      range(previousText, previousText.length, followingText, followingText.length),
    ]);

    // Mirror the three shapes at the range end.
    const trailingText = copy([range(previousText, 0, boundary, 1)]);
    const trailingElement = copy([range(previousText, 0, p, boundaryIndex + 1)]);
    const trailingEmpty = copy([range(previousText, 0, followingText, 0)]);

    // Both endpoint checks identify the same node; removal must be idempotent.
    const onlyBoundary = copy([range(boundary, 0, boundary, 1)]);

    // Firefox supports multiple ranges; Chromium/WebKit retain the first one.
    const multiRange = copy([
      range(boundary, 0, followingText, followingText.length),
      range(previousText, 0, boundary, 1),
    ]);
    return {
      leadingText,
      leadingElement,
      leadingEmpty,
      trailingText,
      trailingElement,
      trailingEmpty,
      onlyBoundary,
      multiRange,
    };
  });

  for (const result of [r.leadingText, r.leadingElement, r.leadingEmpty]) {
    expect(result.prevented).toBe(true);
    expect(result.plain).not.toMatch(/^ /);
    expect(result.html).not.toMatch(/^ /);
  }
  for (const result of [r.trailingText, r.trailingElement, r.trailingEmpty]) {
    expect(result.prevented).toBe(true);
    expect(result.plain).not.toMatch(/ $/);
    expect(result.html).not.toMatch(/ $/);
  }
  expect(r.onlyBoundary.prevented).toBe(true);
  expect(r.onlyBoundary.plain).toBe("");
  expect(r.onlyBoundary.html).toBe("");
  expect(r.multiRange.prevented).toBe(true);
  expect(r.multiRange.plain).not.toMatch(/^ | $/);
});

test("copy cleanup strips run-boundary NBSPs and word joiners", async ({ page }) => {
  await enhance(page, { hyphenate: true });
  const r = await page.evaluate(() => {
    const p = document.getElementById("p2")!;
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    // DOM truth, not sel.toString(): Firefox's toString folds NBSP to a
    // space, which would make this guard vacuous there.
    const raw = range.cloneContents().textContent ?? "";
    const e = new ClipboardEvent("copy", {
      clipboardData: new DataTransfer(),
      cancelable: true,
    });
    document.dispatchEvent(e);
    sel.removeAllRanges();
    return {
      raw,
      prevented: e.defaultPrevented,
      plain: e.clipboardData!.getData("text/plain"),
      html: e.clipboardData!.getData("text/html"),
    };
  });
  // Guard against a vacuous pass: the p2 selection must actually carry a
  // run-boundary NBSP for the cleanup to remove (the <em> boundary).
  expect(r.raw).toContain("\u00A0");
  expect(r.prevented).toBe(true);
  expect(r.plain).not.toMatch(/[\u00A0\u2060]/);
  expect(r.html).not.toMatch(/[\u00A0\u2060]|&nbsp;/);
  expect(r.plain.replace(/\s+/g, " ")).toContain("princess's golden ball");
  expect(r.html).toContain("<em>");
});

test("author NBSPs survive copy cleanup", async ({ page }) => {
  await page.evaluate(() => {
    const p = document.createElement("p");
    p.id = "pnbsp";
    p.innerHTML =
      "See Fig.\u00A07 for the diagram of the <em>golden ball</em> mechanism, " +
      "which the youngest daughter threw up on high and caught while playing " +
      "beside the cool fountain in the great dark forest near the old castle.";
    document.getElementById("host")!.append(p);
  });
  await enhance(page, { hyphenate: true });
  const r = await page.evaluate(() => {
    const p = document.getElementById("pnbsp")!;
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    const e = new ClipboardEvent("copy", {
      clipboardData: new DataTransfer(),
      cancelable: true,
    });
    document.dispatchEvent(e);
    sel.removeAllRanges();
    p.remove();
    return {
      prevented: e.defaultPrevented,
      plain: e.clipboardData!.getData("text/plain"),
    };
  });
  expect(r.prevented).toBe(true);
  // The author meant that NBSP ("Fig. 7" must not wrap) — cleanup leaves
  // this paragraph's NBSPs alone rather than guess which ones are ours.
  expect(r.plain).toContain("Fig.\u00A07");
  expect(r.plain).not.toContain("\u2060");
});

test("cleanClipboard: false leaves copies untouched", async ({ page }) => {
  await enhance(page, { hyphenate: true, cleanClipboard: false });
  const r = await page.evaluate(() => {
    const range = document.createRange();
    range.selectNodeContents(document.getElementById("p2")!);
    const sel = getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    const e = new ClipboardEvent("copy", {
      clipboardData: new DataTransfer(),
      cancelable: true,
    });
    document.dispatchEvent(e);
    sel.removeAllRanges();
    return { prevented: e.defaultPrevented };
  });
  expect(r.prevented).toBe(false);
});

// ---------------------------------------------------------------------------
// Clipboard
// ---------------------------------------------------------------------------

test("a copy the page already handled is left alone", async ({ page }) => {
  await enhance(page, { hyphenate: true });
  const r = await page.evaluate(() => {
    const p = document.getElementById("p2")!;
    const own = (e: ClipboardEvent) => {
      e.clipboardData!.setData("text/plain", "CUSTOM");
      e.clipboardData!.setData("text/html", "<b>CUSTOM</b>");
      e.preventDefault();
    };
    document.getElementById("host")!.addEventListener("copy", own);
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    const e = new ClipboardEvent("copy", {
      clipboardData: new DataTransfer(),
      bubbles: true,
      cancelable: true,
    });
    p.dispatchEvent(e);
    sel.removeAllRanges();
    document.getElementById("host")!.removeEventListener("copy", own);
    return {
      plain: e.clipboardData!.getData("text/plain"),
      html: e.clipboardData!.getData("text/html"),
    };
  });
  expect(r.plain).toBe("CUSTOM");
  expect(r.html).toBe("<b>CUSTOM</b>");
});

/**
 * Unmanaged content around #host: a heading before it and, after it, a block
 * holding hidden text, a nested block and a table. That is the structure a
 * plain-text serializer has to get right on its own.
 */
async function surroundHost(page: Page): Promise<void> {
  await page.evaluate(() => {
    const host = document.getElementById("host")!;
    const before = document.createElement("h2");
    before.id = "before-host";
    before.innerHTML = 'Chapter <span style="display:none">SECRET</span>One';
    host.before(before);
    const after = document.createElement("div");
    after.id = "after-host";
    after.innerHTML =
      '<span style="display:none">HIDDEN</span><div>NOSELECT</div>' +
      "<table><tbody><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></tbody></table>";
    host.after(after);
  });
}

/** Copy `range` through a synthetic copy event, as the tests above do. */
function copyRange(range: Range): { prevented: boolean; plain: string; html: string } {
  const sel = getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  const e = new ClipboardEvent("copy", { clipboardData: new DataTransfer(), cancelable: true });
  document.dispatchEvent(e);
  sel.removeAllRanges();
  return {
    prevented: e.defaultPrevented,
    plain: e.clipboardData!.getData("text/plain"),
    html: e.clipboardData!.getData("text/html"),
  };
}

test("plain text copied across managed and unmanaged content matches the native copy", async ({
  page,
}) => {
  await surroundHost(page);
  // The browser's own serialization of the same selections, taken before
  // anything is enhanced.
  const native = await page.evaluate(() => {
    const read = (range: Range) => {
      const sel = getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      const text = sel.toString();
      sel.removeAllRanges();
      return text;
    };
    const after = document.createRange();
    after.setStartBefore(document.getElementById("p2")!);
    after.setEndAfter(document.getElementById("after-host")!);
    const before = document.createRange();
    before.setStartBefore(document.getElementById("before-host")!);
    before.setEndAfter(document.getElementById("p1")!);
    const both = document.createRange();
    both.selectNodeContents(document.getElementById("host")!);
    return { after: read(after), before: read(before), both: read(both) };
  });
  // Guard against a vacuous pass: the native text really has the structure.
  expect(native.after).toContain("NOSELECT\na\tb\nc\td");
  expect(native.after).not.toContain("HIDDEN");
  expect(native.before).not.toContain("SECRET");

  await enhance(page, { hyphenate: true });
  const copied = await page.evaluate((copyRangeSource) => {
    const copy = new Function(`return (${copyRangeSource})`)() as (r: Range) => {
      prevented: boolean;
      plain: string;
    };
    const after = document.createRange();
    after.setStartBefore(document.getElementById("p2")!);
    after.setEndAfter(document.getElementById("after-host")!);
    const before = document.createRange();
    before.setStartBefore(document.getElementById("before-host")!);
    before.setEndAfter(document.getElementById("p1")!);
    const both = document.createRange();
    both.selectNodeContents(document.getElementById("host")!);
    const enhanced = document.querySelectorAll("#host [data-justif]").length;
    return { enhanced, after: copy(after), before: copy(before), both: copy(both) };
  }, copyRange.toString());
  expect(copied.enhanced).toBe(2);
  for (const key of ["after", "before", "both"] as const) {
    expect(copied[key].prevented, key).toBe(true);
    expect(copied[key].plain, key).toBe(native[key]);
  }
});

test("a copy reaching past the managed paragraphs leaves the selection as it was", async ({
  page,
}) => {
  await surroundHost(page);
  await enhance(page, { hyphenate: true });
  const r = await page.evaluate(() => {
    const sel = getSelection()!;
    const heading = document.getElementById("before-host")!.lastChild!;
    const seg = document.querySelector("#p1 .justif-seg")!.firstChild!;
    // Backward: anchored in the paragraph, extended up into the heading.
    sel.setBaseAndExtent(seg, 5, heading, 1);
    const before = [sel.anchorNode, sel.anchorOffset, sel.focusNode, sel.focusOffset];
    const e = new ClipboardEvent("copy", { clipboardData: new DataTransfer(), cancelable: true });
    document.dispatchEvent(e);
    const after = [sel.anchorNode, sel.anchorOffset, sel.focusNode, sel.focusOffset];
    return {
      prevented: e.defaultPrevented,
      plain: e.clipboardData!.getData("text/plain"),
      same: before.every((v, i) => v === after[i]),
    };
  });
  expect(r.prevented).toBe(true);
  expect(r.plain.startsWith("ne\n")).toBe(true);
  expect(r.plain).toContain("In ol");
  expect(r.same).toBe(true);
});

test("copied HTML carries the author's markup, not the layout scaffolding", async ({ page }) => {
  await page.evaluate(() => {
    // Painted, padded inline code opening the first line: its clone carries
    // the protrusion margin that hangs the padding into the margin.
    const p = document.createElement("p");
    p.id = "p-code";
    p.setAttribute("style", "width: 210px; color: rgb(1, 2, 3);");
    p.innerHTML =
      '<code style="background:#eee;padding:0 7px">justify()</code> calls ' +
      '<code style="background:#eee">fetch()</code> and ' +
      '<code style="background:#eee">read()</code> may each return early, so ' +
      'every caller of <code style="background:#eee">open()</code> has to check ' +
      'for <code style="background:#eee">null</code> before it touches ' +
      '<code style="background:#eee">data</code>, and only then hand it on to ' +
      '<code style="background:#eee">write()</code> for the final ' +
      '<code style="background:#eee">flush()</code> of the stream.';
    document.getElementById("host")!.append(p);
  });
  const source = await page.evaluate(() => {
    const html = (id: string, whole: boolean) => {
      const range = document.createRange();
      if (whole) range.selectNode(document.getElementById(id)!);
      else range.selectNodeContents(document.getElementById(id)!);
      const div = document.createElement("div");
      div.append(range.cloneContents());
      return div.innerHTML;
    };
    return {
      p2: html("p2", true),
      code: html("p-code", false),
      chip: html("p-chip", false),
    };
  });
  await enhance(page, { hyphenate: true });
  await page.evaluate(async () => {
    const c = window.__justif.justify(document.querySelectorAll("#obj-host p"), {});
    await c.ready;
  });
  const r = await page.evaluate((copyRangeSource) => {
    const copy = new Function(`return (${copyRangeSource})`)() as (r: Range) => { html: string };
    const html = (id: string, whole: boolean) => {
      const range = document.createRange();
      if (whole) range.selectNode(document.getElementById(id)!);
      else range.selectNodeContents(document.getElementById(id)!);
      return copy(range).html;
    };
    const codeMargins = [...document.querySelectorAll<HTMLElement>("#p-code code")].filter(
      (el) => el.style.marginInlineStart !== "" || el.style.marginInlineEnd !== "",
    ).length;
    return {
      enhanced: ["p2", "p-code", "p-chip"].map((id) =>
        document.getElementById(id)!.hasAttribute("data-justif"),
      ),
      codeMargins,
      p2: html("p2", true),
      code: html("p-code", false),
      chip: html("p-chip", false),
    };
  }, copyRange.toString());
  expect(r.enhanced).toEqual([true, true, true]);
  expect(r.codeMargins, "test precondition: an inline clone carries a margin").toBeGreaterThan(0);
  // Source whitespace is collapsed in the enhanced text; nothing else differs.
  const collapse = (html: string) => html.replace(/\s+/g, " ");
  for (const key of ["p2", "code", "chip"] as const) {
    expect(r[key], key).not.toMatch(
      /justif-|data-justif|word-spacing|letter-spacing|margin|size-adjust/,
    );
    expect(collapse(r[key]), key).toBe(collapse(source[key]));
  }
});

test("dragging a selection carries the cleaned text and leaves other drags alone", async ({
  page,
}) => {
  await enhance(page, { hyphenate: true });
  const r = await page.evaluate(() => {
    const p = document.getElementById("p2")!;
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    // What the engine puts in the drag data store before dragstart: the
    // selection's text.
    const raw = sel.toString();
    // The layout characters that text stands for. DOM truth, not
    // sel.toString(): Firefox's toString folds NBSP to a space, which would
    // make the guard below vacuous there.
    const rendered = range.cloneContents().textContent ?? "";
    const drag = (types: Record<string, string>) => {
      const data = new DataTransfer();
      for (const [type, value] of Object.entries(types)) data.setData(type, value);
      const e = new DragEvent("dragstart", { dataTransfer: data, bubbles: true, cancelable: true });
      p.querySelector(".justif-seg")!.dispatchEvent(e);
      return {
        prevented: e.defaultPrevented,
        plain: data.getData("text/plain"),
        html: data.getData("text/html"),
      };
    };
    const selection = drag({ "text/plain": raw, "text/html": p.innerHTML });
    const url = "https://example.com/";
    const link = drag({ "text/uri-list": url, "text/plain": url });
    sel.removeAllRanges();
    return { rendered, selection, link };
  });
  expect(r.rendered).toMatch(/[ ⁠]/);
  expect(r.selection.prevented).toBe(false);
  expect(r.selection.plain).not.toMatch(/[ ⁠]/);
  expect(r.selection.plain.replace(/\s+/g, " ")).toContain("princess's golden ball");
  expect(r.selection.html).not.toMatch(/justif-seg|⁠/);
  expect(r.selection.html).toContain("<em>");
  expect(r.link.prevented).toBe(false);
  expect(r.link.plain).toBe("https://example.com/");
});
