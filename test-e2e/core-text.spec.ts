// `window.__justif` and `window.__ready` are typed by the global declaration
// in helpers/fixture.ts.
import { expect, type Page, test } from "@playwright/test";
import { openFixture } from "./helpers/fixture.js";

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

const ZW = "\u200B";

/** A URL whose author marked its break points with zero-width spaces, part of
 * it inside a link so one of those points falls on an element boundary. */
const URL_HTML =
  `https://example.com/${ZW}<a href="#">archive/${ZW}2026</a>/${ZW}november/${ZW}` +
  `reports/${ZW}annual_summary.html`;
const URL_TEXT =
  `https://example.com/${ZW}archive/${ZW}2026/${ZW}november/${ZW}` +
  `reports/${ZW}annual_summary.html`;
const PROSE_HTML = `The archive lives at ${URL_HTML} and the editors update it every week, so check it often.`;
const PROSE_TEXT = `The archive lives at ${URL_TEXT} and the editors update it every week, so check it often.`;

interface ReadLine {
  text: string;
  left: number;
  right: number;
}

interface WidthResult {
  width: number;
  contentLeft: number;
  contentRight: number;
  native: ReadLine[];
  justified: ReadLine[];
  hyphens: number;
  /** left(next) - right(previous) around each zero-width space that both
   * renderings set mid-line, justified beside native. */
  midLineGaps: Array<{ justified: number; native: number }>;
  copied: string;
  restored: string;
}

/**
 * Lay the paragraph out natively and justified at each width, reading both
 * back as visual lines of source characters (generated content excluded).
 * Characters without an inked rect (zero-width spaces, collapsed spaces)
 * belong to the line of the character before them.
 */
async function sweep(page: Page, widths: number[], options: object): Promise<WidthResult[]> {
  return page.evaluate(
    async ([html, widthList, opts]) => {
      const readLines = (p: Element) => {
        const lines: Array<{ text: string; left: number; right: number; top: number }> = [];
        const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          const text = node as Text;
          for (let i = 0; i < text.length; i++) {
            const range = document.createRange();
            range.setStart(text, i);
            range.setEnd(text, i + 1);
            const rect = [...range.getClientRects()].find((r) => r.width > 0);
            const last = lines[lines.length - 1];
            if (
              rect === undefined ||
              (last !== undefined && rect.top < last.top + rect.height / 2)
            ) {
              if (last !== undefined) {
                last.text += text.data[i];
                if (rect !== undefined) last.right = Math.max(last.right, rect.right);
              }
              continue;
            }
            lines.push({ text: text.data[i]!, left: rect.left, right: rect.right, top: rect.top });
          }
        }
        return lines.map(({ text, left, right }) => ({ text, left, right }));
      };
      // Per zero-width space, in source order: the distance from the
      // character before it to the one after, or null across a line break.
      const zeroWidthGaps = (p: Element) => {
        const chars: Array<{ ch: string; rect: DOMRect | undefined }> = [];
        const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          const text = node as Text;
          for (let i = 0; i < text.length; i++) {
            const range = document.createRange();
            range.setStart(text, i);
            range.setEnd(text, i + 1);
            chars.push({
              ch: text.data[i]!,
              rect: [...range.getClientRects()].find((r) => r.width > 0),
            });
          }
        }
        const gaps: Array<number | null> = [];
        for (let i = 0; i < chars.length; i++) {
          if (chars[i]!.ch !== "\u200B") continue;
          const before = chars[i - 1]?.rect;
          const after = chars[i + 1]?.rect;
          gaps.push(
            before === undefined ||
              after === undefined ||
              Math.abs(before.top - after.top) > before.height / 2
              ? null
              : after.left - before.right,
          );
        }
        return gaps;
      };
      const host = document.getElementById("host")!;
      const out = [];
      for (const width of widthList as number[]) {
        const native = document.createElement("p");
        native.style.width = `${width}px`;
        native.innerHTML = html as string;
        const p = native.cloneNode(true) as HTMLElement;
        host.replaceChildren(native, p);
        const source = p.textContent!;
        const ctl = window.__justif.justify(p, opts as object);
        await ctl.ready;
        const box = p.getBoundingClientRect();
        const style = getComputedStyle(p);
        const justified = readLines(p);
        const nativeGaps = zeroWidthGaps(native);
        const midLineGaps = zeroWidthGaps(p).flatMap((gap, k) => {
          const nativeGap = nativeGaps[k];
          return gap === null || nativeGap === null || nativeGap === undefined
            ? []
            : [{ justified: gap, native: nativeGap }];
        });
        const range = document.createRange();
        range.selectNodeContents(p);
        const selection = getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        const event = new ClipboardEvent("copy", {
          clipboardData: new DataTransfer(),
          cancelable: true,
        });
        document.dispatchEvent(event);
        const copied = event.defaultPrevented
          ? event.clipboardData!.getData("text/plain")
          : selection.toString();
        selection.removeAllRanges();
        const hyphens = p.querySelectorAll(".justif-hyphen").length;
        ctl.destroy();
        out.push({
          width,
          contentLeft: box.left + parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth),
          contentRight:
            box.right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth),
          native: readLines(native),
          justified,
          hyphens,
          midLineGaps,
          copied,
          restored: p.textContent === source ? source : `changed: ${p.textContent}`,
        });
      }
      host.replaceChildren();
      return out;
    },
    [PROSE_HTML, widths, options] as const,
  );
}

/** Rejoin visual lines into source text: a line that ends just after a
 * zero-width space continues the next with nothing between them, any other
 * boundary stands for one collapsed space. */
function rejoin(lines: ReadLine[]): string {
  let text = "";
  for (const [i, line] of lines.entries()) {
    const trimmed = line.text.replace(/^[ \n\t]+|[ \n\t]+$/g, "");
    if (i > 0 && !text.endsWith(ZW)) text += " ";
    text += trimmed;
  }
  return text;
}

/** How many lines end inside the URL, at one of its zero-width spaces. */
function zeroWidthBreaks(lines: ReadLine[]): number {
  return lines.slice(0, -1).filter((line) => line.text.endsWith(ZW)).length;
}

/** Measures from just wider than the URL's longest unbreakable stretch
 * ("https://example.com/", about 170px) to about twice that. */
const WIDTHS = [190, 205, 220, 235, 250, 265, 280, 295, 310, 325, 340];

test("a URL breaks at its zero-width spaces exactly where the engine may", async ({ page }) => {
  const results = await sweep(page, WIDTHS, {
    protrusion: false,
    hangingPunctuation: "none",
    expansion: false,
    tracking: false,
  });
  let nativeBreaks = 0;
  let justifiedBreaks = 0;
  let midLineGaps = 0;
  for (const r of results) {
    const where = `width ${r.width}`;
    // Every boundary justif chose is a space or a zero-width space: nothing
    // was invented and no character was lost or doubled. The native side is
    // held only to its characters, since an engine may break a URL where it
    // likes (Firefox does after "//").
    expect(rejoin(r.native).replace(/ /g, ""), where).toBe(PROSE_TEXT.replace(/ /g, ""));
    expect(rejoin(r.justified), where).toBe(PROSE_TEXT);
    nativeBreaks += zeroWidthBreaks(r.native);
    justifiedBreaks += zeroWidthBreaks(r.justified);
    expect(r.hyphens, where).toBe(0);
    for (const [i, line] of r.justified.entries()) {
      // No line overflows the measure, and none after a zero-width break
      // opens with a gap.
      expect(line.right, `${where}, line ${i + 1}`).toBeLessThan(r.contentRight + 0.5);
      if (i > 0 && r.justified[i - 1]!.text.endsWith(ZW)) {
        expect(Math.abs(line.left - r.contentLeft), `${where}, line ${i + 1}`).toBeLessThan(0.5);
      }
    }
    // Where a zero-width space is not taken, the characters around it abut
    // exactly as they do natively.
    for (const gap of r.midLineGaps) {
      expect(Math.abs(gap.justified - gap.native), where).toBeLessThan(0.05);
    }
    midLineGaps += r.midLineGaps.length;
    expect(r.copied.replace(/\s+/g, " ").trim(), where).toBe(PROSE_TEXT);
    expect(r.restored, where).toBe(PROSE_TEXT);
  }
  // Both renderings break the URL at its zero-width spaces across the sweep.
  expect(nativeBreaks).toBeGreaterThan(WIDTHS.length / 2);
  expect(justifiedBreaks).toBeGreaterThan(WIDTHS.length / 2);
  expect(midLineGaps).toBeGreaterThan(WIDTHS.length);
});

test("a justified line that breaks at a zero-width space ends flush", async ({ page }) => {
  const results = await sweep(page, WIDTHS, {});
  let flushChecked = 0;
  for (const r of results) {
    const where = `width ${r.width}`;
    expect(rejoin(r.justified), where).toBe(PROSE_TEXT);
    for (const [i, line] of r.justified.slice(0, -1).entries()) {
      // A line without a space has nothing to justify with.
      if (!line.text.endsWith(ZW) || !line.text.trim().includes(" ")) continue;
      expect(Math.abs(line.right - r.contentRight), `${where}, line ${i + 1}`).toBeLessThan(0.5);
      flushChecked++;
    }
    expect(r.copied.replace(/\s+/g, " ").trim(), where).toBe(PROSE_TEXT);
  }
  expect(flushChecked).toBeGreaterThan(0);
});

test("the hyphenator sees each side of a zero-width space as its own word", async ({ page }) => {
  const seen = await page.evaluate(async () => {
    const words: string[] = [];
    const p = document.createElement("p");
    p.style.width = "120px";
    p.textContent = "Consider internationalization\u200Bconsiderations carefully today.";
    document.getElementById("host")!.replaceChildren(p);
    const ctl = window.__justif.justify(p, {
      hyphenate: (word: string) => {
        words.push(word);
        return window.__justif.hyphenateEnUS(word);
      },
    });
    await ctl.ready;
    ctl.destroy();
    p.remove();
    return words;
  });
  expect(seen).toContain("internationalization");
  expect(seen).toContain("considerations");
  for (const word of seen) expect(word).not.toContain(ZW);
});

test("a white-space: nowrap run keeps its zero-width spaces unbroken", async ({ page }) => {
  const out = await page.evaluate(async (zw) => {
    const results: Array<{ width: number; native: number; justified: number }> = [];
    const host = document.getElementById("host")!;
    const html =
      'Words before the address <span style="white-space: nowrap">example.com/' +
      `${zw}very/${zw}long/${zw}path</span> and a good many words after it to wrap.`;
    const lineCount = (p: Element) => {
      const range = document.createRange();
      range.selectNodeContents(p.querySelector("span")!);
      return new Set(
        [...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top)),
      ).size;
    };
    for (const width of [200, 230, 260, 290]) {
      const native = document.createElement("p");
      native.style.width = `${width}px`;
      native.innerHTML = html;
      const p = native.cloneNode(true) as HTMLElement;
      host.replaceChildren(native, p);
      const ctl = window.__justif.justify(p, { protrusion: false, hangingPunctuation: "none" });
      await ctl.ready;
      results.push({ width, native: lineCount(native), justified: lineCount(p) });
      ctl.destroy();
    }
    host.replaceChildren();
    return results;
  }, ZW);
  for (const r of out) {
    expect(r.native, `width ${r.width}`).toBe(1);
    expect(r.justified, `width ${r.width}`).toBe(1);
  }
});
