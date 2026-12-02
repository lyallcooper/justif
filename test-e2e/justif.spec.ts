import { expect, type Page, test } from "@playwright/test";
import { kinsokuNotAtLineEnd, kinsokuNotAtLineStart } from "../src/core/cjk.js";

/** The controller surface these tests drive, mirroring `JustifyController`. */
interface TestController {
  ready: Promise<void>;
  refresh(): void;
  rescan(targets?: Iterable<Element>): readonly HTMLElement[];
  applyLayoutOptions(config: object): void;
  destroy(): void;
  readonly managed: readonly Element[];
}

declare global {
  interface Window {
    __justif: {
      justify: (t: Iterable<Element> | Element, o?: object) => TestController;
      unjustify: (t: Iterable<Element>) => void;
      hyphenateEnUS: (w: string) => string[];
      /** The hanging-punctuation protrusion table object. */
      hangingPunctuation: Readonly<Record<string, unknown>>;
      /** The same characters as the set the table is derived from. */
      hangingCharacters: { readonly start: string; readonly end: string };
      /** Measured protrusion for a font, or undefined when unmeasurable. */
      opticalProtrusion: (spec: {
        family: string;
        style?: string;
        weight?: string;
        variantCaps?: string;
      }) => Record<string, { l?: number; r?: number }> | undefined;
      controller: TestController | null;
    };
    /**
     * Fixture-defined line reader (see fixture.html): reconstructs visual
     * lines from rendered word rects + .justif-hyphen rects. Each line's
     * `texts` are ordered by left position — rect tops carry sub-pixel
     * noise (WebKit reports a line's first word ~0.006px lower than its
     * siblings), so top order is not reading order. `contentRight` is the
     * true content edge (border-box right minus padding/border). Hyphen
     * entries appear in `texts` as "-".
     */
    __justifLines: (root: Element) => {
      contentRight: number;
      lines: Array<{ top: number; left: number; right: number; texts: string[] }>;
    };
    /**
     * Lines of a paragraph containing ATOMIC OBJECTS, read from the rendered
     * segments instead of from word rects (see fixture.html): an object's own
     * text sits at tops of its own, and its box is taller than the text
     * beside it, so the word reader's top clustering stops finding lines.
     */
    __justifObjectLines: (root: Element) => {
      contentRight: number;
      lines: Array<{
        left: number;
        right: number;
        objects: number;
        segments: number;
        /** A segment of this MODEL line started back at the margin: the
         * engine broke where justif did not. */
        fragmented: boolean;
      }>;
      objects: Array<{ width: number; line: number }>;
    };
    __ready: boolean;
    /** Nonstandard find-in-page (all three engines implement it). */
    find(
      needle: string,
      caseSensitive?: boolean,
      backwards?: boolean,
      wrap?: boolean,
    ): boolean;
  }
}

async function openFixture(page: Page): Promise<void> {
  await page.goto("/test-e2e/fixture.html");
  await page.waitForFunction(() => window.__ready === true);
}

async function enhance(page: Page, options: object, selector = "#host p"): Promise<void> {
  await page.evaluate(
    async ([opts, sel]) => {
      const j = window.__justif;
      j.controller?.destroy();
      j.controller = j.justify(document.querySelectorAll(sel as string), {
        ...(opts as object),
        hyphenate: (opts as { hyphenate?: boolean }).hyphenate ? j.hyphenateEnUS : undefined,
        protrusion:
          (opts as { protrusion?: unknown }).protrusion === "hanging"
            ? j.hangingPunctuation
            : (opts as { protrusion?: boolean }).protrusion,
      });
      await j.controller.ready;
    },
    [options, selector] as const,
  );
}

/**
 * Visual lines of the fixture paragraphs, reconstructed on the page by
 * window.__justifLines (defined in fixture.html — see its doc comment for
 * the sub-pixel-top / left-ordering lesson and the content-edge math).
 */
interface LineGeometry {
  paragraph: string;
  contentRight: number;
  lines: Array<{ right: number; text: string; last: boolean }>;
}

async function readGeometry(page: Page): Promise<LineGeometry[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("#host p")].map((p) => {
      const g = window.__justifLines(p);
      return {
        paragraph: p.id,
        contentRight: g.contentRight,
        lines: g.lines.map((l, i) => ({
          right: l.right,
          text: l.texts.join(" "),
          last: i === g.lines.length - 1,
        })),
      };
    }),
  );
}

interface FragmentedGeometry {
  enhanced: boolean;
  rtl: boolean;
  fragments: Array<{ left: number; right: number; width: number }>;
  lines: Array<{
    left: number;
    right: number;
    width: number;
    fragmentLeft: number;
    fragmentRight: number;
  }>;
}

/** Geometry for plain-text multicolumn fixtures (one .justif-seg per line).
 * Match by nearest rectangle in both axes: columns can share line tops,
 * while pagelike fragments can share horizontal coordinates. */
async function readFragmentedGeometry(page: Page, selector: string): Promise<FragmentedGeometry> {
  return page.evaluate((sel) => {
    const p = document.querySelector<HTMLElement>(sel)!;
    const rtl = getComputedStyle(p).direction === "rtl";
    const fragments = [...p.getClientRects()].map((rect) => ({
      left: rect.left,
      right: rect.right,
      width: rect.width,
      top: rect.top,
      bottom: rect.bottom,
    }));
    const lines = [...p.querySelectorAll<HTMLElement>(".justif-seg")].map((line) => {
      const rect = line.getBoundingClientRect();
      const x = rtl ? rect.right : rect.left;
      const y = rect.top + rect.height / 2;
      let fragment = fragments[0]!;
      let bestDistance = Infinity;
      for (const candidate of fragments) {
        const dx =
          x < candidate.left
            ? candidate.left - x
            : x > candidate.right
              ? x - candidate.right
              : 0;
        const dy =
          y < candidate.top
            ? candidate.top - y
            : y > candidate.bottom
              ? y - candidate.bottom
              : 0;
        const distance = dx * dx + dy * dy;
        if (distance < bestDistance) {
          fragment = candidate;
          bestDistance = distance;
        }
      }
      return {
        left: rect.left,
        right: rect.right,
        width: rect.width,
        fragmentLeft: fragment.left,
        fragmentRight: fragment.right,
      };
    });
    return {
      enhanced: p.hasAttribute("data-justif"),
      rtl,
      fragments: fragments.map(({ left, right, width }) => ({ left, right, width })),
      lines,
    };
  }, selector);
}

/**
 * Resolve once `selector`'s subtree has stopped mutating: its innerHTML is
 * unchanged across two samples ~120ms apart. The measured wrap-guarantee
 * corrections queued by resizes or off-screen content land in trailing rAF
 * slices, so "settled" is a fact about the DOM, not a fixed delay. Bounded:
 * proceeds after ~2s even if the DOM never goes quiet — the assertions that
 * follow then judge whatever state it is in.
 */
async function waitForQuiescence(page: Page, selector = "#host"): Promise<void> {
  await page.evaluate(async (sel) => {
    const el = document.querySelector(sel);
    if (el === null) return;
    // Two frames head start: lets already-queued observer/rAF slices begin,
    // so the first sample doesn't read a pre-correction DOM as "settled".
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
    const deadline = performance.now() + 2000;
    let prev = el.innerHTML;
    while (performance.now() < deadline) {
      await new Promise((r) => setTimeout(r, 120));
      const cur = el.innerHTML;
      if (cur === prev) return;
      prev = cur;
    }
  }, selector);
}

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

test("enhances paragraphs into inline nowrap segments", async ({ page }) => {
  await enhance(page, { hyphenate: true });
  const segs = await page.locator(".justif-seg").count();
  expect(segs).toBeGreaterThan(10);
  // Inline flow: no block-level wrappers inside the paragraphs.
  const blocks = await page.evaluate(() =>
    [...document.querySelectorAll("#host p .justif-seg")].filter(
      (el) => getComputedStyle(el).display !== "inline",
    ).length,
  );
  expect(blocks).toBe(0);
});

test("justified lines end flush within 0.5px (no protrusion/expansion)", async ({ page }) => {
  await enhance(page, { hyphenate: true, protrusion: false, hangingPunctuation: "none", expansion: false });
  const paragraphs = await readGeometry(page);
  expect(paragraphs.length).toBe(2);
  for (const para of paragraphs) {
    expect(para.lines.length).toBeGreaterThan(3);
    for (const line of para.lines) {
      if (line.last) continue;
      expect
        .soft(Math.abs(line.right - para.contentRight), `${para.paragraph}: "${line.text.slice(0, 40)}"`)
        .toBeLessThan(0.5);
    }
  }
});

test("equal-width multicolumn fragments are set against their own LTR and RTL edges", async ({
  page,
}) => {
  const originals = await page.evaluate(async () => {
    document.body.innerHTML = `
      <style>
        .columns {
          width: 761px;
          height: 264px;
          column-count: 3;
          column-gap: 23px;
          column-fill: auto;
          margin-bottom: 24px;
        }
        .columns p {
          margin: 0;
          padding: 0;
          border: 0;
          font: 17px/24px Georgia, serif;
          text-align: justify;
        }
      </style>
      <div class="columns"><p id="columns-ltr"></p></div>
      <div class="columns" dir="rtl"><p id="columns-rtl"></p></div>
    `;
    const ltr = document.getElementById("columns-ltr")!;
    const rtl = document.getElementById("columns-rtl")!;
    ltr.textContent = (
      "In olden times when wishing still helped one, there lived a king whose daughters " +
      "were all beautiful, and the youngest was so beautiful that the sun itself was " +
      "astonished whenever it shone in her face. "
    ).repeat(8);
    rtl.textContent = (
      "בראשית ברא אלהים את השמים ואת הארץ, והארץ היתה תהו ובהו וחשך על פני תהום. " +
      "ויאמר אלהים יהי אור ויהי אור, וירא אלהים את האור כי טוב ויבדל בין האור ובין החשך. "
    ).repeat(10);
    const html = [ltr.innerHTML, rtl.innerHTML];
    window.__justif.controller = window.__justif.justify([ltr, rtl], {
      expansion: false,
      tracking: false,
      protrusion: false,
      hangingPunctuation: "none",
      lastLineMinWidth: 0,
      observeResize: false,
    });
    await window.__justif.controller.ready;
    return html;
  });
  await waitForQuiescence(page, "body");

  const geometries = await Promise.all([
    readFragmentedGeometry(page, "#columns-ltr"),
    readFragmentedGeometry(page, "#columns-rtl"),
  ]);
  for (const geometry of geometries) {
    expect(geometry.enhanced).toBe(true);
    expect(geometry.fragments.length).toBeGreaterThanOrEqual(3);
    expect(geometry.lines.length).toBeGreaterThan(20);
    const firstWidth = geometry.fragments[0]!.width;
    expect(firstWidth % 1).not.toBe(0); // fractional column measure
    for (const fragment of geometry.fragments) {
      expect(Math.abs(fragment.width - firstWidth)).toBeLessThan(0.05);
    }
    for (const [index, line] of geometry.lines.entries()) {
      expect(line.width).toBeLessThan(firstWidth + 0.5);
      if (index === geometry.lines.length - 1) continue;
      const edgeError = geometry.rtl
        ? Math.abs(line.left - line.fragmentLeft)
        : Math.abs(line.right - line.fragmentRight);
      expect.soft(edgeError, `line ${index + 1} fragment edge`).toBeLessThan(0.5);
    }
  }

  const restored = await page.evaluate(() => {
    window.__justif.controller!.destroy();
    return [
      document.getElementById("columns-ltr")!.innerHTML,
      document.getElementById("columns-rtl")!.innerHTML,
    ];
  });
  expect(restored).toEqual(originals);
});

test("column migration needs no re-layout, while a column-width resize does", async ({ page }) => {
  const original = await page.evaluate(async () => {
    document.body.innerHTML = `
      <style>
        #migration-columns {
          width: 760px;
          height: 300px;
          column-count: 2;
          column-gap: 48px;
          column-fill: auto;
        }
        #migration-target {
          margin: 0;
          padding: 0;
          border: 0;
          font: 17px/24px Georgia, serif;
          text-align: justify;
        }
      </style>
      <div id="migration-columns">
        <div id="migration-lead"></div>
        <p id="migration-target"></p>
      </div>
    `;
    const p = document.getElementById("migration-target")!;
    p.textContent = (
      "In olden times when wishing still helped one, there lived a king whose daughters " +
      "were all beautiful, and the youngest was so beautiful that the sun itself was " +
      "astonished whenever it shone in her face. "
    ).repeat(3);
    const html = p.innerHTML;
    p.dataset.relayouts = "0";
    window.__justif.controller = window.__justif.justify(p, {
      expansion: false,
      tracking: false,
      protrusion: false,
      hangingPunctuation: "none",
      lastLineMinWidth: 0,
      onRelayout: (paragraph: HTMLElement) => {
        paragraph.dataset.relayouts = String(Number(paragraph.dataset.relayouts) + 1);
      },
    });
    await window.__justif.controller.ready;
    return html;
  });
  await waitForQuiescence(page, "#migration-target");

  const initial = await readFragmentedGeometry(page, "#migration-target");
  expect(initial.fragments).toHaveLength(2);
  expect(initial.enhanced).toBe(true);
  const initialFirstFragmentLines = initial.lines.filter(
    (line) => Math.abs(line.fragmentLeft - initial.fragments[0]!.left) < 0.05,
  ).length;

  await page.evaluate(async () => {
    document.getElementById("migration-lead")!.style.height = "120px";
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
  const migrated = await readFragmentedGeometry(page, "#migration-target");
  expect(migrated.fragments).toHaveLength(2);
  const migratedFirstFragmentLines = migrated.lines.filter(
    (line) => Math.abs(line.fragmentLeft - migrated.fragments[0]!.left) < 0.05,
  ).length;
  expect(migratedFirstFragmentLines).toBeLessThan(initialFirstFragmentLines);
  expect(await page.locator("#migration-target").getAttribute("data-relayouts")).toBe("1");
  for (const [index, line] of migrated.lines.entries()) {
    if (index === migrated.lines.length - 1) continue;
    expect(Math.abs(line.right - line.fragmentRight)).toBeLessThan(0.5);
  }

  await page.evaluate(() => {
    document.getElementById("migration-columns")!.style.width = "680px";
  });
  await page.waitForFunction(
    () =>
      document.getElementById("migration-target")!.getClientRects()[0]!.width < 330 &&
      Number(document.getElementById("migration-target")!.dataset.relayouts) > 1,
  );
  await waitForQuiescence(page, "#migration-target");
  await page.evaluate(() => window.__justif.controller!.refresh());
  await waitForQuiescence(page, "#migration-target");

  const resized = await readFragmentedGeometry(page, "#migration-target");
  expect(resized.fragments[0]!.width).toBeCloseTo(316, 1);
  for (const [index, line] of resized.lines.entries()) {
    if (index === resized.lines.length - 1) continue;
    expect(Math.abs(line.right - line.fragmentRight)).toBeLessThan(0.5);
  }

  const restored = await page.evaluate(() => {
    const p = document.getElementById("migration-target")!;
    window.__justif.controller!.destroy();
    return { html: p.innerHTML, enhanced: p.hasAttribute("data-justif") };
  });
  expect(restored.html).toBe(original);
  expect(restored.enhanced).toBe(false);
});

test("unequal fragments and fragmented drop caps stay native", async ({ page }) => {
  const result = await page.evaluate(async () => {
    document.body.innerHTML = `
      <style>
        #fallback-columns {
          width: 760px;
          height: 240px;
          column-count: 2;
          column-gap: 48px;
          column-fill: auto;
        }
        #fallback-columns p, #unequal-fragments {
          width: auto;
          margin: 0;
          padding: 0;
          border: 0;
          font: 17px/24px Georgia, serif;
          text-align: justify;
        }
        #fragmented-dropcap::first-letter {
          float: left;
          padding-right: 6px;
          font-size: 70px;
          line-height: 0.8;
        }
      </style>
      <div id="fallback-columns"><p id="fragmented-dropcap"></p></div>
      <p id="unequal-fragments"></p>
    `;
    const dropcap = document.getElementById("fragmented-dropcap")!;
    const unequal = document.getElementById("unequal-fragments")!;
    const prose =
      "Among the numerous advantages promised by a well constructed Union, none deserves " +
      "to be more accurately developed than its tendency to break and control the violence " +
      "of faction. ";
    dropcap.textContent = prose.repeat(5);
    unequal.textContent = prose;
    unequal.style.width = "356px";
    const nativeRects = unequal.getClientRects.bind(unequal);
    const first = nativeRects()[0]!;
    Object.defineProperty(unequal, "getClientRects", {
      configurable: true,
      value: () => [
        new DOMRect(first.x, first.y, 356, first.height),
        new DOMRect(first.x + 404, first.y, 320, first.height),
      ],
    });
    const originals = [dropcap.innerHTML, unequal.innerHTML];
    const skips = new Map<HTMLElement, string>();
    const ctl = window.__justif.justify([dropcap, unequal], {
      onSkip: (paragraph: HTMLElement, reason: string) => skips.set(paragraph, reason),
    });
    await ctl.ready;
    const output = {
      dropcapFragments: dropcap.getClientRects().length,
      dropcapEnhanced: dropcap.hasAttribute("data-justif"),
      dropcapReason: skips.get(dropcap),
      unequalEnhanced: unequal.hasAttribute("data-justif"),
      unequalReason: skips.get(unequal),
      unchanged: dropcap.innerHTML === originals[0] && unequal.innerHTML === originals[1],
    };
    ctl.destroy();
    return output;
  });

  expect(result.dropcapFragments).toBeGreaterThan(1);
  expect(result.dropcapEnhanced).toBe(false);
  expect(result.dropcapReason).toContain("fragmented");
  expect(result.dropcapReason).toContain("first-letter");
  expect(result.unequalEnhanced).toBe(false);
  expect(result.unequalReason).toContain("unequal widths");
  expect(result.unchanged).toBe(true);
});

test("floated ::first-letter drop caps use the remaining width on every intruded line", async ({
  page,
}) => {
  const original = await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = `
      #dropcap-fixture,
      #dropcap-control,
      #dropcap-punctuation {
        width: 356px;
        margin: 0;
        font: 17.6px/24.3px Georgia, serif;
        text-align: justify;
      }
      #dropcap-fixture::first-letter,
      #dropcap-punctuation::first-letter {
        float: left;
        padding-right: 6px;
        font-size: 70px;
        line-height: 0.8;
      }
    `;
    document.head.append(style);

    const p = document.createElement("p");
    p.id = "dropcap-fixture";
    p.textContent =
      "Among the numerous advantages promised by a well constructed Union, " +
      "none deserves to be more accurately developed than its tendency to " +
      "break and control the violence of faction.";
    const control = document.createElement("p");
    control.id = "dropcap-control";
    control.textContent = p.textContent;
    const punctuation = document.createElement("p");
    punctuation.id = "dropcap-punctuation";
    punctuation.textContent =
      "Among the numerous advantages promised by a well constructed Union, " +
      "extraordinarily careful setting keeps punctuation in the margin.";
    const text = p.textContent;
    const punctuationText = punctuation.firstChild as Text;
    const commaAt = punctuationText.data.indexOf("Union,") + "Union".length;
    const nativeBeforeComma = document.createRange();
    nativeBeforeComma.setStart(punctuationText, commaAt - 1);
    nativeBeforeComma.setEnd(punctuationText, commaAt);
    const nativeComma = document.createRange();
    nativeComma.setStart(punctuationText, commaAt);
    nativeComma.setEnd(punctuationText, commaAt + 1);
    const nativeCommaGap =
      nativeComma.getBoundingClientRect().left - nativeBeforeComma.getBoundingClientRect().right;
    document.getElementById("host")!.replaceChildren(p, control, punctuation);
    const before = [p.outerHTML, control.outerHTML, punctuation.outerHTML];
    const box = p.getBoundingClientRect();
    const range = document.createRange();
    range.setStart(p.firstChild!, 1);
    range.setEnd(p.firstChild!, p.firstChild!.textContent!.length);
    const nativeLines: Array<{ top: number; left: number }> = [];
    for (const rect of range.getClientRects()) {
      let line = nativeLines.find((candidate) => Math.abs(candidate.top - rect.top) < 10);
      if (line === undefined) {
        line = { top: rect.top, left: rect.left };
        nativeLines.push(line);
      } else {
        line.left = Math.min(line.left, rect.left);
      }
    }
    nativeLines.sort((a, b) => a.top - b.top);
    let nativeIntruded = 0;
    for (const line of nativeLines) {
      if (line.left > box.left + 40) nativeIntruded++;
      else break;
    }
    window.__justif.controller = window.__justif.justify([p, control, punctuation], {
      onSkip: (_paragraph: HTMLElement, reason: string) => {
        p.dataset.skipReason = reason;
      },
    });
    return { html: before, text, nativeIntruded, nativeCommaGap };
  });
  await page.evaluate(() => window.__justif.controller!.ready);
  await waitForQuiescence(page, "#dropcap-fixture");

  const result = await page.evaluate(() => {
    const p = document.getElementById("dropcap-fixture")!;
    const control = document.getElementById("dropcap-control")!;
    const punctuation = document.getElementById("dropcap-punctuation")!;
    const box = p.getBoundingClientRect();
    const controlBox = control.getBoundingClientRect();
    const lines = [...p.querySelectorAll<HTMLElement>(":scope > .justif-seg")].map((segment) => {
      const rect = segment.getBoundingClientRect();
      return { left: rect.left, right: rect.right, text: segment.textContent };
    });
    const commaAt = punctuation.textContent!.indexOf("Union,") + "Union".length;
    const textNodes: Text[] = [];
    const walker = document.createTreeWalker(punctuation, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      textNodes.push(node as Text);
    }
    const pointAt = (offset: number): { node: Text; offset: number } => {
      let seen = 0;
      for (const node of textNodes) {
        if (offset <= seen + node.data.length) return { node, offset: offset - seen };
        seen += node.data.length;
      }
      const node = textNodes[textNodes.length - 1]!;
      return { node, offset: node.data.length };
    };
    const beforeStart = pointAt(commaAt - 1);
    const commaStart = pointAt(commaAt);
    const commaEnd = pointAt(commaAt + 1);
    const beforeComma = document.createRange();
    beforeComma.setStart(beforeStart.node, beforeStart.offset);
    beforeComma.setEnd(commaStart.node, commaStart.offset);
    const comma = document.createRange();
    comma.setStart(commaStart.node, commaStart.offset);
    comma.setEnd(commaEnd.node, commaEnd.offset);
    const beforeCommaRect = beforeComma.getBoundingClientRect();
    const commaRect = comma.getBoundingClientRect();
    const hangingEnd = [...punctuation.querySelectorAll<HTMLElement>(".justif-hanging-end")].find(
      (el) => el.textContent === ",",
    ) ?? null;
    const physicalHang =
      hangingEnd === null
        ? 0
        : (parseFloat(getComputedStyle(hangingEnd.parentElement!).letterSpacing) || 0) -
          (parseFloat(getComputedStyle(hangingEnd).letterSpacing) || 0);
    return {
      enhanced: p.hasAttribute("data-justif"),
      skipReason: p.dataset.skipReason,
      text: p.textContent,
      floatedText: p.querySelector(".justif-float-source")?.textContent,
      hangingCommaRight: commaRect.right + physicalHang,
      commaGap: commaRect.left - beforeCommaRect.right,
      physicalHang,
      punctuationRight: punctuation.getBoundingClientRect().right,
      left: box.left,
      right: box.right,
      lines,
      control: {
        right: controlBox.right,
        lines: [...control.querySelectorAll<HTMLElement>(":scope > .justif-seg")].map(
          (segment) => ({
            right: segment.getBoundingClientRect().right,
            text: segment.textContent,
            allowance: Math.max(0, -(parseFloat(segment.style.marginInlineEnd) || 0)),
          }),
        ),
      },
    };
  });

  expect(result.enhanced).toBe(true);
  expect(result.skipReason).toBeUndefined();
  expect(result.text).toBe(original.text);
  // The floated source stays outside the nowrap measurement span and is a
  // real float, avoiding engine-specific ::first-letter line-box behavior.
  expect(result.floatedText).toBe("A");
  expect(result.physicalHang).toBeGreaterThan(0.5);
  expect(result.hangingCommaRight).toBeGreaterThan(result.punctuationRight + 0.5);
  // Splitting the final grapheme into its own CSS spacing unit can change a
  // sub-pixel boundary rect, but must not introduce a visible hanging gap.
  expect(Math.abs(result.commaGap - original.nativeCommaGap)).toBeLessThan(1.1);
  expect(result.lines.length).toBeGreaterThan(3);
  // Engines differ in the exact first-letter line box (Firefox overlaps two
  // lines here; Chromium/WebKit overlap three). Every line the native float
  // intrudes must stay beside it and set flush to the ordinary right edge.
  expect(original.nativeIntruded).toBeGreaterThanOrEqual(2);
  for (const [i, line] of result.lines.slice(0, original.nativeIntruded).entries()) {
    expect.soft(line.left, `intruded line ${i + 1} starts beside the float`).toBeGreaterThan(
      result.left + 40,
    );
    expect.soft(line.right, `intruded line ${i + 1} does not overflow`).toBeLessThanOrEqual(
      result.right + 0.5,
    );
    expect.soft(result.right - line.right, `intruded line ${i + 1} remains justified`).toBeLessThan(
      2,
    );
  }
  expect(result.lines[original.nativeIntruded]!.left).toBeLessThan(result.left + 1);
  for (const line of result.control.lines.slice(0, -1)) {
    const expectedRight = result.control.right + line.allowance;
    expect
      .soft(line.right - expectedRight, `control line "${line.text}" has no false overflow`)
      .toBeLessThanOrEqual(0.75);
    expect
      .soft(expectedRight - line.right, `control line "${line.text}" remains set flush`)
      .toBeLessThanOrEqual(0.75);
  }

  await page.evaluate(() => {
    document.getElementById("dropcap-fixture")!.style.width = "300px";
  });
  await waitForQuiescence(page, "#dropcap-fixture");
  const resized = await page.evaluate(() => {
    const p = document.getElementById("dropcap-fixture")!;
    const box = p.getBoundingClientRect();
    return {
      left: box.left,
      right: box.right,
      lines: [...p.querySelectorAll<HTMLElement>(":scope > .justif-seg")].map((segment) => {
        const rect = segment.getBoundingClientRect();
        return { left: rect.left, right: rect.right };
      }),
    };
  });
  for (const [i, line] of resized.lines.slice(0, original.nativeIntruded).entries()) {
    expect.soft(line.left, `resized intruded line ${i + 1} starts beside the float`).toBeGreaterThan(
      resized.left + 40,
    );
    expect.soft(line.right, `resized intruded line ${i + 1} does not overflow`).toBeLessThanOrEqual(
      resized.right + 0.5,
    );
  }
  expect(resized.lines[original.nativeIntruded]!.left).toBeLessThan(resized.left + 1);

  const restored = await page.evaluate(() => {
    document.getElementById("dropcap-fixture")!.style.width = "";
    window.__justif.controller!.destroy();
    return [
      document.getElementById("dropcap-fixture")!.outerHTML,
      document.getElementById("dropcap-control")!.outerHTML,
      document.getElementById("dropcap-punctuation")!.outerHTML,
    ];
  });
  expect(restored).toEqual(original.html);
});

test("a line-end glyph hung beside a float keeps its kern with the glyph before it", async ({
  page,
}) => {
  // Beside a float the closing cluster's hang comes out of its own letter
  // advance, which puts it in a span of its own — a shaping boundary that
  // drops the pair kern between it and the glyph before it unless the writer
  // puts that kern back. Junicode kerns period + right double quote by
  // −94/1000 em, so every line ending here has ~2.3px riding on it, and the
  // text ends every word with that pair so the break the engine picks cannot
  // avoid it.
  const original = await page.evaluate(async () => {
    await document.fonts.load('24px "Junicode"');
    const style = document.createElement("style");
    style.textContent = `
      /* Outweigh the fixture's own '#host p' font declarations. */
      #host p#kern-hang,
      #host p#kern-native {
        width: 300px;
        margin: 0;
        font: 24px/1.3 "Junicode";
        text-align: justify;
      }
      #host p#kern-hang::first-letter {
        float: left;
        padding-right: 6px;
        font-size: 76px;
        line-height: 0.8;
      }
    `;
    document.head.append(style);
    const text = ("Rooms.” ".repeat(12) + "Rooms.”").trim();
    const p = document.createElement("p");
    p.id = "kern-hang";
    p.textContent = text;
    const native = document.createElement("p");
    native.id = "kern-native";
    native.textContent = text;
    document.getElementById("host")!.replaceChildren(p, native);

    // Where the browser paints the quote relative to the stop it follows,
    // with the pair in one shaping run: the offset justif must reproduce.
    const source = native.firstChild as Text;
    const stopAt = source.data.indexOf(".”");
    const offsetOf = (node: Text, at: number): number => {
      const stop = document.createRange();
      stop.setStart(node, at);
      stop.setEnd(node, at + 1);
      const quote = document.createRange();
      quote.setStart(node, at + 1);
      quote.setEnd(node, at + 2);
      return quote.getBoundingClientRect().left - stop.getBoundingClientRect().left;
    };
    const nativeOffset = offsetOf(source, stopAt);
    // The same offset from the shaper directly: the stop's advance with the
    // pair kern applied. Exact in every engine, which the rects above are not
    // — WebKit rounds an unstyled paragraph's range rects to whole pixels.
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = getComputedStyle(native).font;
    const nativeKern =
      ctx.measureText(".”").width - ctx.measureText(".").width - ctx.measureText("”").width;
    // Tracking and expansion would scale the pair by a per-line percentage
    // and blur the comparison; the kern is what this test is about.
    window.__justif.controller = window.__justif.justify([p], {
      expansion: false,
      tracking: false,
    });
    return { text, nativeOffset, nativeKern };
  });
  await page.evaluate(() => window.__justif.controller!.ready);
  await waitForQuiescence(page, "#kern-hang");

  const result = await page.evaluate(() => {
    const p = document.getElementById("kern-hang")!;
    const carriers = [...p.querySelectorAll<HTMLElement>(".justif-hanging-end")];
    return {
      text: p.textContent,
      offsets: carriers.map((carrier) => {
        const stop = document.createRange();
        // The carrier holds the quote; the stop is the last character of the
        // text node the writer left in front of it.
        const prev = carrier.previousSibling as Text;
        stop.setStart(prev, prev.data.length - 1);
        stop.setEnd(prev, prev.data.length);
        const quote = document.createRange();
        quote.selectNodeContents(carrier);
        return {
          carrier: carrier.textContent,
          stop: prev.data.slice(-1),
          offset: quote.getBoundingClientRect().left - stop.getBoundingClientRect().left,
          kerning: getComputedStyle(carrier).fontKerning,
          margin: parseFloat(carrier.style.marginInlineStart) || 0,
        };
      }),
    };
  });

  expect(result.text).toBe(original.text);
  // Every intruded line ends in the pair, and the drop cap intrudes on at
  // least two of them in every engine.
  expect(result.offsets.length).toBeGreaterThanOrEqual(2);
  for (const [i, seen] of result.offsets.entries()) {
    expect.soft(seen.carrier, `carrier ${i + 1} is the quote`).toBe("”");
    expect.soft(seen.stop, `carrier ${i + 1} follows the stop`).toBe(".");
    // The compensation is only sound because the boundary drops the kern in
    // every engine, which is what the carrier's own font-kerning guarantees.
    expect.soft(seen.kerning, `carrier ${i + 1} shapes without pair kerning`).toBe("none");
    expect
      .soft(
        Math.abs(seen.margin - original.nativeKern),
        `carrier ${i + 1} carries the pair's own kern (${seen.margin} vs ${original.nativeKern})`,
      )
      .toBeLessThan(0.06);
    // And lands where the browser paints it. Loose enough for WebKit's
    // whole-pixel native rects; the uncompensated carrier sits ~2.3px out.
    expect
      .soft(
        Math.abs(seen.offset - original.nativeOffset),
        `carrier ${i + 1} sits where the browser puts it (${seen.offset} vs ${original.nativeOffset})`,
      )
      .toBeLessThan(1);
  }

  const restored = await page.evaluate(() => {
    window.__justif.controller!.destroy();
    return document.getElementById("kern-hang")!.textContent;
  });
  expect(restored).toBe(original.text);
});

test("one leading floated element is cloned opaquely and narrows overlapping lines", async ({
  page,
}) => {
  const original = await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = `
      #leading-element-float {
        --float-height: 76px;
        width: 356px;
        margin: 0;
        font: 17.6px/24px Georgia, serif;
        text-align: justify;
      }
      #leading-element-float > .marker {
        float: left;
        box-sizing: border-box;
        width: 25%;
        height: var(--float-height);
        margin-right: 8px;
        padding: 4px;
        background: #ddd;
      }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "leading-element-float";
    p.innerHTML = ` \n<!--leading--><span class="marker" id="opaque-marker"><strong>Art&nbsp;</strong><svg width="12" height="12" aria-label="ornament"><circle cx="6" cy="6" r="5"></circle></svg></span>Among the numerous advantages promised by a well constructed Union, none deserves to be more accurately developed than its tendency to break and control the violence of faction. The careful setting of every line makes the relationship visible.`;
    document.getElementById("host")!.replaceChildren(p);
    const source = p.querySelector(".marker")!;
    (window as unknown as { __leadingFloatSource: Element }).__leadingFloatSource = source;
    const html = p.innerHTML;
    const text = p.textContent;
    window.__justif.controller = window.__justif.justify([p], {
      onSkip: (_paragraph: HTMLElement, reason: string) => {
        p.dataset.skipReason = reason;
      },
    });
    return { html, text, sourceWasConnected: source.isConnected };
  });
  await page.evaluate(() => window.__justif.controller!.ready);
  await waitForQuiescence(page, "#leading-element-float");

  const before = await page.evaluate(() => {
    const p = document.getElementById("leading-element-float")!;
    const marker = p.querySelector<HTMLElement>(":scope > .marker")!;
    const box = p.getBoundingClientRect();
    const lines = [...p.querySelectorAll<HTMLElement>(":scope > .justif-seg")].map((el) => {
      const rect = el.getBoundingClientRect();
      return { left: rect.left, right: rect.right };
    });
    return {
      enhanced: p.hasAttribute("data-justif"),
      skipReason: p.dataset.skipReason,
      dropcap: p.hasAttribute("data-justif-dropcap"),
      text: p.textContent,
      firstNodeText: p.firstChild?.nodeValue,
      comment: p.childNodes[1]?.nodeType,
      markerWidth: marker.getBoundingClientRect().width,
      markerHtml: marker.innerHTML,
      left: box.left,
      right: box.right,
      lines,
    };
  });
  expect(original.sourceWasConnected).toBe(false);
  expect(before.skipReason).toBeUndefined();
  expect(before.enhanced).toBe(true);
  expect(before.dropcap).toBe(false);
  expect(before.text).toBe(original.text);
  expect(before.firstNodeText).toBe(" \n");
  expect(before.comment).toBe(8);
  expect(before.markerHtml).toContain("<strong>Art&nbsp;</strong>");
  expect(before.markerHtml).toContain("<svg");
  expect(before.lines.length).toBeGreaterThan(4);
  expect(before.lines[0]!.left).toBeGreaterThan(before.left + before.markerWidth * 0.8);
  expect(before.lines[1]!.left).toBeGreaterThan(before.left + before.markerWidth * 0.8);
  expect(before.lines[4]!.left).toBeLessThan(before.left + 1);
  for (const line of before.lines.slice(0, -1)) {
    expect(line.right).toBeLessThanOrEqual(before.right + 1);
  }
  const copied = await page.evaluate(() => {
    const p = document.getElementById("leading-element-float")!;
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
    selection.removeAllRanges();
    return event.clipboardData!.getData("text/plain");
  });
  expect(copied).toContain("Art\u00A0");
  expect(copied).toContain("Among the numerous advantages");

  await page.evaluate(() => {
    const p = document.getElementById("leading-element-float")!;
    p.style.setProperty("--float-height", "124px");
    p.style.width = "300px";
  });
  await waitForQuiescence(page, "#leading-element-float");
  const resized = await page.evaluate(() => {
    const p = document.getElementById("leading-element-float")!;
    const marker = p.querySelector<HTMLElement>(":scope > .marker")!;
    const left = p.getBoundingClientRect().left;
    return {
      markerWidth: marker.getBoundingClientRect().width,
      intruded: [...p.querySelectorAll<HTMLElement>(":scope > .justif-seg")].filter(
        (el) => el.getBoundingClientRect().left > left + 20,
      ).length,
    };
  });
  expect(resized.markerWidth).toBeLessThan(before.markerWidth);
  expect(resized.intruded).toBeGreaterThanOrEqual(5);

  const rescanned = await page.evaluate(() => {
    const p = document.getElementById("leading-element-float")!;
    const source = (window as unknown as { __leadingFloatSource: Element }).__leadingFloatSource;
    source.setAttribute("data-author-state", "updated");
    const changed = window.__justif.controller!.rescan([p]);
    const clonedState = p
      .querySelector(":scope > .marker")
      ?.getAttribute("data-author-state");
    source.removeAttribute("data-author-state");
    const reverted = window.__justif.controller!.rescan([p]);
    return {
      changed: changed.length,
      clonedState,
      reverted: reverted.length,
    };
  });
  expect(rescanned).toEqual({ changed: 1, clonedState: "updated", reverted: 1 });

  const restored = await page.evaluate(() => {
    const p = document.getElementById("leading-element-float")!;
    window.__justif.controller!.destroy();
    return p.innerHTML;
  });
  expect(restored).toBe(original.html);
});

test("lines stay beside the float as the band moves under them", async ({ page }) => {
  await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = `
      #float-band {
        --float-width: 108px;
        width: 574px;
        margin: 0;
        font: 18.66px/27px Georgia, serif;
        text-align: justify;
      }
      #float-band > .initial {
        float: left;
        width: var(--float-width);
        height: 104px;
        background: #ddd;
      }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "float-band";
    p.innerHTML =
      '<span class="initial"></span>The extraordinarily complicated development of ' +
      "unquestionably international typographical conventions demonstrates considerable " +
      "responsibility throughout contemporary civilization, and the compositor who sets " +
      "them must reckon with the measure before anything else at all. Every line that " +
      "stands beside a floated initial answers to a narrower column than the lines below.";
    document.getElementById("host")!.replaceChildren(p);
    // Resize observation off, so the sweep below moves the band WITHOUT
    // rebuilding the model: what is under test is whether the engine keeps
    // the lines justif already set beside the float there. A live page
    // reaches the same state whenever the band changes ahead of the model —
    // a deferred re-justify, a parked correction, a float that resizes with
    // a webfont — and once a line drops it stays down, since its measured
    // correction then finds a line already the width its narrow band asked
    // for.
    window.__justif.controller = window.__justif.justify([p], { observeResize: false });
  });
  await page.evaluate(() => window.__justif.controller!.ready);
  await waitForQuiescence(page, "#float-band");

  const sweep = await page.evaluate(() => {
    const p = document.getElementById("float-band")!;
    const besideCount = (): number => {
      const left = p.getBoundingClientRect().left;
      return [...p.querySelectorAll<HTMLElement>(":scope > .justif-seg")].filter(
        (el) => el.getBoundingClientRect().left > left + 20,
      ).length;
    };
    const baseline = besideCount();
    const dropped: Array<{ width: number; beside: number }> = [];
    // Only ever WIDENS the band: every line that fit at the justified width
    // must still fit in more room, so any shortfall is the engine refusing
    // one. The range covers slack from the safety pad out past one space
    // advance, where the refusal window sits.
    for (let step = 1; step <= 72; step++) {
      const width = 108 - step / 16;
      p.style.setProperty("--float-width", `${width}px`);
      const beside = besideCount();
      if (beside < baseline) dropped.push({ width, beside });
    }
    p.style.removeProperty("--float-width");
    return { baseline, dropped };
  });

  expect(sweep.baseline).toBeGreaterThanOrEqual(3);
  expect(sweep.dropped).toEqual([]);

  await page.evaluate(() => window.__justif.controller!.destroy());
});

test("a hidden and re-shown leading float keeps its justified rendering", async ({ page }) => {
  await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = `
      #hidden-float-panel { width: 340px; }
      #hidden-float {
        margin: 0;
        font: 17px/24px Georgia, serif;
        text-align: justify;
      }
      #hidden-float > .marker { float: left; width: 76px; height: 72px; margin-right: 8px; }
    `;
    document.head.append(style);
    const panel = document.createElement("div");
    panel.id = "hidden-float-panel";
    const p = document.createElement("p");
    p.id = "hidden-float";
    // No width or height on the <img> itself: its computed values go back to
    // `auto` the moment the panel stops being rendered, which is what the
    // resize notification would otherwise try to measure a float from.
    p.innerHTML = `<img class="marker" alt="" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='76' height='72'%3E%3C/svg%3E">Among the numerous advantages promised by a well constructed Union, none deserves to be more accurately developed than its tendency to break and control the violence of faction. The careful setting of every line makes the relationship visible.`;
    panel.append(p);
    document.getElementById("host")!.replaceChildren(panel);
    window.__justif.controller = window.__justif.justify([p], {
      onSkip: (_paragraph: HTMLElement, reason: string) => {
        p.dataset.skipReason = reason;
      },
    });
  });
  await page.evaluate(() => window.__justif.controller!.ready);
  await waitForQuiescence(page, "#hidden-float");

  const read = () =>
    page.evaluate(() => {
      const p = document.getElementById("hidden-float")!;
      const left = p.getBoundingClientRect().left;
      return {
        enhanced: p.hasAttribute("data-justif"),
        skipReason: p.dataset.skipReason,
        segments: p.querySelectorAll(":scope > .justif-seg").length,
        intruded: [...p.querySelectorAll<HTMLElement>(":scope > .justif-seg")].filter(
          (el) => el.getBoundingClientRect().left > left + 20,
        ).length,
      };
    });

  const before = await read();
  expect(before.skipReason).toBeUndefined();
  expect(before.enhanced).toBe(true);
  expect(before.segments).toBeGreaterThan(4);
  expect(before.intruded).toBeGreaterThanOrEqual(2);

  // Hiding an ancestor gives the float no box at all: the observer must sit
  // that notification out rather than tear the enhancement down, or showing
  // the panel again would leave the paragraph natively rendered for good
  // (the recovery notification carries the geometry already on record, so
  // nothing would re-queue it).
  await page.evaluate(async () => {
    document.getElementById("hidden-float-panel")!.style.display = "none";
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
    await new Promise((r) => setTimeout(r, 120));
    document.getElementById("hidden-float-panel")!.style.display = "";
  });
  await waitForQuiescence(page, "#hidden-float");

  const after = await read();
  expect(after.skipReason).toBeUndefined();
  expect(after.enhanced).toBe(true);
  expect(after.segments).toBe(before.segments);
  expect(after.intruded).toBe(before.intruded);
});

test("right and logical leading floats exclude the correct physical edge", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      .sided-element-float { width: 340px; margin: 0; font: 17px/24px Georgia, serif; text-align: justify; }
      .sided-element-float > .marker { box-sizing: border-box; width: 72px; height: 68px; padding: 4px; }
      #right-element-float > .marker { float: right; margin-left: 7px; }
      #logical-element-float > .marker { float: inline-end; margin-inline-start: 7px; }
    `;
    document.head.append(style);
    const right = document.createElement("p");
    right.id = "right-element-float";
    right.className = "sided-element-float";
    right.innerHTML = `<span class="marker">R</span>Among the numerous advantages promised by careful typography, none deserves more attention than consistent spacing across every line of prose. A longer passage also proves that ordinary full-width lines resume beneath the floated ornament without retaining its exclusion.`;
    const logical = document.createElement("p");
    logical.id = "logical-element-float";
    logical.className = "sided-element-float";
    logical.dir = "rtl";
    logical.innerHTML = `<span class="marker">ز</span>في قديم الزمان كانت الكلمات المرتبة بعناية تتدفق حول الحرف المزخرف وتحافظ على مسافات متوازنة في كل سطر من الفقرة العربية الطويلة. وكانت الحكاية تستمر بكلمات واضحة موزعة بهدوء حتى نهاية الفقرة. ثم عادت الشخصيات إلى الطريق القديم وهي تتحدث عن جمال الحروف وانتظام السطور في الكتاب. وظلت القصة تتقدم على مهل حتى اكتملت الصفحة الأخيرة.`;
    document.getElementById("host")!.replaceChildren(right, logical);
    const ctl = window.__justif.justify([right, logical]);
    await ctl.ready;
    const geometry = (p: HTMLElement) => {
      const box = p.getBoundingClientRect();
      const float = p.querySelector<HTMLElement>(":scope > .marker")!.getBoundingClientRect();
      const lines = [...p.querySelectorAll<HTMLElement>(":scope > .justif-seg")].map((el) => {
        const rect = el.getBoundingClientRect();
        return { left: rect.left, right: rect.right };
      });
      return {
        enhanced: p.hasAttribute("data-justif"),
        box: { left: box.left, right: box.right },
        float: { left: float.left, width: float.width },
        lines,
      };
    };
    const output = { right: geometry(right), logical: geometry(logical) };
    ctl.destroy();
    return output;
  });
  expect(result.right.enhanced).toBe(true);
  expect(result.right.lines[0]!.right).toBeLessThan(
    result.right.box.right - result.right.float.width * 0.8,
  );
  expect(
    result.right.lines.slice(3, -1).some((line) => line.right > result.right.box.right - 1),
  ).toBe(true);
  expect(result.logical.enhanced).toBe(true);
  expect(result.logical.float.left).toBeLessThan(result.logical.box.left + 1);
  expect(result.logical.lines[0]!.left).toBeGreaterThan(
    result.logical.box.left + result.logical.float.width * 0.8,
  );
  expect(result.logical.lines.length).toBeGreaterThan(6);
  expect(
    result.logical.lines.slice(4, -1).some((line) => line.left < result.logical.box.left + 1),
  ).toBe(true);
});

test("a naturally short last line is not counted as right-float overlap", async ({ page }) => {
  // The failing shape: the float's intruded lines run right up to the
  // paragraph's final line, which is naturally short (ragged) at the same
  // edge the float occupies. Its shortfall must read as "last line", not as
  // float overlap, or the last line is set to the narrowed measure and
  // gains a spurious wrap.
  const result = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      #ragged-after-float { width: 340px; margin: 0; font: 17px/24px Georgia, serif; text-align: justify; }
      #ragged-after-float > .marker { float: right; width: 200px; height: 40px; margin: 0; }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "ragged-after-float";
    p.innerHTML =
      '<span class="marker"></span>Tiny words sit by the box and the tale then ends on one line.';
    document.getElementById("host")!.replaceChildren(p);
    const native = window.__justifLines(p);
    const contentLeft = p.getBoundingClientRect().left;
    const ctl = window.__justif.justify([p]);
    await ctl.ready;
    const enhanced = window.__justifLines(p);
    const output = {
      native,
      enhanced,
      contentLeft,
      segments: p.querySelectorAll(":scope > .justif-seg").length,
      enhancedAttr: p.hasAttribute("data-justif"),
    };
    ctl.destroy();
    return output;
  });
  expect(result.enhancedAttr).toBe(true);
  // Shape guards, so metric drift fails loudly instead of skipping the bug
  // path: every native line before the last sets beside the 200px float,
  // and the native last line is ragged by more than half the float width
  // yet wider than the beside-float measure.
  const nativeLast = result.native.lines[result.native.lines.length - 1]!;
  for (const line of result.native.lines.slice(0, -1)) {
    expect(line.right).toBeLessThan(result.native.contentRight - 150);
  }
  expect(result.native.contentRight - nativeLast.right).toBeGreaterThan(100);
  expect(nativeLast.right - result.contentLeft).toBeGreaterThan(150);
  // The breaker sets the same number of lines the native layout had: the
  // last line was measured at the full measure, not squeezed beside a float
  // it never touches. (A phantom narrowed line self-heals visually — the
  // extra segment reflows onto the previous line once the float ends above
  // it — so the segment count is the observable, not the visual line
  // count.)
  expect(result.segments).toBe(result.native.lines.length);
  expect(result.enhanced.lines.length).toBe(result.native.lines.length);
});

test("width changes beside a tall leading float never strand a hole in the text", async ({
  page,
}) => {
  // Regression: during a width drag the engine reflows the PREVIOUS width's
  // segments before justif re-breaks, pushing the ones that no longer fit
  // beside the float under it. A float remeasure that trusted that
  // transitional layout recorded a collapsed intrusion (observed 0 lines,
  // vertical prediction anchored on the displaced first line), and the next
  // patch rendered one narrowed line with a float-sized hole beside the
  // ornament.
  const result = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      #dropcap-resize { margin: 0; font: 17px/24px Georgia, serif; text-align: justify; }
      #dropcap-resize > .cap { float: left; width: 120px; height: 120px; margin: 0 10px 0 0; }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "dropcap-resize";
    p.style.width = "440px";
    p.innerHTML =
      '<span class="cap"></span>Many of us toil away in large git repositories, spending countless seconds every day waiting for git status to return to us its precious information deep from within the bowels of the git tree itself. The tale continues with more prose so the paragraph runs well past the ornament and settles into full measure lines beneath it, line after line, until the story finally ends.';
    document.getElementById("host")!.replaceChildren(p);
    const ctl = window.__justif.justify([p], { hyphenate: window.__justif.hyphenateEnUS });
    await ctl.ready;

    const raf = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const settle = async (frames: number) => {
      for (let i = 0; i < frames; i++) await raf();
    };
    const maxLineGap = () => {
      const range = document.createRange();
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      const tops = new Set<number>();
      for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
        const re = /\S+/g;
        let m;
        while ((m = re.exec(n.nodeValue ?? "")) !== null) {
          range.setStart(n, m.index);
          range.setEnd(n, m.index + m[0].length);
          const r = range.getClientRects()[0];
          if (r !== undefined && r.width > 0) tops.add(Math.round(r.top / 4) * 4);
        }
      }
      const sorted = [...tops].sort((a, b) => a - b);
      let gap = 0;
      for (let i = 1; i < sorted.length; i++) gap = Math.max(gap, sorted[i]! - sorted[i - 1]!);
      return gap;
    };

    const gaps: Array<{ width: number; gap: number }> = [];
    const widths = [
      430, 420, 410, 400, 390, 380, 370, 360, 350, 340, 330, 320, 310, 300,
      320, 340, 360, 380, 400, 420, 440, 300, 440,
    ];
    for (const w of widths) {
      p.style.width = `${w}px`;
      await settle(4);
      const gap = maxLineGap();
      if (gap > 24 * 1.8) gaps.push({ width: w, gap });
    }
    await settle(12);
    const finalGap = maxLineGap();
    const enhanced = p.hasAttribute("data-justif");
    ctl.destroy();
    return { gaps, finalGap, enhanced };
  });
  expect(result.enhanced).toBe(true);
  expect(result.gaps).toEqual([]);
  expect(result.finalGap).toBeLessThan(24 * 1.8);
});

/**
 * The float's OWN size moving, with the paragraph's measure untouched. Nothing
 * else notices this: the paragraph's width observer is silent (its box did not
 * change), and no patch runs, so the post-patch verification never gets a turn
 * either. Only the float's own ResizeObserver can report it — and if it does
 * not, the segments keep the widths they were broken to, no longer fit beside
 * the wider float, and the engine drops the prose below it, leaving a
 * float-sized hole where the first lines should be.
 */
test("a float that resizes under a paragraph re-breaks it", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      #float-grow { margin: 0; width: 440px; font: 17px/24px Georgia, serif; text-align: justify; }
      #float-grow .cap { float: left; width: 80px; height: 96px; margin: 0 10px 0 0; }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "float-grow";
    p.innerHTML =
      '<span class="cap"></span>Many of us toil away in large git repositories, spending countless seconds every day waiting for git status to return to us its precious information deep from within the bowels of the git tree itself. The tale continues with more prose so the paragraph runs well past the ornament and settles into full measure lines beneath it, line after line, until the story finally ends.';
    document.getElementById("host")!.replaceChildren(p);
    const ctl = window.__justif.justify([p], { hyphenate: window.__justif.hyphenateEnUS });
    await ctl.ready;

    const settle = async (frames: number) => {
      for (let i = 0; i < frames; i++) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    };
    /**
     * Where the first rendered line sits relative to the float. Enhancement
     * replaces the paragraph's contents, so the LIVE float is a clone of the
     * authored one — it has to be re-queried, and resized through the
     * stylesheet rather than through the detached original.
     */
    const firstLine = () => {
      const cap = p.querySelector<HTMLElement>(".cap")!.getBoundingClientRect();
      const seg = p.querySelector<HTMLElement>(".justif-seg")!.getBoundingClientRect();
      return {
        floatWidth: Math.round(cap.width),
        // Positive: the line starts at or after the float's right edge, so it
        // sets beside the ornament. Negative: it was pushed under it.
        clearance: Math.round(seg.left - cap.right),
        segWidth: Math.round(seg.width),
      };
    };

    await settle(4);
    const before = firstLine();
    // Only the ornament changes; the paragraph's own box is exactly as it was.
    const paragraphWidth = p.getBoundingClientRect().width;
    style.textContent = style.textContent!.replace("width: 80px", "width: 220px");
    await settle(10);
    const after = firstLine();
    const enhanced = p.hasAttribute("data-justif");
    const widthHeld = p.getBoundingClientRect().width === paragraphWidth;
    ctl.destroy();
    return { before, after, enhanced, widthHeld };
  });

  expect(result.widthHeld).toBe(true);
  expect(result.enhanced).toBe(true);
  expect(result.before.floatWidth).toBe(80);
  expect(result.after.floatWidth).toBe(220);
  // Beside the ornament before, and still beside it after: re-broken to the
  // measure the wider float leaves, not thrown underneath it.
  expect(result.before.clearance).toBeGreaterThanOrEqual(0);
  expect(result.after.clearance).toBeGreaterThanOrEqual(0);
  // And re-broken means genuinely narrower lines, not merely shifted.
  expect(result.after.segWidth).toBeLessThan(result.before.segWidth);
});

/**
 * A responsive breakpoint that stops floating a leading ornament. The float's
 * own observer reports it, but the box it reports is the trap: an element the
 * author has un-floated collapses to nothing exactly like one an ancestor has
 * hidden, and those two need opposite answers — wait for the second, give up
 * on the first. Read as "not rendered just now", the paragraph keeps line
 * widths measured around a float that is no longer there and its text runs
 * past the measure.
 */
test("a leading float that stops being floated hands the paragraph back", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      #unfloat { margin: 0; width: 440px; font: 17px/24px Georgia, serif; text-align: justify; }
      #unfloat .cap { float: left; width: 90px; height: 96px; margin: 0 10px 0 0; }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "unfloat";
    p.innerHTML =
      '<span class="cap"></span>Many of us toil away in large git repositories, spending countless seconds every day waiting for git status to return to us its precious information deep from within the bowels of the git tree itself. The tale continues with more prose so the paragraph runs well past the ornament and settles into full measure lines beneath it, line after line, until the story finally ends.';
    document.getElementById("host")!.replaceChildren(p);
    const skips: string[] = [];
    const ctl = window.__justif.justify([p], {
      hyphenate: window.__justif.hyphenateEnUS,
      onSkip: (_el: HTMLElement, reason: string) => skips.push(reason),
    });
    await ctl.ready;

    const settle = async (frames: number) => {
      for (let i = 0; i < frames; i++) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    };
    /** How far the first rendered line stops short of the content edge. A
     * justified line beside a float still reaches it; one broken around a
     * float that has since gone leaves the float's width standing empty. */
    const firstLineShortfall = () => {
      const seg = p.querySelector<HTMLElement>(".justif-seg");
      if (seg === null) return null;
      return Math.round(p.getBoundingClientRect().right - seg.getBoundingClientRect().right);
    };

    await settle(4);
    const before = { enhanced: p.hasAttribute("data-justif"), shortfall: firstLineShortfall() };
    // The ornament stops being a float, gutter and all — what a breakpoint
    // that drops the drop cap actually writes. Nothing else about the page
    // moves; the paragraph's own measure is untouched.
    style.textContent = style.textContent!.replace(
      "float: left; width: 90px; height: 96px; margin: 0 10px 0 0;",
      "float: none;",
    );
    await settle(20);
    const after = {
      enhanced: p.hasAttribute("data-justif"),
      shortfall: firstLineShortfall(),
      skips: [...skips],
    };
    // A re-read is the documented way back: the float was part of the
    // decision, so rescan() always reconsiders this paragraph.
    ctl.rescan();
    await settle(8);
    const rescanned = p.hasAttribute("data-justif");
    ctl.destroy();
    p.remove();
    style.remove();
    return { before, after, rescanned };
  });

  // Beside the ornament, the first line reaches the measure like any other
  // (a beside-float line keeps a little physical spare, never the ornament's
  // 90px — which is what it would be left standing if the float went
  // unnoticed).
  expect(result.before.enhanced).toBe(true);
  expect(result.before.shortfall!).toBeLessThan(10);
  // Handed back rather than left set around a float that is gone — which
  // would leave the ornament's width standing empty at the end of line one.
  expect(result.after.enhanced).toBe(false);
  expect(result.after.shortfall).toBeNull();
  expect(result.after.skips).toContain("leading floated element is no longer floated");
  // And re-enhanceable once the page has settled into its new shape.
  expect(result.rescanned).toBe(true);
});

test("hang-span segments with edge-trimmed spaces measure without crashing", async ({
  page,
}) => {
  // Regression: a segment that ends in a hanging cluster renders as
  // [text, span.justif-hanging-end, text], but the edge-trim branch of the
  // correction measurement addressed it as a single text node. A paragraph
  // whose breaks produced both features on one segment (fixed-width or
  // no-break space runs make this likely) threw IndexSizeError from
  // measureCorrections, which aborted the whole commit: every paragraph in
  // the batch kept its provisional pads, the beside-float fit compensation
  // never landed, and Chromium pushed the prose out from beside the float.
  const result = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      .has-dropcap { margin: 0 0 2em; width: 480px; font: 17px/1.55 Georgia, serif; text-align: justify; display: flow-root; }
      .has-dropcap .dropcap-group { float: left; text-transform: uppercase; margin: .14em .02em -.17em 0; font-size: 7em; line-height: .85; position: relative; }
      .has-dropcap .smallcaps { font-variant-caps: all-small-caps; }
    `;
    document.head.append(style);
    const make = (id: string, run: string) => {
      const p = document.createElement("p");
      p.id = id;
      p.className = "has-dropcap";
      p.innerHTML =
        '<span class="dropcap-group"><span class="dropcap">M</span></span><span class="smallcaps">any</span> of us have watched justified text fall apart into Wide ' +
        run +
        ' gaps between words, rivers running down the page, and lines that never quite settle. The manifesto continues with several more sentences of ordinary prose so that the paragraph wraps well past the ornament and fills the remaining measure with quiet, even lines of text until it finally ends.';
      return p;
    };
    const variants = [
      make("hang-trim-em", "\u2003\u2003\u2003"),
      make("hang-trim-sp", "   "),
      make("hang-trim-nb", "\u00A0\u00A0\u00A0"),
    ];
    document.getElementById("host")!.replaceChildren(...variants);
    let error: string | null = null;
    let ctl: { destroy(): void } | null = null;
    try {
      const c = window.__justif.justify(variants, {
        hyphenate: window.__justif.hyphenateEnUS,
      });
      ctl = c;
      await (c as unknown as { ready: Promise<void> }).ready;
    } catch (thrown) {
      error = String(thrown);
    }
    const report = variants.map((p) => {
      const float = [...p.querySelectorAll(".dropcap-group")]
        .map((el) => el.getBoundingClientRect())
        .reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
      const range = document.createRange();
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      let besideFloat = 0;
      for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
        if ((n.parentElement as HTMLElement).closest(".dropcap-group") !== null) continue;
        const re = /\S+/g;
        let m;
        while ((m = re.exec(n.nodeValue ?? "")) !== null) {
          range.setStart(n, m.index);
          range.setEnd(n, m.index + m[0].length);
          const r = range.getClientRects()[0];
          if (r !== undefined && r.width > 0 && r.top < float.bottom - 4 && r.left > float.right - 4) {
            besideFloat++;
          }
        }
      }
      return { id: p.id, enhanced: p.hasAttribute("data-justif"), besideFloat };
    });
    ctl?.destroy();
    return { error, report };
  });
  expect(result.error).toBeNull();
  for (const p of result.report) {
    expect(p.enhanced, p.id).toBe(true);
    // The prose wraps beside the drop cap: many words sit to its right,
    // above its bottom edge.
    expect(p.besideFloat, p.id).toBeGreaterThan(20);
  }
});

test("a width change re-breaks a float paragraph before the frame paints", async ({
  page,
}) => {
  // Regression: width notifications were coalesced through
  // requestAnimationFrame, one frame after the ResizeObserver delivery. The
  // resize frame itself then painted the engine's reflow of the stale
  // nowrap segments — for a float paragraph, prose thrown below the drop
  // cap — before the next frame's patch replaced it. Dragging a window edge
  // showed one such invalid frame per width step. Delivery now happens
  // inside the ResizeObserver callback, after layout and before paint, so
  // the two-frame probe below must never observe an un-re-broken layout.
  const result = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      #dropcap-drag { margin: 0; font: 17px/24px Georgia, serif; text-align: justify; }
      #dropcap-drag > .cap { float: left; width: 120px; height: 120px; margin: 0 10px 0 0; }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "dropcap-drag";
    p.style.width = "440px";
    p.innerHTML =
      '<span class="cap"></span>Many of us toil away in large git repositories, spending countless seconds every day waiting for git status to return to us its precious information deep from within the bowels of the git tree itself. The tale continues with more prose so the paragraph runs well past the ornament and settles into full measure lines beneath it, line after line, until the story finally ends.';
    document.getElementById("host")!.replaceChildren(p);
    const ctl = window.__justif.justify([p], { hyphenate: window.__justif.hyphenateEnUS });
    await ctl.ready;

    const raf = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const snapshot = () => {
      const float = p.querySelector(".cap")!.getBoundingClientRect();
      const range = document.createRange();
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      const tops: number[] = [];
      for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
        const re = /\S+/g;
        let m;
        while ((m = re.exec(n.nodeValue ?? "")) !== null) {
          range.setStart(n, m.index);
          range.setEnd(n, m.index + m[0].length);
          const r = range.getClientRects()[0];
          if (r !== undefined && r.width > 0) tops.push(r.top);
        }
      }
      const lineTops = [...new Set(tops.map((t) => Math.round(t / 4) * 4))].sort(
        (a, b) => a - b,
      );
      let maxGap = 0;
      for (let i = 1; i < lineTops.length; i++) {
        maxGap = Math.max(maxGap, lineTops[i]! - lineTops[i - 1]!);
      }
      return {
        textBelowFloat: (lineTops[0] ?? 0) >= float.bottom - 4,
        maxGap,
      };
    };

    const violations: Array<{ width: number; belowFloat: boolean; maxGap: number }> = [];
    const widths = [430, 410, 390, 370, 350, 330, 310, 290, 310, 330, 350, 370, 390, 410, 430, 440];
    for (const w of widths) {
      p.style.width = `${w}px`;
      // Two frames: the first rendering update after the change lays out,
      // delivers the ResizeObserver, and paints; this read at the second
      // update's rAF (registered before any deferred flush could be) sees
      // exactly the layout that first frame painted.
      await raf();
      await raf();
      const snap = snapshot();
      if (snap.textBelowFloat || snap.maxGap > 24 * 1.8) {
        violations.push({ width: w, belowFloat: snap.textBelowFloat, maxGap: snap.maxGap });
      }
    }
    ctl.destroy();
    return violations;
  });
  expect(result).toEqual([]);
});

test("unsupported leading-element float arrangements stay native with specific reasons", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      .float-rejection { width: 340px; font: 17px/24px Georgia, serif; text-align: justify; }
      .float-rejection .floated { float: left; width: 64px; height: 72px; }
      #float-shaped .floated { shape-outside: circle(50%); }
      #float-cleared .floated { clear: both; }
      #float-conflict::first-letter { float: left; font-size: 50px; }
    `;
    document.head.append(style);
    const prose = "Among the numerous advantages promised by careful typography, none deserves more attention.";
    const fixtures = new Map<string, string>([
      ["float-mid", `<span>Before </span><span class="floated">F</span>${prose}`],
      ["float-multiple", `<span class="floated">F</span><span class="floated">G</span>${prose}`],
      ["float-shaped", `<span class="floated">F</span>${prose}`],
      ["float-cleared", `<span class="floated">F</span>${prose}`],
      ["float-unsafe", `<span class="floated"><input value="F"></span>${prose}`],
      ["float-conflict", `<span class="floated">F</span>${prose}`],
    ]);
    const reasons = new Map<string, string>();
    const originals = new Map<string, string>();
    const paragraphs = [...fixtures].map(([id, html]) => {
      const p = document.createElement("p");
      p.id = id;
      p.className = "float-rejection";
      p.innerHTML = html;
      originals.set(id, p.innerHTML);
      return p;
    });
    document.getElementById("host")!.replaceChildren(...paragraphs);
    const ctl = window.__justif.justify(paragraphs, {
      onSkip: (p: HTMLElement, reason: string) => reasons.set(p.id, reason),
    });
    await ctl.ready;
    const output = Object.fromEntries(
      paragraphs.map((p) => [
        p.id,
        {
          enhanced: p.hasAttribute("data-justif"),
          unchanged: p.innerHTML === originals.get(p.id),
          reason: reasons.get(p.id),
        },
      ]),
    );
    ctl.destroy();
    return output;
  });

  expect(result["float-mid"]).toMatchObject({
    enhanced: false,
    unchanged: true,
    reason: "floated element is not a leading direct child",
  });
  expect(result["float-multiple"]?.reason).toContain("multiple floated elements");
  expect(result["float-shaped"]?.reason).toContain("shape-outside");
  expect(result["float-cleared"]?.reason).toContain("clear:");
  expect(result["float-unsafe"]?.reason).toContain("unsafe <input>");
  expect(result["float-conflict"]?.reason).toContain("conflicts with ::first-letter");
  for (const value of Object.values(result)) {
    expect(value.enhanced).toBe(false);
    expect(value.unchanged).toBe(true);
  }
});

test("a drop cap wider than its column stays native and recovers after resize", async ({ page }) => {
  const originalText = await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = `
      #dropcap-squeezed {
        width: 40px;
        margin: 0;
        font: 17.6px/24.3px Georgia, serif;
        text-align: justify;
      }
      #dropcap-squeezed::first-letter {
        float: left;
        padding-right: 6px;
        font-size: 70px;
        line-height: 0.8;
      }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "dropcap-squeezed";
    p.textContent =
      "Among the numerous advantages promised by a well constructed Union, " +
      "none deserves to be more accurately developed.";
    document.getElementById("host")!.replaceChildren(p);
    window.__justif.controller = window.__justif.justify(p);
    return p.textContent;
  });
  await page.evaluate(() => window.__justif.controller!.ready);

  expect(await page.locator("#dropcap-squeezed[data-justif]").count()).toBe(0);
  expect(await page.locator("#dropcap-squeezed .justif-seg").count()).toBe(0);

  await page.evaluate(() => {
    document.getElementById("dropcap-squeezed")!.style.width = "356px";
  });
  await page.waitForFunction(() =>
    document.getElementById("dropcap-squeezed")!.hasAttribute("data-justif"),
  );
  await waitForQuiescence(page, "#dropcap-squeezed");
  expect(await page.locator("#dropcap-squeezed .justif-float-source").textContent()).toBe("A");
  expect(await page.locator("#dropcap-squeezed .justif-seg").count()).toBeGreaterThan(0);

  await page.evaluate(() => {
    document.getElementById("dropcap-squeezed")!.style.width = "40px";
  });
  await page.waitForFunction(() =>
    !document.getElementById("dropcap-squeezed")!.hasAttribute("data-justif"),
  );
  const restored = await page.evaluate(() => {
    const p = document.getElementById("dropcap-squeezed")!;
    const result = {
      text: p.textContent,
      segments: p.querySelectorAll(".justif-seg, .justif-float-source").length,
    };
    window.__justif.controller!.destroy();
    return result;
  });
  expect(restored).toEqual({ text: originalText, segments: 0 });
});

test("drop-cap paragraphs with CSS hyphens: auto wrap beside the float", async ({ page }) => {
  // Chromium's beside-float fit test stops hanging the trailing break
  // space under `hyphens: auto`, pushing every intruded line below the
  // float. The enhancement neutralizes the property (inert in the
  // enhanced DOM anyway), so both paragraphs must render identically.
  const original = await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = `
      #dropcap-hyphens-auto,
      #dropcap-hyphens-control {
        width: 367px;
        margin: 0;
        font: 18.66px/25.75px Georgia, serif;
        text-align: justify;
      }
      #dropcap-hyphens-auto {
        hyphens: auto;
        -webkit-hyphens: auto;
      }
      #dropcap-hyphens-auto::first-letter,
      #dropcap-hyphens-control::first-letter {
        float: left;
        font-size: 3.85em;
        line-height: 0.74;
        margin: 0.03em 0.08em 0 0;
      }
    `;
    document.head.append(style);
    const text =
      "Among the numerous advantages promised by a well constructed Union, " +
      "none deserves to be more accurately developed than its tendency to " +
      "break and control the violence of faction.";
    const auto = document.createElement("p");
    auto.id = "dropcap-hyphens-auto";
    auto.lang = "en";
    auto.textContent = text;
    const control = document.createElement("p");
    control.id = "dropcap-hyphens-control";
    control.textContent = text;
    document.getElementById("host")!.replaceChildren(auto, control);
    const html = [auto.outerHTML, control.outerHTML];
    window.__justif.controller = window.__justif.justify([auto, control]);
    return html;
  });
  await page.evaluate(() => window.__justif.controller!.ready);
  await waitForQuiescence(page);

  const result = await page.evaluate(() => {
    // Segment/hyphen rects only: the floated source glyph's tall rect
    // would otherwise cluster as its own visual line.
    const read = (id: string) => {
      const p = document.getElementById(id)!;
      const box = p.getBoundingClientRect();
      const lines: Array<{ top: number; left: number; right: number }> = [];
      for (const el of p.querySelectorAll(".justif-seg, .justif-hyphen")) {
        const r = el.getBoundingClientRect();
        if (r.width <= 0) continue;
        const line = lines.find((candidate) => Math.abs(candidate.top - r.top) < 6);
        if (line === undefined) lines.push({ top: r.top, left: r.left, right: r.right });
        else {
          line.left = Math.min(line.left, r.left);
          line.right = Math.max(line.right, r.right);
        }
      }
      lines.sort((a, b) => a.top - b.top);
      return {
        enhanced: p.hasAttribute("data-justif"),
        right: box.right,
        lines: lines.map((l) => ({ left: l.left - box.left, right: l.right })),
      };
    };
    return {
      auto: read("dropcap-hyphens-auto"),
      control: read("dropcap-hyphens-control"),
    };
  });
  expect(result.auto.enhanced).toBe(true);
  expect(result.control.enhanced).toBe(true);
  const intrudedOf = (lines: Array<{ left: number }>): number => {
    let n = 0;
    for (const line of lines) {
      if (line.left > 40) n++;
      else break;
    }
    return n;
  };
  const controlIntruded = intrudedOf(result.control.lines);
  expect(controlIntruded).toBeGreaterThanOrEqual(2);
  // The hyphens: auto paragraph wraps the float exactly like the control.
  expect(intrudedOf(result.auto.lines)).toBe(controlIntruded);
  expect(result.auto.lines.length).toBe(result.control.lines.length);
  for (const [i, line] of result.auto.lines.entries()) {
    expect
      .soft(line.left, `line ${i + 1} starts where the control's does`)
      .toBeCloseTo(result.control.lines[i]!.left, 0);
  }
  for (const [i, line] of result.auto.lines.slice(0, controlIntruded).entries()) {
    expect
      .soft(line.right, `intruded line ${i + 1} does not overflow`)
      .toBeLessThanOrEqual(result.auto.right + 0.5);
    expect
      .soft(result.auto.right - line.right, `intruded line ${i + 1} remains justified`)
      .toBeLessThan(2);
  }

  const restored = await page.evaluate(() => {
    window.__justif.controller!.destroy();
    return [
      document.getElementById("dropcap-hyphens-auto")!.outerHTML,
      document.getElementById("dropcap-hyphens-control")!.outerHTML,
    ];
  });
  expect(restored).toEqual(original);
});

test("a line that hyphenates at the float boundary stays beside the drop cap", async ({
  page,
}) => {
  // Engines judge a line's fit beside a float from its raw typographic
  // width, ignoring end margins — an inserted hyphen's optical hang must
  // be physically removed from the pseudo-hyphen's advance, or the whole
  // hyphen-ended line drops below the float at its narrow measure.
  const original = await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = `
      #dropcap-hyphenated {
        width: 367px;
        margin: 0;
        font: 18.66px/25.75px Georgia, serif;
        text-align: justify;
        hyphens: manual;
      }
      #dropcap-hyphenated::first-letter {
        float: left;
        font-size: 3.85em;
        line-height: 0.74;
        margin: 0.03em 0.08em 0 0;
      }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "dropcap-hyphenated";
    p.textContent =
      "When the people of America reflect that they are now called upon to " +
      "decide a question, which, in its consequences, must prove one of the " +
      "most important that ever engaged their attention, the propriety of " +
      "their taking a very comprehensive, as well as a very serious, view " +
      "of it, will be evident.";
    document.getElementById("host")!.replaceChildren(p);
    const html = p.outerHTML;
    const box = p.getBoundingClientRect();
    const range = document.createRange();
    range.setStart(p.firstChild!, 1);
    range.setEnd(p.firstChild!, p.firstChild!.textContent!.length);
    const nativeLines: Array<{ top: number; left: number }> = [];
    for (const rect of range.getClientRects()) {
      let line = nativeLines.find((candidate) => Math.abs(candidate.top - rect.top) < 10);
      if (line === undefined) {
        line = { top: rect.top, left: rect.left };
        nativeLines.push(line);
      } else {
        line.left = Math.min(line.left, rect.left);
      }
    }
    nativeLines.sort((a, b) => a.top - b.top);
    let nativeIntruded = 0;
    for (const line of nativeLines) {
      if (line.left > box.left + 40) nativeIntruded++;
      else break;
    }
    window.__justif.controller = window.__justif.justify(p, {
      hyphenate: window.__justif.hyphenateEnUS,
    });
    return { html, nativeIntruded };
  });
  await page.evaluate(() => window.__justif.controller!.ready);
  await waitForQuiescence(page, "#dropcap-hyphenated");

  const result = await page.evaluate(() => {
    const p = document.getElementById("dropcap-hyphenated")!;
    const box = p.getBoundingClientRect();
    // Segment/hyphen rects only: the floated source glyph's tall rect
    // would otherwise cluster as its own visual line.
    const lines: Array<{ top: number; left: number; right: number; hyphenEnded: boolean }> =
      [];
    for (const el of p.querySelectorAll(".justif-seg, .justif-hyphen")) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0) continue;
      const isHyphen = el.classList.contains("justif-hyphen");
      const line = lines.find((candidate) => Math.abs(candidate.top - r.top) < 6);
      if (line === undefined) {
        lines.push({ top: r.top, left: r.left, right: r.right, hyphenEnded: isHyphen });
      } else {
        line.left = Math.min(line.left, r.left);
        if (r.right > line.right) {
          line.right = r.right;
          line.hyphenEnded = isHyphen;
        }
      }
    }
    lines.sort((a, b) => a.top - b.top);
    return {
      enhanced: p.hasAttribute("data-justif"),
      right: box.right,
      lines: lines.map((l) => ({
        left: l.left - box.left,
        right: l.right,
        hyphenEnded: l.hyphenEnded,
      })),
    };
  });
  expect(result.enhanced).toBe(true);
  expect(original.nativeIntruded).toBeGreaterThanOrEqual(2);
  // The enhanced paragraph may keep one more narrow line than the native
  // rendering showed (the scan takes the float-geometry prediction when it
  // exceeds the observed count) — never fewer, and never all of them.
  let enhancedIntruded = 0;
  for (const line of result.lines) {
    if (line.left > 40) enhancedIntruded++;
    else break;
  }
  expect(enhancedIntruded).toBeGreaterThanOrEqual(original.nativeIntruded);
  expect(enhancedIntruded).toBeLessThan(result.lines.length);
  const intruded = result.lines.slice(0, enhancedIntruded);
  // The scenario must actually exercise the hyphen-at-the-boundary path:
  // with these metrics every engine hyphenates at least one intruded line.
  expect(intruded.some((line) => line.hyphenEnded)).toBe(true);
  for (const [i, line] of intruded.entries()) {
    expect
      .soft(line.right, `intruded line ${i + 1} does not overflow`)
      .toBeLessThanOrEqual(result.right + 0.5);
    expect
      .soft(result.right - line.right, `intruded line ${i + 1} remains justified`)
      .toBeLessThan(2);
  }
  // The first line past the float returns to the full measure.
  expect(result.lines[enhancedIntruded]!.left).toBeLessThan(1);

  const restored = await page.evaluate(() => {
    window.__justif.controller!.destroy();
    return document.getElementById("dropcap-hyphenated")!.outerHTML;
  });
  expect(restored).toBe(original.html);
});

test("multi-run first letters retain each source run's inherited styling", async ({ page }) => {
  const original = await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = `
      #dropcap-styled {
        width: 356px;
        margin: 0;
        font: 17.6px/24.3px Georgia, serif;
        text-align: justify;
      }
      #dropcap-styled::first-letter {
        float: left;
        padding-right: 6px;
        font-size: 70px;
        line-height: 0.8;
      }
      #dropcap-styled .opening { color: rgb(180, 0, 0); font-style: italic; }
      #dropcap-styled .initial { color: rgb(0, 0, 180); font-weight: 700; }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "dropcap-styled";
    p.innerHTML =
      '<span class="opening">“</span><span class="initial">A</span>mong the numerous ' +
      "advantages promised by a well constructed Union, none deserves to be more accurately " +
      "developed than its tendency to break and control the violence of faction.";
    document.getElementById("host")!.replaceChildren(p);
    const before = p.outerHTML;
    window.__justif.controller = window.__justif.justify(p);
    return before;
  });
  await page.evaluate(() => window.__justif.controller!.ready);
  await waitForQuiescence(page, "#dropcap-styled");

  const rendered = await page.evaluate(() => {
    const p = document.getElementById("dropcap-styled")!;
    const fragments = [
      ...p.querySelectorAll<HTMLElement>(".justif-float-source > .justif-float-fragment"),
    ];
    return {
      floatText: p.querySelector(".justif-float-source")?.textContent,
      fragments: fragments.map((fragment) => {
        const style = getComputedStyle(fragment);
        return {
          text: fragment.textContent,
          color: style.color,
          fontStyle: style.fontStyle,
          fontWeight: style.fontWeight,
        };
      }),
    };
  });
  expect(rendered.floatText).toBe("“A");
  expect(rendered.fragments.map((fragment) => fragment.text)).toEqual(["“", "A"]);
  expect(rendered.fragments[0]).toMatchObject({
    color: "rgb(180, 0, 0)",
    fontStyle: "italic",
  });
  expect(rendered.fragments[1]).toMatchObject({
    color: "rgb(0, 0, 180)",
    fontWeight: "700",
  });

  const restored = await page.evaluate(() => {
    window.__justif.controller!.destroy();
    return document.getElementById("dropcap-styled")!.outerHTML;
  });
  expect(restored).toBe(original);
});

test("logical drop-cap floats are modeled and unsafe inline first letters stay native", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      #dropcap-logical,
      #first-letter-inline,
      #first-letter-strong {
        width: 356px;
        margin: 0;
        font: 17.6px/24.3px Georgia, serif;
        text-align: justify;
      }
      #dropcap-logical::first-letter {
        float: inline-start;
        padding-inline-end: 6px;
        font-size: 70px;
        line-height: 0.8;
      }
      #first-letter-inline::first-letter { font-size: 4em; }
    `;
    document.head.append(style);
    const prose =
      "Among the numerous advantages promised by a well constructed Union, " +
      "none deserves to be more accurately developed than its tendency to break and control " +
      "the violence of faction.";
    const logical = document.createElement("p");
    logical.id = "dropcap-logical";
    logical.textContent = prose;
    const inline = document.createElement("p");
    inline.id = "first-letter-inline";
    inline.textContent = prose;
    const strong = document.createElement("p");
    strong.id = "first-letter-strong";
    strong.innerHTML = `<strong>Among</strong>${prose.slice("Among".length)}`;
    document.getElementById("host")!.replaceChildren(logical, inline, strong);
    const skipped = new Map<HTMLElement, string>();
    const controller = window.__justif.justify([logical, inline, strong], {
      onSkip(paragraph: HTMLElement, reason: string) {
        skipped.set(paragraph, reason);
      },
    });
    await controller.ready;
    const paragraphRect = logical.getBoundingClientRect();
    const floatRect = logical
      .querySelector<HTMLElement>(".justif-float-source")!
      .getBoundingClientRect();
    const firstLineRect = logical
      .querySelector<HTMLElement>(":scope > .justif-seg")!
      .getBoundingClientRect();
    const out = {
      logical: {
        enhanced: logical.hasAttribute("data-justif"),
        floatText: logical.querySelector(".justif-float-source")?.textContent,
        floatAtStart: floatRect.left < paragraphRect.left + 1,
        textBesideFloat: firstLineRect.left > floatRect.right - 1,
      },
      inline: {
        enhanced: inline.hasAttribute("data-justif"),
        segments: inline.querySelectorAll(".justif-seg").length,
        reason: skipped.get(inline),
      },
      strong: {
        enhanced: strong.hasAttribute("data-justif"),
        reason: skipped.get(strong),
      },
    };
    controller.destroy();
    return out;
  });
  expect(result.logical).toEqual({
    enhanced: true,
    floatText: "A",
    floatAtStart: true,
    textBesideFloat: true,
  });
  expect(result.inline).toEqual({
    enhanced: false,
    segments: 0,
    reason: "layout-changing non-floated ::first-letter",
  });
  // A source inline's own bold font is represented by an ordinary run;
  // it must not be mistaken for pseudo-only first-letter styling.
  expect(result.strong).toEqual({ enhanced: true, reason: undefined });
});

test("refresh re-reads native drop-cap overlap geometry", async ({ page }) => {
  await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      #dropcap-refresh {
        width: 356px;
        margin: 0;
        font: 17.6px/24.3px Georgia, serif;
        text-align: justify;
      }
      #dropcap-refresh::first-letter {
        float: left;
        padding-right: 6px;
        font-size: 70px;
        line-height: 0.6;
      }
      #dropcap-refresh.tall::first-letter {
        font-size: 130px;
        line-height: 1.2;
      }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "dropcap-refresh";
    p.textContent =
      "Among the numerous advantages promised by a well constructed Union, " +
      "none deserves to be more accurately developed than its tendency to break and control " +
      "the violence of faction. The value of accurate native geometry becomes clearest when " +
      "the drop cap itself changes after the initial enhancement.";
    document.getElementById("host")!.replaceChildren(p);
    window.__justif.controller = window.__justif.justify(p);
    await window.__justif.controller.ready;
  });
  await waitForQuiescence(page, "#dropcap-refresh");

  const intrudedLines = () =>
    page.evaluate(() => {
      const p = document.getElementById("dropcap-refresh")!;
      const left = p.getBoundingClientRect().left;
      let count = 0;
      for (const segment of p.querySelectorAll<HTMLElement>(":scope > .justif-seg")) {
        if (segment.getBoundingClientRect().left <= left + 40) break;
        count++;
      }
      return count;
    });
  const before = await intrudedLines();
  await page.evaluate(() => {
    const p = document.getElementById("dropcap-refresh")!;
    p.classList.add("tall");
    window.__justif.controller!.refresh();
  });
  await waitForQuiescence(page, "#dropcap-refresh");
  const after = await intrudedLines();
  expect(before).toBeGreaterThan(0);
  expect(after).toBeGreaterThan(before);
});

test("lastLineMinWidth: 1 justifies paragraph endings flush (rectangular paragraphs)", async ({ page }) => {
  // Control: with the option explicitly OFF (it defaults to 0.33 now) at
  // least one fixture ending must be genuinely short, or the flush
  // assertions below would pass vacuously.
  await enhance(page, {
    hyphenate: true,
    protrusion: false,
    hangingPunctuation: "none",
    expansion: false,
    lastLineMinWidth: 0,
  });
  const before = await readGeometry(page);
  const shortEndings = before.filter(
    (p) => p.contentRight - p.lines[p.lines.length - 1]!.right > 20,
  );
  expect(shortEndings.length).toBeGreaterThan(0);

  // A roomier stretch pool keeps the floor REACHABLE for these endings:
  // the render floor is capped at TeX's underfull threshold (~2.15× the
  // glue's stretch), and at default spacing the fixture endings stop just
  // short of flush at that bound (the cap mechanics are unit-tested
  // symbolically; this test proves the flush rendering end to end).
  await enhance(page, {
    hyphenate: true,
    protrusion: false,
    hangingPunctuation: "none",
    expansion: false,
    lastLineMinWidth: 1,
    spacing: { stretch: 1, shrink: 1 / 3 },
  });
  await waitForQuiescence(page);
  const after = await readGeometry(page);
  expect(after.length).toBe(2);
  for (const para of after) {
    for (const line of para.lines) {
      expect
        .soft(Math.abs(line.right - para.contentRight), `${para.paragraph}: "${line.text.slice(0, 40)}"`)
        .toBeLessThan(0.5);
    }
  }
});

test("one-line elements stay native unless full-width justification is requested and reachable", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const text = "If you ever feel stuck…";
    const make = (id: string, extraWidth: number, justifyAll = false) => {
      const p = document.createElement("p");
      p.id = id;
      p.textContent = text;
      p.style.cssText = "width: 1000px; text-align: justify;";
      host.append(p);
      const range = document.createRange();
      range.selectNodeContents(p);
      const natural = range.getBoundingClientRect().width;
      p.style.width = `${natural + extraWidth}px`;
      // Applying this before the natural-width read would make the native
      // browser justify the probe line to its temporary 1000px measure.
      if (justifyAll) p.style.textAlignLast = "justify";
      return p;
    };

    // All four fit naturally on one line. Five extra pixels are reachable
    // from their word-space pool; 100px deliberately is not.
    const ordinary = make("single-ordinary", 5);
    const rectangular = make("single-rectangle", 5);
    const nearRectangle = make("single-near-rectangle", 5);
    const unreachable = make("single-unreachable", 100);
    const justifyAll = make("single-justify-all", 5, true);
    const ordinaryBefore = ordinary.outerHTML;
    const nearBefore = nearRectangle.outerHTML;
    const unreachableBefore = unreachable.outerHTML;
    const opts = {
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
      tracking: false,
      spacing: { stretch: 1, shrink: 1 / 3 },
    };
    const controllers = [
      window.__justif.justify(ordinary, opts),
      window.__justif.justify(rectangular, { ...opts, lastLineMinWidth: 1 }),
      window.__justif.justify(nearRectangle, { ...opts, lastLineMinWidth: 0.99 }),
      window.__justif.justify(unreachable, { ...opts, lastLineMinWidth: 1 }),
      window.__justif.justify(justifyAll, opts),
    ];
    await Promise.all(controllers.map((c) => c.ready));

    const out = {
      ordinaryNative: !ordinary.hasAttribute("data-justif"),
      ordinaryUntouched: ordinary.outerHTML === ordinaryBefore,
      rectangularEnhanced: rectangular.hasAttribute("data-justif"),
      rectangularLines: rectangular.querySelectorAll(":scope > .justif-seg").length,
      nearRectangleNative: !nearRectangle.hasAttribute("data-justif"),
      nearRectangleUntouched: nearRectangle.outerHTML === nearBefore,
      unreachableNative: !unreachable.hasAttribute("data-justif"),
      unreachableUntouched: unreachable.outerHTML === unreachableBefore,
      justifyAllEnhanced: justifyAll.hasAttribute("data-justif"),
      justifyAllLines: justifyAll.querySelectorAll(":scope > .justif-seg").length,
    };
    for (const controller of controllers) controller.destroy();
    for (const p of [ordinary, rectangular, nearRectangle, unreachable, justifyAll]) p.remove();
    return out;
  });

  expect(result).toEqual({
    ordinaryNative: true,
    ordinaryUntouched: true,
    rectangularEnhanced: true,
    rectangularLines: 1,
    nearRectangleNative: true,
    nearRectangleUntouched: true,
    unreachableNative: true,
    unreachableUntouched: true,
    justifyAllEnhanced: true,
    justifyAllLines: 1,
  });
});

test("one-line native elements promote and demote as their measure changes", async ({ page }) => {
  const initial = await page.evaluate(async () => {
    const wrapper = document.createElement("div");
    wrapper.style.width = "1000px";
    const p = document.createElement("p");
    p.id = "responsive-single-line";
    p.style.textAlign = "justify";
    p.innerHTML =
      "A responsive paragraph stays native while it fits, then uses total-fit breaking " +
      "at a narrow measure.";
    wrapper.append(p);
    document.getElementById("host")!.append(wrapper);
    const before = { html: p.innerHTML, style: p.getAttribute("style") };
    let relayouts = 0;
    const controller = window.__justif.justify(p, {
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
      onRelayout: () => relayouts++,
    });
    await controller.ready;
    Object.assign(window, { __singleLineCase: { wrapper, p, controller, before, relayouts: () => relayouts } });
    return {
      enhanced: p.hasAttribute("data-justif"),
      html: p.innerHTML,
      style: p.getAttribute("style"),
      before,
      relayouts,
    };
  });
  expect(initial.enhanced).toBe(false);
  expect({ html: initial.html, style: initial.style }).toEqual(initial.before);
  expect(initial.relayouts).toBe(0);

  await page.evaluate(() => {
    const c = (window as unknown as { __singleLineCase: { wrapper: HTMLElement } }).__singleLineCase;
    c.wrapper.style.width = "230px";
  });
  await page.waitForFunction(() =>
    document.getElementById("responsive-single-line")!.hasAttribute("data-justif"),
  );
  const narrow = await page.evaluate(() => {
    const p = document.getElementById("responsive-single-line")!;
    return {
      lines: window.__justifLines(p).lines.length,
      relayouts: (
        window as unknown as { __singleLineCase: { relayouts(): number } }
      ).__singleLineCase.relayouts(),
    };
  });
  expect(narrow.lines).toBeGreaterThan(1);
  expect(narrow.relayouts).toBe(1);

  await page.evaluate(() => {
    const c = (window as unknown as { __singleLineCase: { wrapper: HTMLElement } }).__singleLineCase;
    c.wrapper.style.width = "1000px";
  });
  await page.waitForFunction(
    () => !document.getElementById("responsive-single-line")!.hasAttribute("data-justif"),
  );
  const wideAgain = await page.evaluate(() => {
    const c = (
      window as unknown as {
        __singleLineCase: {
          wrapper: HTMLElement;
          p: HTMLElement;
          controller: { destroy(): void };
          before: { html: string; style: string | null };
          relayouts(): number;
        };
      }
    ).__singleLineCase;
    const out = {
      html: c.p.innerHTML,
      style: c.p.getAttribute("style"),
      before: c.before,
      relayouts: c.relayouts(),
    };
    c.controller.destroy();
    c.wrapper.remove();
    return out;
  });
  expect({ html: wideAgain.html, style: wideAgain.style }).toEqual(wideAgain.before);
  expect(wideAgain.relayouts).toBe(2);
});

test("lastLineMinWidth never renders a shorter ending than OFF (real-text sweep)", async ({ page }) => {
  // Regression for the bounded-fallback plateau inversion: capped ending
  // costs tie, and before the compare-and-pick fallback the tie resolved
  // against a different candidate set than OFF's, sometimes choosing
  // strictly shorter endings (found by review at exactly these widths —
  // mock-measure unit sweeps never reproduced it, real fonts required).
  const results = await page.evaluate(async () => {
    const text = document.querySelectorAll("#host p")[1]!.textContent!;
    const host = document.getElementById("host")!;
    const endingWidth = async (widthPx: number, opts: object) => {
      const p = document.createElement("p");
      p.textContent = text;
      p.style.cssText = `width: ${widthPx}px; text-align: justify;`;
      host.append(p);
      const ctl = window.__justif.justify(p, {
        hyphenate: window.__justif.hyphenateEnUS,
        protrusion: false,
        hangingPunctuation: "none",
        expansion: false,
        ...opts,
      });
      await ctl.ready;
      const g = window.__justifLines(p);
      const last = g.lines[g.lines.length - 1]!;
      const w = last.right - last.left;
      ctl.destroy();
      p.remove();
      return w;
    };
    const out: Array<{ label: string; off: number; on: number }> = [];
    for (const { w, tracking } of [
      { w: 340, tracking: true },
      { w: 460, tracking: false },
      { w: 520, tracking: false },
    ]) {
      for (const v of [0.5, 0.75, 1]) {
        // Explicit 0: the option now DEFAULTS to 0.33, so an empty options
        // object is not an off baseline.
        const off = await endingWidth(w, { tracking, lastLineMinWidth: 0 });
        const on = await endingWidth(w, { tracking, lastLineMinWidth: v });
        out.push({ label: `w=${w} tracking=${tracking} v=${v}`, off, on });
      }
    }
    return out;
  });
  for (const { label, off, on } of results) {
    expect.soft(on, label).toBeGreaterThanOrEqual(off - 0.5);
  }
});

test("models inline padding (enhances); still bails on margins and box-decoration-break: clone", async ({ page }) => {
  const results = await page.evaluate(async () => {
    const attempt = async (style: string) => {
      const p = document.createElement("p");
      p.innerHTML =
        `Some prose with <code style="${style}">padded(code)</code> in the model, ` +
        "repeated long enough that the paragraph would certainly wrap across several lines.";
      document.getElementById("host")!.append(p);
      const ctl = window.__justif.justify(p);
      await ctl.ready;
      const took = p.hasAttribute("data-justif");
      ctl.destroy();
      p.remove();
      return took;
    };
    return {
      padding: await attempt("padding: 0 4px"),
      border: await attempt("border: 1px solid"),
      margin: await attempt("margin: 0 4px"),
      clone: await attempt(
        "padding: 0 4px; box-decoration-break: clone; -webkit-box-decoration-break: clone",
      ),
    };
  });
  expect(results.padding).toBe(true);
  expect(results.border).toBe(true);
  expect(results.margin).toBe(false);
  expect(results.clone).toBe(false);
});

test("onSkip reports one reason per declined paragraph", async ({ page }) => {
  const reasons = await page.evaluate(async () => {
    const cases: Array<[string, () => HTMLElement]> = [
      [
        "margin",
        () => {
          const p = document.createElement("p");
          p.innerHTML = 'Text with a <code style="margin: 0 4px">chip</code> that has margins.';
          return p;
        },
      ],
      [
        "transform",
        () => {
          // `capitalize` is the one text-transform still out of scope: what it
          // renders depends on where a word starts, and words are measured in
          // isolation. uppercase/lowercase are measured, not skipped.
          const p = document.createElement("p");
          p.style.textTransform = "capitalize";
          p.textContent = "Transformed paragraph text renders different glyphs.";
          return p;
        },
      ],
      [
        "stretch",
        () => {
          const p = document.createElement("p");
          p.style.fontStretch = "75%";
          p.textContent = "A condensed paragraph is outside the expansion model.";
          return p;
        },
      ],
      [
        "br",
        () => {
          const p = document.createElement("p");
          p.innerHTML = "Line one<br>line two.";
          return p;
        },
      ],
      [
        "fine",
        () => {
          const p = document.createElement("p");
          p.textContent = "A perfectly ordinary paragraph of justified prose.";
          return p;
        },
      ],
    ];
    const host = document.getElementById("host")!;
    const byId = new Map<string, HTMLElement>();
    for (const [id, make] of cases) {
      const el = make();
      el.style.width = "300px";
      host.append(el);
      byId.set(id, el);
    }
    const skips: Record<string, string> = {};
    const ctl = window.__justif.justify([...byId.values()], {
      onSkip: (el: HTMLElement, reason: string) => {
        for (const [id, candidate] of byId) if (candidate === el) skips[id] = reason;
      },
    } as object);
    await ctl.ready;
    const enhancedFine = byId.get("fine")!.hasAttribute("data-justif");
    const enhancedBr = byId.get("br")!.hasAttribute("data-justif");
    ctl.destroy();
    for (const el of byId.values()) el.remove();
    return { skips, enhancedFine, enhancedBr };
  });
  expect(reasons.enhancedFine).toBe(true);
  expect(reasons.enhancedBr).toBe(true);
  expect(reasons.skips["fine"]).toBeUndefined();
  expect(reasons.skips["br"]).toBeUndefined();
  expect(reasons.skips["margin"]).toContain("margin");
  expect(reasons.skips["transform"]).toContain("text-transform");
  expect(reasons.skips["stretch"]).toContain("font-stretch");
});

test("hard breaks retain native structure, empty lines, and trailing-break height", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const p = document.createElement("p");
    p.style.cssText = "width:520px;line-height:24px;margin:0;text-align-last:center";
    p.innerHTML =
      '<span id="hard-break-inline" style="padding:0 3px;border:1px solid transparent">' +
      'Alpha beta gamma <br data-token="kept"> delta epsilon zeta.</span>' +
      "<br><br>Tail.<br>";
    document.getElementById("host")!.append(p);
    const originalHTML = p.innerHTML;
    const nativeText = p.innerText;
    const nativeHeight = p.getBoundingClientRect().height;

    const ctl = window.__justif.justify(p, {
      expansion: false,
      tracking: false,
      protrusion: false,
      hangingPunctuation: "none",
      lastLineMinWidth: 0,
    });
    await ctl.ready;
    const enhancedHTML = p.innerHTML;
    const enhancedHeight = p.getBoundingClientRect().height;
    const segmentTexts = [...p.querySelectorAll<HTMLElement>(".justif-seg")].map(
      (segment) => segment.textContent ?? "",
    );
    const output = {
      enhanced: p.hasAttribute("data-justif"),
      brCount: p.querySelectorAll("br").length,
      markedNested:
        p.querySelector("#hard-break-inline > br[data-token=kept]") !== null,
      nativeText,
      enhancedText: p.innerText,
      textAlignLast: getComputedStyle(p).textAlignLast,
      nativeHeight,
      enhancedHeight,
      trailingSpaceInSegment: segmentTexts.some((text) => /\s$/.test(text)),
      enhancedHTML,
    };
    ctl.destroy();
    return {
      ...output,
      restoredHTML: p.innerHTML,
      originalHTML,
    };
  });

  expect(result.enhanced).toBe(true);
  expect(result.brCount).toBe(4);
  expect(result.markedNested).toBe(true);
  expect(result.enhancedText).toBe(result.nativeText);
  expect(result.textAlignLast).toBe("center");
  expect(result.enhancedHeight).toBeCloseTo(result.nativeHeight, 1);
  expect(result.trailingSpaceInSegment).toBe(false);
  expect(result.enhancedHTML).not.toBe(result.originalHTML);
  expect(result.restoredHTML).toBe(result.originalHTML);
});

test("author NBSP indentation stays fixed when a hard-break segment soft-wraps", async ({
  page,
}) => {
  const sourceText = await page.evaluate(async () => {
    await document.fonts.load('16px "Junicode"');
    const p = document.createElement("p");
    p.id = "hard-break-author-nbsp";
    // Keep the first correction parked so the test observes the provisional
    // DOM too. Scrolling it into view below promotes the measured correction.
    p.style.cssText =
      'width:160px;margin:3000px 0 0;font:16px/1.45 "Junicode",Georgia,serif;' +
      "text-align:justify;padding:0;border:0";
    p.innerHTML =
      "Prelude.<br data-hard>" +
      "\u00A0\u00A0\u00A0\u00A0With gently smiling jaws!”";
    document.getElementById("host")!.replaceChildren(p);
    const sourceText = p.innerText;
    const j = window.__justif;
    j.controller = j.justify(p, { hyphenate: j.hyphenateEnUS });
    await j.controller.ready;
    return sourceText;
  });

  const readState = () =>
    page.evaluate(() => {
      const p = document.getElementById("hard-break-author-nbsp")!;
      const rectOf = (needle: string): DOMRect => {
        const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          const at = (node.nodeValue ?? "").indexOf(needle);
          if (at < 0) continue;
          range.setStart(node, at);
          range.setEnd(node, at + needle.length);
          return range.getBoundingClientRect();
        }
        throw new Error(`missing text: ${needle}`);
      };
      const box = p.getBoundingClientRect();
      const cs = getComputedStyle(p);
      const contentLeft =
        box.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
      const withRect = rectOf("With");
      const jawsRect = rectOf("jaws!”");
      const fixed = [...p.querySelectorAll<HTMLElement>(".justif-seg")].find((segment) =>
        (segment.textContent ?? "").startsWith("\u00A0\u00A0\u00A0\u00A0With"),
      )!;
      const adjustable = [...p.querySelectorAll<HTMLElement>(".justif-seg")].find(
        (segment) => (segment.textContent ?? "").includes("gently smiling"),
      )!;
      return {
        enhanced: p.hasAttribute("data-justif"),
        brCount: p.querySelectorAll("br[data-hard]").length,
        lines: window.__justifLines(p).lines.length,
        renderedText: p.innerText,
        indent: withRect.left - contentLeft,
        nextLineDelta: jawsRect.top - withRect.top,
        fixedText: fixed.textContent,
        fixedWordSpacing: parseFloat(getComputedStyle(fixed).wordSpacing),
        adjustableWordSpacing: parseFloat(getComputedStyle(adjustable).wordSpacing),
      };
    });

  const provisional = await readState();

  await page.locator("#hard-break-author-nbsp").evaluate((p) => p.scrollIntoView());
  await page.waitForFunction(() => {
    const segments = [
      ...document.querySelectorAll<HTMLElement>("#hard-break-author-nbsp .justif-seg"),
    ];
    // Wait for the soft wrap to have happened; the settling itself is what
    // waitForQuiescence below is for. This used to require a zero end margin,
    // which stopped being true once protrusion was measured from the font — a
    // line ending mid-sentence now carries its own small hang.
    return segments.some((segment) => (segment.textContent ?? "").includes("gently smiling"));
  });
  await waitForQuiescence(page, "#hard-break-author-nbsp");

  const settled = await readState();

  for (const state of [provisional, settled]) {
    expect.soft(state.enhanced).toBe(true);
    expect.soft(state.brCount).toBe(1);
    expect.soft(state.lines).toBe(3); // prelude + two internally wrapped verse lines
    expect.soft(state.renderedText).toBe(sourceText);
    expect.soft(state.fixedText).toBe("\u00A0\u00A0\u00A0\u00A0With");
    expect.soft(state.fixedWordSpacing).toBeCloseTo(0, 3);
    expect.soft(state.adjustableWordSpacing).toBeGreaterThan(1);
    expect.soft(state.indent).toBeGreaterThan(12);
    expect.soft(state.indent).toBeLessThan(30);
    expect.soft(state.nextLineDelta).toBeGreaterThan(10);
  }
});

test("author NBSP and NNBSP boxes keep authored spacing and inline ancestry", async ({
  page,
}) => {
  await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "author-no-break-boxes";
    p.style.cssText = "width:245px;word-spacing:2px";
    p.innerHTML =
      "The reference <em>Fig.\u00A07</em> stays intact while the numbered note " +
      "No.\u202F12 remains together in justified prose across several ordinary lines.";
    document.getElementById("host")!.replaceChildren(p);
    const j = window.__justif;
    j.controller = j.justify(p, { hyphenate: j.hyphenateEnUS });
    await j.controller.ready;
  });
  await waitForQuiescence(page, "#author-no-break-boxes");

  const result = await page.evaluate(() => {
    const p = document.getElementById("author-no-break-boxes")!;
    const fixed = [...p.querySelectorAll<HTMLElement>(".justif-seg")]
      .filter((segment) => /[\u00A0\u202F]/.test(segment.textContent ?? ""))
      .map((segment) => ({
        text: segment.textContent,
        wordSpacing: parseFloat(getComputedStyle(segment).wordSpacing),
        parent: segment.parentElement?.tagName,
      }));
    const rectCount = (needle: string): number => {
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const at = (node.nodeValue ?? "").indexOf(needle);
        if (at < 0) continue;
        range.setStart(node, at);
        range.setEnd(node, at + needle.length);
        return range.getClientRects().length;
      }
      return 0;
    };
    return {
      fixed,
      emCount: p.querySelectorAll("em").length,
      nbspRects: rectCount("Fig.\u00A07"),
      narrowRects: rectCount("No.\u202F12"),
    };
  });

  expect(result.fixed).toEqual([
    { text: "Fig.\u00A07", wordSpacing: 2, parent: "EM" },
    { text: "No.\u202F12", wordSpacing: 2, parent: "P" },
  ]);
  expect(result.emCount).toBe(1);
  expect(result.nbspRects).toBe(1);
  expect(result.narrowRects).toBe(1);
});

test("a divergent-NBSP font's run-boundary space renders one space wide", async ({
  page,
}) => {
  // The space at a styling-run boundary renders as U+00A0 so the boundary can
  // never become a stray wrap point, and the model prices it as an ordinary
  // space. Charter, Hoefler Text, Geneva and Skia each give U+00A0 an advance
  // of its own, and the boundary then reads as a hole (or a collision) while
  // the corrective pass pays for it out of every other gap on the line.
  // #nbsp-host carries the font stack. WebKit renders U+00A0 with the space
  // glyph outright — canvas and DOM agree there, nothing to correct, skip.
  const surplus = await page.evaluate(() => {
    const style = getComputedStyle(document.getElementById("p-nbsp")!);
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = `${style.fontSize} ${style.fontFamily}`;
    const gap = (separator: string): number =>
      ctx.measureText(`n${separator}n`).width - 2 * ctx.measureText("n").width;
    return gap("\u00A0") - gap(" ");
  });
  test.skip(Math.abs(surplus) < 1, "no font here gives U+00A0 an advance of its own");

  await enhance(page, {}, "#nbsp-host p");
  await waitForQuiescence(page, "#nbsp-host");

  const measured = await page.evaluate(() => {
    const segments = [...document.querySelectorAll<HTMLElement>("#nbsp-host .justif-seg")];
    const range = document.createRange();
    for (let i = 1; i < segments.length; i++) {
      const text = segments[i]!.textContent ?? "";
      // An interior space of the SAME segment is the exact comparison: it
      // carries this segment's word-spacing and letter-spacing too, so only
      // the two separators' glyph advances differ.
      const interior = text.indexOf(" ", 1);
      if (text.charCodeAt(0) !== 0xa0 || interior < 0) continue;
      const node = segments[i]!.firstChild as Text;
      const previous = segments[i - 1]!.getBoundingClientRect();
      range.setStart(node, 1);
      range.setEnd(node, 2);
      const afterBoundary = range.getBoundingClientRect();
      // A boundary the breaker turned into a line break renders no NBSP gap.
      if (Math.abs(afterBoundary.top - previous.top) > 1) continue;
      range.setStart(node, interior);
      range.setEnd(node, interior + 1);
      return {
        boundary: afterBoundary.left - previous.right,
        interior: range.getBoundingClientRect().width,
      };
    }
    return null;
  });

  expect(measured).not.toBeNull();
  expect(measured!.boundary).toBeCloseTo(measured!.interior, 0);
});

test("fixed no-break segments preserve dash-junction word joiners on both sides", async ({
  page,
}) => {
  const sourceText = await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "fixed-dash-junctions";
    p.style.width = "310px";
    p.innerHTML =
      "The entry prefix—<em>Fig.\u00A07</em> stays indivisible, while the exit " +
      "<em>No.\u202F12—</em>suffix also remains intact in justified prose.";
    document.getElementById("host")!.replaceChildren(p);
    const source = p.textContent ?? "";
    const j = window.__justif;
    j.controller = j.justify(p, { hyphenate: j.hyphenateEnUS });
    await j.controller.ready;
    return source;
  });
  await waitForQuiescence(page, "#fixed-dash-junctions");

  const result = await page.evaluate(() => {
    const p = document.getElementById("fixed-dash-junctions")!;
    const raw = p.textContent ?? "";
    return {
      raw,
      joiners: raw.match(/\u2060/g)?.length ?? 0,
      entryProtected: raw.includes("prefix—\u2060Fig.\u00A07"),
      exitProtected: raw.includes("No.\u202F12—\u2060suffix"),
      fixedSegments: [...p.querySelectorAll<HTMLElement>(".justif-seg")]
        .filter((segment) => /[\u00A0\u202F]/.test(segment.textContent ?? ""))
        .map((segment) => segment.textContent),
    };
  });

  expect(result.joiners).toBe(2);
  expect(result.entryProtected).toBe(true);
  expect(result.exitProtected).toBe(true);
  expect(result.raw.replaceAll("\u2060", "")).toBe(sourceText);
  expect(result.fixedSegments).toEqual(["\u2060Fig.\u00A07", "No.\u202F12—"]);
});

test("hidden hard breaks are ignored while clear behavior stays native", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const hidden = document.createElement("p");
    hidden.style.width = "220px";
    hidden.innerHTML =
      "Alpha beta gamma delta <br data-hidden style='display:none'> epsilon zeta eta theta " +
      "iota kappa lambda mu nu xi omicron pi rho sigma tau.";
    const clear = document.createElement("p");
    clear.style.width = "220px";
    clear.innerHTML = "Alpha beta<br style='clear:both'>gamma delta.";
    document.getElementById("host")!.append(hidden, clear);
    const hiddenText = hidden.innerText;
    const skips = new Map<HTMLElement, string>();
    const ctl = window.__justif.justify([hidden, clear], {
      lastLineMinWidth: 0,
      onSkip: (paragraph: HTMLElement, reason: string) => skips.set(paragraph, reason),
    } as object);
    await ctl.ready;
    const output = {
      hiddenEnhanced: hidden.hasAttribute("data-justif"),
      hiddenBreakCount: hidden.querySelectorAll("br").length,
      hiddenTextPreserved: hidden.innerText === hiddenText,
      hiddenSkip: skips.get(hidden),
      clearEnhanced: clear.hasAttribute("data-justif"),
      clearSkip: skips.get(clear),
    };
    ctl.destroy();
    return output;
  });

  expect(result.hiddenEnhanced).toBe(true);
  expect(result.hiddenBreakCount).toBe(0);
  expect(result.hiddenTextPreserved).toBe(true);
  expect(result.hiddenSkip).toBeUndefined();
  expect(result.clearEnhanced).toBe(false);
  expect(result.clearSkip).toContain("clear");
});

test("a leading hard break consumes first-line indentation", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const p = document.createElement("p");
    p.style.cssText = "width:200px;text-indent:100px;line-height:24px;margin:0";
    p.innerHTML = "<br>Alpha beta gamma delta";
    document.getElementById("host")!.append(p);
    const nativeHeight = p.getBoundingClientRect().height;
    const ctl = window.__justif.justify(p, {
      expansion: false,
      tracking: false,
      protrusion: false,
      hangingPunctuation: "none",
      lastLineMinWidth: 0,
    });
    await ctl.ready;
    return {
      enhanced: p.hasAttribute("data-justif"),
      brCount: p.querySelectorAll("br").length,
      textLines: window.__justifLines(p).lines.length,
      nativeHeight,
      enhancedHeight: p.getBoundingClientRect().height,
    };
  });

  expect(result.enhanced).toBe(true);
  expect(result.brCount).toBe(1);
  expect(result.textLines).toBe(1);
  expect(result.enhancedHeight).toBeCloseTo(result.nativeHeight, 1);
});

test("hard-break paragraphs re-layout on resize without losing their breaks", async ({
  page,
}) => {
  const before = await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "hard-break-resize";
    p.style.width = "440px";
    p.innerHTML =
      "The first forced segment contains enough ordinary prose to choose several balanced " +
      "lines when the available measure changes.<br data-hard>" +
      "The second segment independently chooses its lines while the authored break between " +
      "the two passages remains a real element.";
    document.getElementById("host")!.replaceChildren(p);
    const sourceText = p.innerText;
    const j = window.__justif;
    j.controller = j.justify(p, {
      expansion: false,
      tracking: false,
      protrusion: false,
      hangingPunctuation: "none",
      lastLineMinWidth: 0,
    });
    await j.controller.ready;
    return {
      lines: window.__justifLines(p).lines.length,
      sourceText,
    };
  });
  await waitForQuiescence(page, "#hard-break-resize");

  await page.evaluate(() => {
    document.getElementById("hard-break-resize")!.style.width = "230px";
  });
  await page.waitForFunction(
    (previousLines) =>
      window.__justifLines(document.getElementById("hard-break-resize")!).lines.length >
      previousLines,
    before.lines,
  );
  await waitForQuiescence(page, "#hard-break-resize");

  const after = await page.evaluate(() => {
    const p = document.getElementById("hard-break-resize")!;
    const geometry = window.__justifLines(p);
    return {
      enhanced: p.hasAttribute("data-justif"),
      brCount: p.querySelectorAll("br[data-hard]").length,
      text: p.innerText,
      lines: geometry.lines.length,
      maxOverflow: Math.max(
        ...geometry.lines.map((line) => line.right - geometry.contentRight),
      ),
    };
  });

  expect(after.enhanced).toBe(true);
  expect(after.brCount).toBe(1);
  expect(after.text).toBe(before.sourceText);
  expect(after.lines).toBeGreaterThan(before.lines);
  expect(after.maxOverflow).toBeLessThan(0.75);
});

test("hard-break segments keep their global line offset beside a drop cap", async ({
  page,
}) => {
  await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      #dropcap-hard-break {
        width: 356px;
        margin: 0;
        font: 17.6px/24.3px Georgia, serif;
        text-align: justify;
      }
      #dropcap-hard-break::first-letter {
        float: left;
        padding-right: 6px;
        font-size: 70px;
        line-height: 0.8;
      }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "dropcap-hard-break";
    p.innerHTML =
      "Among friends,<br data-hard>none deserves to be more accurately developed " +
      "than the tendency to break and control the violence of faction.";
    document.getElementById("host")!.append(p);
    const ctl = window.__justif.justify(p, { lastLineMinWidth: 0 });
    await ctl.ready;
  });
  await waitForQuiescence(page, "#dropcap-hard-break");

  const result = await page.evaluate(() => {
    const p = document.getElementById("dropcap-hard-break")!;
    const box = p.getBoundingClientRect();
    const afterBreak = [...p.querySelectorAll<HTMLElement>(".justif-seg")].find((segment) =>
      (segment.textContent ?? "").trimStart().startsWith("none"),
    );
    return {
      enhanced: p.hasAttribute("data-justif"),
      brCount: p.querySelectorAll("br[data-hard]").length,
      left: box.left,
      afterBreakLeft: afterBreak?.getBoundingClientRect().left,
    };
  });

  expect(result.enhanced).toBe(true);
  expect(result.brCount).toBe(1);
  expect(result.afterBreakLeft).toBeGreaterThan(result.left + 40);
});

test("text-align-last justify sets every hard-terminated segment as a rectangle", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const p = document.createElement("p");
    p.style.cssText = "text-align:justify;text-align-last:justify";
    p.innerHTML =
      "Alpha beta gamma delta epsilon<br data-hard>Alpha beta gamma delta epsilon";
    document.getElementById("host")!.append(p);
    p.style.textAlignLast = "auto";
    const range = document.createRange();
    range.selectNodeContents(p.firstChild!);
    p.style.width = `${range.getBoundingClientRect().width + 10}px`;
    p.style.textAlignLast = "justify";
    const originalStyle = p.getAttribute("style");
    const ctl = window.__justif.justify(p, {
      expansion: false,
      tracking: false,
      protrusion: false,
      hangingPunctuation: "none",
      lastLineMinWidth: 0,
    });
    await ctl.ready;
    const geometry = window.__justifLines(p);
    const output = {
      enhanced: p.hasAttribute("data-justif"),
      brCount: p.querySelectorAll("br[data-hard]").length,
      textAlignLast: getComputedStyle(p).textAlignLast,
      gaps: geometry.lines.map((line) => geometry.contentRight - line.right),
    };
    ctl.destroy();
    return {
      ...output,
      restoredStyle: p.getAttribute("style"),
      originalStyle,
    };
  });

  expect(result.enhanced).toBe(true);
  expect(result.brCount).toBe(1);
  expect(result.textAlignLast).toBe("left");
  expect(result.gaps).toHaveLength(2);
  for (const gap of result.gaps) expect(Math.abs(gap)).toBeLessThan(0.75);
  expect(result.restoredStyle).toBe(result.originalStyle);
});

test("padded inline chips justify flush, and the padding actually renders", async ({ page }) => {
  await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "chipflush";
    p.style.width = "260px";
    p.innerHTML =
      'Inside the <code style="font-family: \'Courier New\'; padding: 0 4px">.git/magritte</code> directory you will find the ' +
      'state files, and the <code style="font-family: \'Courier New\'; padding: 0 6px">config.toml</code> file besides holds ' +
      "every option the tool understands, written plainly for people.";
    document.getElementById("host")!.append(p);
    const ctl = window.__justif.justify(p, { protrusion: false, hangingPunctuation: "none", expansion: false });
    await ctl.ready;
  });
  await waitForQuiescence(page, "#chipflush");
  const r = await page.evaluate(() => {
    const p = document.getElementById("chipflush")!;
    const g = window.__justifLines(p);
    const chips = [...p.querySelectorAll("code")].map((code) => {
      const range = document.createRange();
      range.selectNodeContents(code);
      const box = code.getBoundingClientRect();
      return {
        boxTop: box.top,
        boxRight: box.right,
        boxWidth: box.width,
        textWidth: range.getBoundingClientRect().width,
        pad: parseFloat(getComputedStyle(code).paddingLeft) * 2,
      };
    });
    return { enhanced: p.hasAttribute("data-justif"), g, chips };
  });
  expect(r.enhanced).toBe(true);
  expect(r.g.lines.length).toBeGreaterThan(3);
  for (let i = 0; i < r.g.lines.length - 1; i++) {
    const line = r.g.lines[i]!;
    // Text rects exclude a chip's trailing padding: a line ending in a chip
    // is flush at the chip's BORDER box. Lines ending in plain text keep the
    // standard sub-0.5px flushness.
    const chipRights = r.chips
      .filter((c) => Math.abs(c.boxTop - line.top) < 6)
      .map((c) => c.boxRight);
    const endsInChip = chipRights.some((cr) => cr > line.right);
    const right = Math.max(line.right, ...chipRights);
    const deficit = r.g.contentRight - right;
    expect
      .soft(deficit, `line ${i}: "${line.texts.join(" ").slice(0, 40)}"`)
      .toBeLessThan(endsInChip ? 2.0 : 0.5);
    expect.soft(deficit, `line ${i} overflow`).toBeGreaterThan(-0.5);
  }
  // Each chip's border box exceeds its glyph run by its horizontal padding
  // (less the ≤~2px corrective end margin when the chip closes a line).
  expect(r.chips.length).toBe(2);
  for (const chip of r.chips) {
    expect(chip.boxWidth - chip.textWidth).toBeGreaterThan(chip.pad - 2.5);
    expect(chip.boxWidth - chip.textWidth).toBeLessThan(chip.pad + 0.5);
  }
});

test("spaces at font-family boundaries never shrink below natural width", async ({ page }) => {
  // Sweep measures so at least one chip line lands on a SHRUNKEN line
  // (glueRatio < 0): plain gaps there compress, but the gaps flanking the
  // chip must hold their natural width (boundaryShrink 0 default). The
  // chip is styled halo-only (no padding), like sites that predate the
  // padding support.
  const out = await page.evaluate(async () => {
    const results: Array<{
      width: number;
      natural: number;
      shrunkPlainGaps: number;
      minBoundaryGap: number;
    }> = [];
    const p = document.createElement("p");
    p.id = "rigidgaps";
    document.getElementById("host")!.append(p);
    for (const width of [200, 215, 230, 245, 260, 275]) {
      p.style.width = `${width}px`;
      p.innerHTML =
        "Something in the manner of the <code style=\"font-family: 'Courier New'\">.git/magritte</code> directory holds the whole " +
        "recorded state of the machinery, and everything else follows from it plainly.";
      const ctl = window.__justif.justify(p, {
        protrusion: false,
        hangingPunctuation: "none",
        expansion: false,
        tracking: false,
      });
      await ctl.ready;
      // Natural space width in the paragraph's own font context.
      const probe = document.createElement("span");
      probe.style.cssText = "position:absolute;visibility:hidden;white-space:pre";
      probe.textContent = "x x";
      p.append(probe);
      const t = probe.firstChild as Text;
      const range = document.createRange();
      range.setStart(t, 1);
      range.setEnd(t, 2);
      const natural = range.getBoundingClientRect().width;
      probe.remove();

      // Word rects, grouped into lines, with their source element noted.
      const rects: Array<{ mono: boolean; top: number; left: number; right: number }> = [];
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      for (let n; (n = walker.nextNode()); ) {
        const text = n.textContent ?? "";
        const mono = (n.parentElement?.closest("code") ?? null) !== null;
        for (const m of text.matchAll(/[^\s\u2060]+/g)) {
          range.setStart(n, m.index);
          range.setEnd(n, m.index + m[0].length);
          const b = range.getBoundingClientRect();
          if (b.width > 0) rects.push({ mono, top: b.top, left: b.left, right: b.right });
        }
      }
      rects.sort((a, b) => (Math.abs(a.top - b.top) < 4 ? a.left - b.left : a.top - b.top));
      let shrunkPlainGaps = 0;
      let minBoundaryGap = Infinity;
      for (let i = 1; i < rects.length; i++) {
        const prev = rects[i - 1]!;
        const cur = rects[i]!;
        if (Math.abs(prev.top - cur.top) >= 4) continue;
        const gap = cur.left - prev.right;
        if (prev.mono !== cur.mono) minBoundaryGap = Math.min(minBoundaryGap, gap);
        else if (gap < natural - 0.3) shrunkPlainGaps++;
      }
      results.push({ width, natural, shrunkPlainGaps, minBoundaryGap });
      ctl.destroy();
    }
    p.remove();
    return results;
  });
  // The sweep must actually exercise shrink somewhere, or this proves nothing.
  expect(out.some((r) => r.shrunkPlainGaps > 0)).toBe(true);
  for (const r of out) {
    if (!Number.isFinite(r.minBoundaryGap)) continue; // chip sat at a line edge
    expect
      .soft(r.minBoundaryGap, `boundary gap at width ${r.width}`)
      .toBeGreaterThan(r.natural - 0.3);
  }
});

test("white-space: nowrap inline elements never break across lines", async ({ page }) => {
  const out = await page.evaluate(async () => {
    const results: number[] = [];
    const p = document.createElement("p");
    document.getElementById("host")!.append(p);
    for (const width of [170, 200, 230, 260]) {
      p.style.width = `${width}px`;
      p.innerHTML =
        'Press <kbd style="font-family: \'Courier New\'; white-space: nowrap; padding: 0 3px">ctrl shift comma</kbd> or else ' +
        "choose from among the common options offered in the menu just below it.";
      const ctl = window.__justif.justify(p, { protrusion: false, hangingPunctuation: "none", expansion: false });
      await ctl.ready;
      const kbd = p.querySelector("kbd")!;
      const range = document.createRange();
      range.selectNodeContents(kbd);
      const tops = new Set(
        [...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top)),
      );
      results.push(tops.size);
      ctl.destroy();
    }
    p.remove();
    return results;
  });
  for (const lineCount of out) expect(lineCount).toBe(1);
});

test("a padded element breaking across lines keeps slice semantics and flush lines", async ({ page }) => {
  await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "slicepad";
    p.style.width = "240px";
    p.innerHTML =
      'The phrase <span style="padding: 0 5px; background: #eee">wraps across several rendered ' +
      "lines happily</span> while the paragraph itself keeps every full line flush at the margin.";
    document.getElementById("host")!.append(p);
    const ctl = window.__justif.justify(p, { protrusion: false, hangingPunctuation: "none", expansion: false });
    await ctl.ready;
  });
  await waitForQuiescence(page, "#slicepad");
  const r = await page.evaluate(() => {
    const p = document.getElementById("slicepad")!;
    // The padded source span is cloned ONCE and wraps whole; its segment
    // children tell us which lines it fragments across. (getClientRects on
    // the clone itself under-reports fragments in Chromium.)
    const span = [...p.querySelectorAll("span")].find(
      (s) => !s.classList.contains("justif-seg") && !s.classList.contains("justif-hyphen"),
    )!;
    const fragmentTops = new Set(
      [...span.querySelectorAll(".justif-seg")].map((s) =>
        Math.round(s.getBoundingClientRect().top),
      ),
    );
    return {
      enhanced: p.hasAttribute("data-justif"),
      spanClones: [...p.querySelectorAll("span")].filter(
        (s) => !s.classList.contains("justif-seg") && !s.classList.contains("justif-hyphen"),
      ).length,
      fragments: fragmentTops.size,
      g: window.__justifLines(p),
    };
  });
  expect(r.enhanced).toBe(true);
  expect(r.spanClones).toBe(1); // one element, one tab stop — never duplicated
  expect(r.fragments).toBeGreaterThan(1); // it really did break inside
  for (let i = 0; i < r.g.lines.length - 1; i++) {
    const line = r.g.lines[i]!;
    expect
      .soft(Math.abs(line.right - r.g.contentRight), `line ${i}: "${line.texts.join(" ").slice(0, 40)}"`)
      .toBeLessThan(0.5);
  }
});

test("re-justifies for a face that starts loading after the first layout", async ({ page }) => {
  // WebKit fires `loading` for a FontFace-API load but never `loadingdone`
  // (verified in all three engines), and the initial `fonts.load()` pass only
  // covers faces already named when justify() ran. A face that arrived after
  // that therefore reached no listener at all: the paragraph kept the
  // FALLBACK's line breaks and widths indefinitely, with no event to correct
  // it. `fonts.ready` after a `loading` event is the portable signal.
  const r = await page.evaluate(async () => {
    const FACE = "JunicodeArrivesLate";
    const host = document.getElementById("host")!;
    const p = document.createElement("p");
    // The face is NOT loaded yet, so this first justifies in the fallback.
    p.style.cssText = `font-family:"${FACE}", monospace;text-align:justify;width:300px`;
    p.textContent =
      "them the that this then they there their theme thence thermal took time " +
      "these those through thought thorough threshold therefore thereafter";
    host.append(p);

    const lines = (): string[] =>
      [...p.querySelectorAll<HTMLElement>(".justif-seg")].map((s) =>
        (s.textContent ?? "").trim(),
      );

    const controller = window.__justif.justify(p, { hyphenate: undefined });
    await controller.ready;
    const beforeLoad = lines();

    // The face arrives only now — after the controller has converged once.
    const face = new FontFace(FACE, 'url("/demo/fonts/Junicode-Roman.ttf")');
    document.fonts.add(face);
    await face.load();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const afterLoad = lines();
    controller.destroy();
    p.remove();
    return { beforeLoad, afterLoad };
  });
  // Junicode is far narrower than the monospace fallback, so a re-layout must
  // change how the words fall. Unchanged lines mean the load went unnoticed.
  expect(r.beforeLoad.length, "fixture did not produce a multi-line paragraph")
    .toBeGreaterThan(1);
  expect(r.afterLoad, "paragraph kept its fallback layout after the font arrived")
    .not.toEqual(r.beforeLoad);
});

test("tracking's letter-spacing does not cost ligatures", async ({ page }) => {
  const r = await page.evaluate(async () => {
    // Georgia has no common ligatures; use Junicode (fi/ffi/ffl) so the
    // width comparison actually detects ligation.
    const face = new FontFace("Junicode", 'url("/demo/fonts/Junicode-Roman.ttf")');
    document.fonts.add(await face.load());
    const p = document.createElement("p");
    p.style.fontFamily = "Junicode";
    p.textContent =
      "An afflicted official fills a difficult office efficiently, and the affliction " +
      "of officialdom fills every difficult office with efficient officials again.";
    document.getElementById("host")!.append(p);
    // expansion: false — a line set at font-stretch ≠ 100% would widen the
    // measured word relative to any 100%-stretch reference.
    const ctl = window.__justif.justify(p, { tracking: true, expansion: false, hyphenate: undefined });
    await ctl.ready;
    // Find a tracked segment containing an ffi word and measure the word.
    const seg = [...p.querySelectorAll<HTMLElement>(".justif-seg")].find(
      (el) => el.style.letterSpacing !== "" && /difficult|official|affliction|office/.test(el.textContent ?? ""),
    );
    let out: { ls: number; features: string; word: number; unligated: number } | null = null;
    if (seg) {
      const m = /difficult|official|affliction|office/.exec(seg.textContent ?? "")!;
      const range = document.createRange();
      const node = seg.firstChild as Text;
      range.setStart(node, m.index);
      range.setEnd(node, m.index + m[0].length);
      const word = range.getBoundingClientRect().width;
      // Unligated reference measured in the DOM with the segment's own
      // letter-spacing. (A canvas with ctx.letterSpacing is NOT a portable
      // reference: Chromium's canvas drops ligatures under letter-spacing,
      // but Firefox's and WebKit's keep them.)
      const ref = document.createElement("span");
      ref.style.cssText =
        `position:absolute;left:-9999px;white-space:pre;font:17px Junicode;` +
        `letter-spacing:${seg.style.letterSpacing};font-variant-ligatures:none;`;
      ref.textContent = m[0];
      document.body.append(ref);
      const unligated = ref.getBoundingClientRect().width;
      ref.remove();
      out = { ls: parseFloat(seg.style.letterSpacing), features: seg.style.fontFeatureSettings, word, unligated };
    }
    ctl.destroy();
    p.remove();
    return out;
  });
  expect(r).not.toBeNull();
  expect(r!.features).toContain('"liga"'); // Chromium serializes `"liga" 1` → `"liga"`
  // Ligated rendering is narrower than the unligated canvas equivalent.
  expect(r!.word).toBeLessThan(r!.unligated - 0.1);
});

test("measured protrusion converges on the webfont after a late load", async ({ page }) => {
  // Regression: measured tables are cached per font SPEC, which names only a
  // family — so a table measured before a webfont arrived describes the
  // FALLBACK's letterforms, and nothing in the key distinguishes the two.
  // remeasureAll() dropped the width and calibration caches on `loadingdone`
  // but not the optical one, so the library's headline pattern (justify from a
  // render-blocking script, converge when fonts land) left protrusion
  // permanently measured from Times. Both the measured cache and the composed
  // tables built from it have to go.
  // Re-layout is driven through refresh() rather than by waiting on
  // `loadingdone`, so the test isolates cache invalidation from how each
  // engine reports font loads — WebKit does not re-lay-out on its own here,
  // which affects widths as much as protrusion and is a separate concern.
  //
  // The control must come from a FRESH page: the measured-table cache is
  // module-level and survives destroy(), so a "justify with the font already
  // present" control run in the same context would read the very same stale
  // entry and agree with the bug.
  const run = async (loadFontFirst: boolean): Promise<number[]> =>
    page.evaluate(async (loadFirst) => {
      // A real face under a name nothing else has loaded, so a measurement
      // taken before it arrives necessarily sees the monospace fallback.
      const FACE = "JunicodeLateProtrusion";
      const late = new FontFace(FACE, 'url("/demo/fonts/Junicode-Roman.ttf")');
      const host = document.createElement("div");
      host.style.cssText =
        `width:300px;font:16px/1.6 "${FACE}", monospace;position:absolute;left:-9999px`;
      const p = document.createElement("p");
      p.style.cssText = "margin:0;text-align:justify";
      p.textContent = "them the that this then they there their theme thence thermal took";
      host.append(p);
      document.body.append(host);

      const settle = async (): Promise<void> => {
        document.fonts.add(late);
        await late.load();
        await document.fonts.ready;
      };
      if (loadFirst) await settle();

      const controller = window.__justif.justify([p], { hyphenate: undefined });
      await controller.ready;
      if (!loadFirst) {
        await settle();
        controller.refresh();
        await new Promise((r) => setTimeout(r, 400));
      }
      const left = p.getBoundingClientRect().left;
      const outdents = [...p.querySelectorAll<HTMLElement>(".justif-seg")]
        .slice(1)
        .map((s) => +(left - s.getBoundingClientRect().left).toFixed(2));
      controller.destroy();
      host.remove();
      return outdents;
    }, loadFontFirst);

  const converged = await run(false);
  await page.reload(); // fresh JS context ⇒ empty measured-table cache
  await page.waitForFunction(() => window.__ready === true);
  const groundTruth = await run(true);

  expect(converged, "protrusion did not converge on the late-loaded face").toEqual(groundTruth);
});

test("a paragraph's measured protrusion doesn't depend on its siblings' variants", async ({ page }) => {
  // Regression: measured tables describe a GLYPH SET, but the per-controller
  // cache of composed tables was keyed on family+weight+style only. Small caps
  // and lowercase share all three, so whichever variant a controller measured
  // first supplied the table for BOTH — a normal paragraph's protrusion moved
  // from 0.25px to 0.44px merely because a small-caps sibling shared its
  // controller. Junicode has true small caps, so the two really do measure
  // differently wherever the canvas can shape them; where it cannot (WebKit)
  // the caps run falls back to the tables, and either way each paragraph must
  // be unaffected by its siblings, which is all this asserts.
  const r = await page.evaluate(async () => {
    await document.fonts.load('16px "Junicode"');
    await document.fonts.load('small-caps 16px "Junicode"');
    const TEXT = "them the that this then they there their theme thence thermal";
    const make = (smallCaps: boolean): HTMLParagraphElement => {
      const p = document.createElement("p");
      p.style.cssText =
        `margin:0;text-align:justify${smallCaps ? ";font-variant-caps:small-caps" : ""}`;
      p.textContent = TEXT;
      return p;
    };
    // Outdents of a target paragraph, rendered either alone or beside a
    // paragraph of the other variant under the SAME controller.
    const outdents = async (smallCaps: boolean, withSibling: boolean): Promise<number[]> => {
      const host = document.createElement("div");
      host.style.cssText = 'width:300px;font:16px/1.6 "Junicode";position:absolute;left:-9999px';
      document.body.append(host);
      const target = make(smallCaps);
      const paras = withSibling ? [target, make(!smallCaps)] : [target];
      paras.forEach((p) => host.append(p));
      const controller = window.__justif.justify(paras, {
        hyphenate: undefined,
        hangingPunctuation: false,
      });
      await controller.ready;
      const left = target.getBoundingClientRect().left;
      const values = [...target.querySelectorAll<HTMLElement>(".justif-seg")]
        .slice(1) // the first line carries the paragraph indent, not a hang
        .map((s) => +(left - s.getBoundingClientRect().left).toFixed(2));
      controller.destroy();
      host.remove();
      return [...new Set(values)].sort((a, b) => a - b);
    };
    return {
      scAlone: await outdents(true, false),
      scWith: await outdents(true, true),
      normalAlone: await outdents(false, false),
      normalWith: await outdents(false, true),
    };
  });
  expect(r.scWith, "small-caps protrusion changed when a normal sibling shared the controller")
    .toEqual(r.scAlone);
  expect(r.normalWith, "normal protrusion changed when a small-caps sibling shared the controller")
    .toEqual(r.normalAlone);
});

test("measured protrusion keeps the table's non-Latin punctuation", async ({ page }) => {
  // Regression: a measured table REPLACED the generic one outright, but the
  // raster pass only forms opinions about the Latin characters it rasterizes.
  // The Arabic and Hebrew stops the generic table carries for pure-RTL
  // paragraphs have no candidate, and `protrusionCodes` has no inheritance
  // path to them either, so switching to measured values silently un-hung
  // them: an Arabic comma went from 2.3px to 0.02px. Characters the
  // measurement never examined must still fall back to the table.
  const r = await page.evaluate(async () => {
    // ON SCREEN, deliberately. The measured wrap-guarantee correction parks
    // until a paragraph is near the viewport, and canvas and DOM disagree about
    // Arabic shaping by a couple of pixels per line on some platforms — enough to
    // swamp a hang of half a pixel. Parked off-screen, this asserted the accuracy
    // of canvas Arabic metrics rather than the fall-through it is about.
    const host = document.createElement("div");
    host.style.cssText = "width:300px;font:16px/1.8 serif;direction:rtl";
    const p = document.createElement("p");
    p.style.cssText = "margin:0;text-align:justify";
    p.setAttribute("dir", "rtl");
    p.lang = "ar";
    p.textContent =
      "الطقس لطيف اليوم، والسماء صافية تماما، ونحن سعداء؟ الاطفال يلعبون في الحديقة، ثم يعودون الى البيت مساء، وينامون باكرا؟";
    host.append(p);
    document.body.append(host);
    const controller = window.__justif.justify([p], {
      hyphenate: undefined,
      hangingPunctuation: false,
    });
    await controller.ready;
    // Let the viewport observer report and the measured correction land.
    await new Promise((resolve) => setTimeout(resolve, 400));
    const box = p.getBoundingClientRect();
    // Justified lines only, selected by geometry rather than by position:
    // this is RTL, so a line STARTS at the right edge and ENDS at the left,
    // and any line that stops short of the full measure is ragged and has no
    // meaningful end edge to read.
    const out = [...p.querySelectorAll<HTMLElement>(".justif-seg")]
      .map((s) => ({
        el: s,
        text: (s.textContent ?? "").trim(),
        rect: s.getBoundingClientRect(),
      }))
      .filter((s) => s.rect.width >= box.width - 2)
      .map((s): [string, number, number] => [
        s.text.slice(-1),
        +(box.left - s.rect.left).toFixed(2),
        // What justif ASKED for, independent of how accurately this engine then
        // shapes the line: the line-end margin it wrote for the hang.
        parseFloat(getComputedStyle(s.el).marginInlineEnd) || 0,
      ]);
    controller.destroy();
    host.remove();
    return out;
  });
  // Whether a line actually ENDS on one of these marks depends on the engine's
  // Arabic shaping — Firefox fits this paragraph onto a single line, leaving
  // nothing to measure. Skip there rather than assert vacuously.
  const punctuated = r.filter(([end]) => "،؛؟۔".includes(end));
  test.skip(punctuated.length === 0, "engine's Arabic layout left no punctuated line end");
  // Every such line must hang its mark. Without the fall-through both readings
  // collapse to ~0.02px, i.e. flush. The declaration is asserted exactly; the ink
  // that lands, with the tolerance cross-engine Arabic shaping demands.
  for (const [end, hang, margin] of punctuated) {
    expect(margin, `line ending '${end}' was not asked to hang`).toBeLessThan(-0.3);
    expect(hang, `line ending '${end}' did not hang into the margin`).toBeGreaterThan(-0.8);
  }
});

test("a custom protrusion table bypasses canvas pixel readback", async ({ page }) => {
  const readbacks = await page.evaluate(async () => {
    const proto = CanvasRenderingContext2D.prototype;
    const original = proto.getImageData;
    let calls = 0;
    proto.getImageData = function (...args) {
      calls++;
      return original.apply(this, args as unknown as Parameters<typeof original>);
    };
    try {
      const p = document.createElement("p");
      p.style.cssText =
        "width:240px;text-align:justify;font:17px Georgia,serif";
      p.textContent =
        "A table-backed paragraph ends with punctuation, and carries enough text " +
        "to wrap onto several measured lines.";
      document.getElementById("host")!.replaceChildren(p);
      const controller = window.__justif.justify(p, {
        expansion: false,
        tracking: false,
        protrusion: { ".": { r: 333 } },
        hangingPunctuation: "none",
      });
      await controller.ready;
      controller.destroy();
      return calls;
    } finally {
      proto.getImageData = original;
    }
  });

  expect(readbacks).toBe(0);
});

test("measured serif protrusion retains its calibrated absolute anchors", async ({
  page,
  browserName,
}) => {
  const table = await page.evaluate(async () => {
    const face = new FontFace(
      "Junicode",
      'url("/demo/fonts/Junicode-Roman.ttf")',
    );
    document.fonts.add(await face.load());
    return window.__justif.opticalProtrusion({ family: '"Junicode"' });
  });
  expect(table).toBeDefined();
  // These are intentionally absolute rather than self-relative. They lock the
  // print-facing invariants documented by optical.ts and catch raster-window
  // contamination that cache/convergence tests cannot see.
  //
  // The bands allow for the rasterizer underneath: the same Junicode file
  // measures a line-end period at 375 per mille under FreeType (Linux CI) where
  // CoreText gives well over 400. That spread is a tenth of a pixel of hang at
  // 17px, and typographically it is the same answer — a period hanging by about a
  // third of its advance — so the floor accommodates it rather than pinning one
  // platform's number.
  expect(table?.["."]?.r, "line-end period").toBeGreaterThanOrEqual(350);
  expect(table?.["."]?.r, "line-end period").toBeLessThanOrEqual(700);
  expect(table?.["-"]?.r, "line-end hyphen").toBeGreaterThanOrEqual(350);
  expect(table?.["-"]?.r, "line-end hyphen").toBeLessThanOrEqual(550);
  const r = table?.r?.r;
  if (r === undefined) {
    // WebKit's higher raster noise floor can suppress this small correction;
    // Chromium and Firefox retain it. The punctuation anchors above are
    // mandatory in every engine.
    expect(browserName).toBe("webkit");
  } else {
    expect(r, "line-end r").toBeGreaterThanOrEqual(15);
    expect(r, "line-end r").toBeLessThanOrEqual(100);
  }
});

test("measured monospace protrusion never indents a grid cell", async ({ page }) => {
  const table = await page.evaluate(async () => {
    const face = new FontFace(
      "IBM Plex Mono",
      'url("/demo/fonts/IBMPlexMonoVar-Roman-1.000.woff2")',
    );
    document.fonts.add(await face.load());
    return window.__justif.opticalProtrusion({ family: '"IBM Plex Mono"' });
  });
  expect(table).toBeDefined();
  for (const [character, codes] of Object.entries(table ?? {})) {
    if (codes.l !== undefined) {
      expect(codes.l, `${character} has a negative line-start value`).toBeGreaterThanOrEqual(0);
    }
    if (codes.r !== undefined) {
      expect(codes.r, `${character} has a negative line-end value`).toBeGreaterThanOrEqual(0);
    }
  }
});

test("a canvas that cannot shape a font-variant is not trusted to measure it", async ({ page }) => {
  // WebKit's canvas has no `fontVariantCaps`, but assigning it still succeeds —
  // the value becomes an ordinary JS property and reads back exactly what was
  // written, so both the assignment and a readback lie. Only the rendered
  // advance tells the truth. Left unchecked, WebKit measured LOWERCASE glyphs
  // and served them as a small-caps table, silently and permanently, against
  // DOM text that really is rendered in small caps.
  const r = await page.evaluate(async () => {
    await document.fonts.load('16px "Junicode"');
    await document.fonts.load('small-caps 16px "Junicode"');
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = '32px "Junicode"';
    const plain = ctx.measureText("handgloves").width;
    (ctx as CanvasRenderingContext2D & { fontVariantCaps: string }).fontVariantCaps = "small-caps";
    const canvasShapesCaps = Math.abs(ctx.measureText("handgloves").width - plain) > 0.01;

    const span = document.createElement("span");
    span.style.cssText = 'font:32px "Junicode";position:absolute;left:-9999px';
    span.textContent = "handgloves";
    document.body.append(span);
    const domPlain = span.getBoundingClientRect().width;
    span.style.fontVariantCaps = "small-caps";
    const domShapesCaps = Math.abs(span.getBoundingClientRect().width - domPlain) > 0.01;
    span.remove();

    const table = window.__justif.opticalProtrusion({
      family: "Junicode",
      variantCaps: "small-caps",
    });
    return { canvasShapesCaps, domShapesCaps, measured: table !== undefined };
  });
  // Every engine renders true small caps for Junicode in the DOM.
  expect(r.domShapesCaps).toBe(true);
  // The rule: measure the variant only where the canvas actually applies it.
  // Elsewhere `opticalProtrusion` must decline so callers keep their tables.
  expect(r.measured, "measured a font-variant the canvas does not shape")
    .toBe(r.canvasShapesCaps);
});

test("small-caps runs don't poison later measurements", async ({ page }) => {
  // Regression: Firefox's OffscreenCanvas 2D context kept SHAPING in
  // small-caps after fontVariantCaps was reset to "normal", inflating every
  // word measured after an smcp run by ~4-11% — lines then rendered ragged.
  const r = await page.evaluate(async () => {
    // Junicode has TRUE small caps (smcp), so canvas and DOM shape alike;
    // synthesized small caps are a separate concern this test avoids.
    const face = new FontFace("Junicode", 'url("/demo/fonts/Junicode-Roman.ttf")');
    document.fonts.add(await face.load());
    const p = document.createElement("p");
    p.style.fontFamily = "Junicode";
    p.innerHTML =
      '<span style="font-variant-caps: small-caps">Chapter I.</span> Down the ' +
      "Rabbit-Hole, in which Alice follows a large white rabbit with pink eyes " +
      "down a very deep well and wonders how many miles she has fallen by this " +
      "time, for she is beginning to get very tired of considering everything.";
    document.getElementById("host")!.append(p);
    const ctl = window.__justif.justify(p, { expansion: false });
    await ctl.ready;
    const enhanced = p.hasAttribute("data-justif");
    let worst = 0;
    if (enhanced) {
      const g = window.__justifLines(p);
      for (const line of g.lines.slice(0, -1)) {
        worst = Math.max(worst, g.contentRight - line.right);
      }
    }
    ctl.destroy();
    p.remove();
    return { enhanced, worst };
  });
  // WebKit has no canvas fontVariantCaps, so it reaches the DOM measurement
  // path; Chromium and Firefox can keep using their canvas caps support.
  expect(r.enhanced).toBe(true);
  expect(r.worst).toBeLessThan(1.5);
});

test("content-visibility paragraphs get corrected when scrolled into view", async ({ page }) => {
  // A far-below-viewport content-visibility:auto paragraph MAY be
  // layout-skipped at enhance time (headless engines differ, so this test
  // deliberately does not assert that skipping happens). What it verifies:
  // justif parks the measured wrap-guarantee correction for such a
  // paragraph, and the viewport observers promote and measure it as the
  // paragraph is approached — after scrolling it into view, the correction
  // has run and all non-last lines are flush.
  const enhanced = await page.evaluate(async () => {
    const spacer = document.createElement("div");
    spacer.id = "cv-spacer";
    spacer.style.height = "300vh";
    const p = document.createElement("p");
    p.id = "cv-far";
    p.style.cssText = "content-visibility:auto;contain-intrinsic-size:auto 8em;width:416px";
    p.textContent =
      "In olden times when wishing still helped one, there lived a king whose " +
      "daughters were all beautiful; and the youngest was so beautiful that the " +
      "sun itself, which has seen so much, was astonished whenever it shone in " +
      "her face, and the well was deep, so deep that the bottom could not be seen.";
    const host = document.getElementById("host")!;
    host.append(spacer, p);
    const j = window.__justif;
    j.controller?.destroy();
    j.controller = j.justify(p, { expansion: false });
    await j.controller.ready;
    p.scrollIntoView({ block: "center" });
    return p.hasAttribute("data-justif");
  });
  // Reveal → IntersectionObserver → correction slice: wait until the
  // paragraph's DOM stops mutating instead of sleeping a fixed 400ms.
  await waitForQuiescence(page, "#cv-far");
  const r = await page.evaluate(() => {
    const p = document.getElementById("cv-far")!;
    const g = window.__justifLines(p);
    let worst = 0;
    for (const line of g.lines.slice(0, -1)) {
      worst = Math.max(worst, g.contentRight - line.right);
    }
    window.__justif.controller!.destroy();
    window.__justif.controller = null;
    document.getElementById("cv-spacer")!.remove();
    p.remove();
    window.scrollTo(0, 0);
    return { rows: g.lines.length, worst };
  });
  expect(enhanced).toBe(true);
  expect(r.rows).toBeGreaterThan(2);
  // After reveal, non-last lines are flush (correction ran, pad removed).
  expect(r.worst).toBeLessThan(1.5);
});

test("handles arbitrary font variants and feature settings", async ({ page }) => {
  const results = await page.evaluate(async () => {
    const j = window.__justif;
    const face = new FontFace("JunicodeVariants", 'url("/demo/fonts/Junicode-Roman.ttf")');
    document.fonts.add(await face.load());
    const out: Array<{ css: string; enhanced: boolean; worst: number }> = [];
    for (const css of [
      "font-variant-ligatures: none",
      'font-feature-settings: "smcp" 1, "ss01" 1',
      "font-variant-numeric: oldstyle-nums proportional-nums",
      "font-variant-caps: all-small-caps",
      "font-variant-alternates: historical-forms",
      "font-variant-east-asian: ruby",
      "font-variant-position: super",
      "font-variant-emoji: text",
    ]) {
      const p = document.createElement("p");
      p.setAttribute("style", `width:340px;font-family:JunicodeVariants;${css}`);
      p.textContent =
        "An afflicted official fills office 1927 efficiently. Historical figures 314159 " +
        "repeat with difficult affiliations and enough varied prose to wrap over many lines.";
      document.getElementById("host")!.append(p);
      const ctl = j.justify(p, { expansion: false, tracking: false, protrusion: false, hangingPunctuation: "none" });
      await ctl.ready;
      const enhanced = p.hasAttribute("data-justif");
      let worst = Infinity;
      if (enhanced) {
        const g = window.__justifLines(p);
        worst = 0;
        for (const line of g.lines.slice(0, -1)) {
          worst = Math.max(worst, Math.abs(g.contentRight - line.right));
        }
      }
      out.push({ css, enhanced, worst });
      ctl.destroy();
      p.remove();
    }
    return out;
  });
  for (const result of results) {
    expect.soft(result.enhanced, result.css).toBe(true);
    expect.soft(result.worst, result.css).toBeLessThan(1.5);
  }
});

test("tracking preserves an author's ligature and low-level feature choices", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const face = new FontFace("JunicodeFeatureTracking", 'url("/demo/fonts/Junicode-Roman.ttf")');
    document.fonts.add(await face.load());
    const host = document.getElementById("host")!;
    const inspect = async (css: string) => {
      const p = document.createElement("p");
      p.setAttribute("style", `width:337px;font-family:JunicodeFeatureTracking;${css}`);
      p.textContent =
        "An afflicted official fills a difficult office efficiently, while affiliated " +
        "figures finish fitting into sufficiently irregular lines of repeated prose.";
      host.append(p);
      const ctl = window.__justif.justify(p, { expansion: false, tracking: true });
      await ctl.ready;
      const tracked = [...p.querySelectorAll<HTMLElement>(".justif-seg")].find(
        (el) => el.style.letterSpacing !== "",
      );
      const value = tracked
        ? {
            inlineFeatures: tracked.style.fontFeatureSettings,
            features: getComputedStyle(tracked).fontFeatureSettings,
            ligatures: getComputedStyle(tracked).fontVariantLigatures,
          }
        : null;
      ctl.destroy();
      p.remove();
      return value;
    };
    return {
      disabled: await inspect("font-variant-ligatures:none"),
      custom: await inspect('font-feature-settings:"ss01" 1, "liga" 0'),
    };
  });

  expect(result.disabled).not.toBeNull();
  expect(result.disabled!.ligatures).toBe("none");
  expect(result.disabled!.inlineFeatures).toBe("");
  expect(result.custom).not.toBeNull();
  expect(result.custom!.features).toContain("ss01");
  expect(result.custom!.features).toMatch(/"liga"(?: 0| off)/);
});

test("letterfit tracking applies letter-spacing yet lines stay flush", async ({ page }) => {
  await enhance(page, { hyphenate: true, protrusion: false, hangingPunctuation: "none", expansion: false, tracking: true });
  const paragraphs = await readGeometry(page);
  for (const para of paragraphs) {
    for (const line of para.lines) {
      if (line.last) continue;
      expect
        .soft(Math.abs(line.right - para.contentRight), `"${line.text.slice(0, 40)}"`)
        .toBeLessThan(0.5);
    }
  }
  // Stretched/shrunk lines carry per-segment letter-spacing; the ±3% budget
  // caps it at 3% of the average character advance (well under 0.5px here).
  const spacings = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>(".justif-seg")]
      .map((el) => parseFloat(el.style.letterSpacing))
      .filter((v) => !Number.isNaN(v) && v !== 0),
  );
  expect(spacings.length).toBeGreaterThan(0);
  for (const v of spacings) expect(Math.abs(v)).toBeLessThan(0.5);
});

test("protrusion hangs terminal punctuation past the margin", async ({ page }) => {
  await enhance(page, { hyphenate: true, protrusion: true, expansion: false });
  const paragraphs = await readGeometry(page);
  const punctuated = paragraphs
    .flatMap((p) => p.lines.map((l) => ({ ...l, contentRight: p.contentRight })))
    .filter((l) => !l.last && /[.,;:]$/.test(l.text.trim()));
  expect(punctuated.length).toBeGreaterThan(0);
  for (const line of punctuated) {
    const overhang = line.right - line.contentRight;
    expect(overhang, `"${line.text.slice(0, 40)}"`).toBeGreaterThan(0.5);
    expect(overhang, `"${line.text.slice(0, 40)}"`).toBeLessThan(10);
  }
});

test("internal slices of painted inline halos retain glyph protrusion", async ({ page }) => {
  const ids = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const text =
      "Alpha, beta, gamma, delta, epsilon, zeta, eta, theta, iota, kappa, lambda, " +
      "mu, nu, xi, omicron, pi, rho, sigma, tau, upsilon, phi, chi, psi, omega.";
    const variants = [
      ["halo-bare", ""],
      ["halo-background", "background: rgb(230, 230, 230); border-radius: 4px"],
      ["halo-shadow", "box-shadow: 0 0 0 3px rgb(230, 230, 230); border-radius: 4px"],
      ["halo-right-shadow", "box-shadow: 3px 0 0 rgb(230, 230, 230)"],
      ["halo-transparent-shadow", "box-shadow: 0 0 0 3px transparent"],
      ["halo-inset-shadow", "box-shadow: inset 0 0 0 3px rgb(80, 80, 80)"],
      ["halo-underline-shadow", "box-shadow: 0 1px 0 rgb(80, 80, 80)"],
    ] as const;
    const paragraphs: HTMLElement[] = [];
    for (const [id, style] of variants) {
      const p = document.createElement("p");
      p.id = id;
      p.style.width = "210px";
      p.innerHTML = `<code style="font-family: Georgia, serif; ${style}">${text}</code>`;
      host.append(p);
      paragraphs.push(p);
    }
    const ctl = window.__justif.justify(paragraphs, {
      protrusion: true,
      expansion: false,
      tracking: false,
    });
    await ctl.ready;
    return variants.map(([id]) => id);
  });
  await waitForQuiescence(page, "#host");

  const out = await page.evaluate((paragraphIds) => {
    const result: Record<string, number[]> = {};
    for (const id of paragraphIds) {
      const p = document.getElementById(id)!;
      const geometry = window.__justifLines(p);
      result[id] = geometry.lines
        .slice(0, -1)
        .filter((line) => /[.,]$/.test(line.texts.at(-1) ?? ""))
        .map((line) => line.right - geometry.contentRight);
    }
    return result;
  }, ids);

  for (const id of ids) {
    expect(out[id]!.length).toBeGreaterThan(1);
    expect(Math.min(...out[id]!), id).toBeGreaterThan(0.5);
  }
});

test("only visible real halo closes replace terminal glyph protrusion", async ({ page }) => {
  const ids = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const variants = [
      ["close-bare", ""],
      ["close-background", "background: rgb(230, 230, 230); border-radius: 4px"],
      ["close-shadow", "box-shadow: 0 0 0 3px rgb(230, 230, 230)"],
      ["close-right-shadow", "box-shadow: 3px 0 0 rgb(230, 230, 230)"],
      ["close-transparent-shadow", "box-shadow: 0 0 0 3px transparent"],
      ["close-inset-shadow", "box-shadow: inset 0 0 0 3px rgb(80, 80, 80)"],
      ["close-underline-shadow", "box-shadow: 0 1px 0 rgb(80, 80, 80)"],
      ["close-retracted-shadow", "box-shadow: 2px 0 0 -5px rgba(0, 0, 0, .3)"],
    ] as const;
    const paragraphs: HTMLElement[] = [];
    for (const [id, style] of variants) {
      const p = document.createElement("p");
      p.id = id;
      p.innerHTML =
        `Alpha beta <code style="font-family: Georgia, serif; ${style}">edge,</code>` +
        " suffix words continue onto another line.";
      host.append(p);
      const prefix = p.firstChild as Text;
      const codeText = p.querySelector("code")!.firstChild as Text;
      const range = document.createRange();
      range.setStart(prefix, 0);
      range.setEnd(codeText, codeText.length);
      p.style.width = `${range.getBoundingClientRect().width - 1}px`;
      paragraphs.push(p);
    }
    const ctl = window.__justif.justify(paragraphs, {
      protrusion: true,
      expansion: false,
      tracking: false,
      lastLineMinWidth: 0,
    });
    await ctl.ready;
    return variants.map(([id]) => id);
  });
  await waitForQuiescence(page, "#host");

  const out = await page.evaluate((paragraphIds) => {
    const result: Record<string, number> = {};
    for (const id of paragraphIds) {
      const p = document.getElementById(id)!;
      const geometry = window.__justifLines(p);
      const line = geometry.lines.find((candidate) =>
        candidate.texts.join("").trimEnd().endsWith(","),
      )!;
      result[id] = line.right - geometry.contentRight;
    }
    return result;
  }, ids);

  for (const id of [
    "close-bare",
    "close-transparent-shadow",
    "close-inset-shadow",
    "close-underline-shadow",
    "close-retracted-shadow",
  ] as const) {
    expect(out[id], id).toBeGreaterThan(0.5);
  }
  for (const id of ["close-background", "close-shadow", "close-right-shadow"] as const) {
    expect(Math.abs(out[id]!), id).toBeLessThan(0.5);
  }
});

test("a line-end painted inline box hangs its end inset outside the margin", async ({ page }) => {
  await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "halo-insets";
    p.innerHTML =
      'prefix <code style="font-family: Georgia, serif; background: #ddd; padding: 0 7px">justify()</code>';
    document.getElementById("host")!.append(p);
    const prefix = p.firstChild as Text;
    const codeText = p.querySelector("code")!.firstChild as Text;
    const range = document.createRange();
    range.setStart(prefix, 0);
    range.setEnd(codeText, codeText.length);
    p.style.width = `${range.getBoundingClientRect().width - 1}px`;
    p.style.textAlignLast = "justify";
    const ctl = window.__justif.justify(p, {
      protrusion: true,
      expansion: false,
      tracking: false,
      lastLineMinWidth: 1,
    });
    await ctl.ready;
  });
  await waitForQuiescence(page, "#halo-insets");

  const geometry = await page.evaluate(() => {
    const p = document.getElementById("halo-insets")!;
    const code = p.querySelector<HTMLElement>("code")!;
    const seg = code.querySelector<HTMLElement>(".justif-seg")!;
    const paragraphStyle = getComputedStyle(p);
    const contentRight =
      p.getBoundingClientRect().right -
      parseFloat(paragraphStyle.paddingRight) -
      parseFloat(paragraphStyle.borderRightWidth);
    const halo = code.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(seg);
    const glyphs = range.getBoundingClientRect();
    return {
      contentRight,
      haloRight: halo.right,
      glyphRight: glyphs.right,
    };
  });

  expect.soft(geometry.haloRight - geometry.glyphRight).toBeCloseTo(7, 0);
  // Tolerate sub-pixel distributed-spacing differences while requiring the
  // full painted inset beyond the glyph edge and materially outside the
  // paragraph measure.
  expect.soft(Math.abs(geometry.glyphRight - geometry.contentRight)).toBeLessThan(1.5);
  expect(geometry.haloRight - geometry.contentRight).toBeGreaterThan(5.5);
});

test("protrusion: false keeps a line-start halo inside the measure", async ({ page }) => {
  await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "halo-protrusion-off";
    p.style.width = "210px";
    p.innerHTML =
      '<code style="font-family: Georgia, serif; background: #ddd; padding: 0 7px">justify()</code> ' +
      "treats the paragraph as one problem and compares feasible sets of breaks.";
    document.getElementById("host")!.append(p);
    const ctl = window.__justif.justify(p, {
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
      tracking: false,
    });
    await ctl.ready;
  });
  await waitForQuiescence(page, "#halo-protrusion-off");

  const geometry = await page.evaluate(() => {
    const p = document.getElementById("halo-protrusion-off")!;
    const code = p.querySelector<HTMLElement>("code")!;
    const seg = code.querySelector<HTMLElement>(".justif-seg")!;
    const paragraphStyle = getComputedStyle(p);
    const contentLeft =
      p.getBoundingClientRect().left +
      parseFloat(paragraphStyle.paddingLeft) +
      parseFloat(paragraphStyle.borderLeftWidth);
    const range = document.createRange();
    range.selectNodeContents(seg);
    return {
      contentLeft,
      haloLeft: code.getBoundingClientRect().left,
      glyphLeft: range.getBoundingClientRect().left,
      marginStart: parseFloat(code.style.marginInlineStart) || 0,
    };
  });

  expect(geometry.marginStart).toBe(0);
  expect(Math.abs(geometry.haloLeft - geometry.contentLeft)).toBeLessThan(0.5);
  expect(geometry.glyphLeft - geometry.contentLeft).toBeCloseTo(7, 0);
});

test("painted starts follow NBSP boxes and padding outside the painter", async ({ page }) => {
  const ids = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const nbsp = document.createElement("p");
    nbsp.id = "halo-nbsp-start";
    nbsp.style.width = "210px";
    nbsp.innerHTML =
      '<code style="background:#ddd;padding:0 7px"><span>&nbsp;</span>justify()</code> ' +
      "treats the paragraph as one problem with several feasible breaks.";
    const nested = document.createElement("p");
    nested.id = "halo-ancestor-start";
    nested.style.width = "210px";
    nested.innerHTML =
      '<a style="padding:0 4px"><code style="background:#ddd;padding:0 6px">justify()</code></a> ' +
      "treats the paragraph as one problem with several feasible breaks.";
    const nestedZero = document.createElement("p");
    nestedZero.id = "halo-zero-inset-ancestor-start";
    nestedZero.style.width = "210px";
    nestedZero.innerHTML =
      '<a style="padding:0 4px"><code style="background:#ddd">justify()</code></a> ' +
      "treats the paragraph as one problem with several feasible breaks.";
    host.append(nbsp, nested, nestedZero);
    const ctl = window.__justif.justify([nbsp, nested, nestedZero], {
      protrusion: true,
      expansion: false,
      tracking: false,
    });
    await ctl.ready;
    return [nbsp.id, nested.id, nestedZero.id];
  });
  await waitForQuiescence(page, "#host");

  const geometry = await page.evaluate((paragraphIds) =>
    paragraphIds.map((id) => {
      const p = document.getElementById(id)!;
      const code = p.querySelector<HTMLElement>("code")!;
      const paragraphStyle = getComputedStyle(p);
      const contentLeft =
        p.getBoundingClientRect().left +
        parseFloat(paragraphStyle.paddingLeft) +
        parseFloat(paragraphStyle.borderLeftWidth);
      const range = document.createRange();
      range.selectNodeContents(code);
      return {
        id,
        contentLeft,
        haloLeft: code.getBoundingClientRect().left,
        glyphLeft: range.getBoundingClientRect().left,
        cloneMargin: parseFloat(code.style.marginInlineStart) || 0,
      };
    }), ids);

  const nbsp = geometry.find((entry) => entry.id === "halo-nbsp-start")!;
  expect(nbsp.cloneMargin).toBeCloseTo(-7, 1);
  expect(nbsp.contentLeft - nbsp.haloLeft).toBeCloseTo(7, 0);
  expect(Math.abs(nbsp.glyphLeft - nbsp.contentLeft)).toBeLessThan(0.5);

  const nested = geometry.find((entry) => entry.id === "halo-ancestor-start")!;
  expect(nested.cloneMargin).toBeCloseTo(-10, 1);
  expect(nested.contentLeft - nested.haloLeft).toBeCloseTo(6, 0);
  expect(Math.abs(nested.glyphLeft - nested.contentLeft)).toBeLessThan(0.5);

  const nestedZero = geometry.find(
    (entry) => entry.id === "halo-zero-inset-ancestor-start",
  )!;
  expect(nestedZero.cloneMargin).toBeCloseTo(-4, 1);
  expect(Math.abs(nestedZero.haloLeft - nestedZero.contentLeft)).toBeLessThan(0.5);
  expect(Math.abs(nestedZero.glyphLeft - nestedZero.contentLeft)).toBeLessThan(0.5);
});

test("an ending NBSP carries a painted halo's end owner", async ({ page }) => {
  await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "halo-nbsp-end";
    p.innerHTML =
      'prefix <code style="background:#ddd;padding:0 7px">justify()<span>&nbsp;</span></code>';
    document.getElementById("host")!.append(p);
    const prefix = p.firstChild as Text;
    const nbspText = p.querySelector("span")!.firstChild as Text;
    const range = document.createRange();
    range.setStart(prefix, 0);
    range.setEnd(nbspText, nbspText.length);
    p.style.width = `${range.getBoundingClientRect().width - 1}px`;
    p.style.textAlignLast = "justify";
    const ctl = window.__justif.justify(p, {
      protrusion: true,
      expansion: false,
      tracking: false,
      lastLineMinWidth: 1,
    });
    await ctl.ready;
  });
  await waitForQuiescence(page, "#halo-nbsp-end");

  const geometry = await page.evaluate(() => {
    const p = document.getElementById("halo-nbsp-end")!;
    const code = p.querySelector<HTMLElement>("code")!;
    const segments = [...code.querySelectorAll<HTMLElement>(".justif-seg")];
    const range = document.createRange();
    range.selectNodeContents(code);
    return {
      haloRight: code.getBoundingClientRect().right,
      glyphRight: range.getBoundingClientRect().right,
      cloneMargin: parseFloat(code.style.marginInlineEnd) || 0,
      segmentMargin: parseFloat(segments[segments.length - 1]!.style.marginInlineEnd) || 0,
    };
  });

  expect(geometry.haloRight - geometry.glyphRight).toBeCloseTo(7, 0);
  expect(geometry.cloneMargin).toBeLessThan(-6);
  expect(geometry.segmentMargin).toBe(0);
});

test("an unpadded painted close keeps wrap-safety margin outside its halo", async ({
  page,
}) => {
  await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "halo-unpadded-close";
    p.style.width = "210px";
    p.innerHTML =
      'Alpha beta gamma delta epsilon zeta eta theta iota kappa <code style="background:#ddd">justify()</code>';
    document.getElementById("host")!.append(p);
    const ctl = window.__justif.justify(p, {
      protrusion: true,
      expansion: false,
      tracking: false,
    });
    await ctl.ready;
  });
  await waitForQuiescence(page, "#halo-unpadded-close");

  const margins = await page.evaluate(() => {
    const p = document.getElementById("halo-unpadded-close")!;
    const code = p.querySelector<HTMLElement>("code")!;
    const seg = code.querySelector<HTMLElement>(".justif-seg")!;
    return {
      enhanced: p.hasAttribute("data-justif"),
      clone: parseFloat(code.style.marginInlineEnd) || 0,
      segment: parseFloat(seg.style.marginInlineEnd) || 0,
    };
  });

  expect(margins.enhanced).toBe(true);
  expect(margins.clone).toBeLessThan(0);
  expect(margins.segment).toBe(0);
});

test("hangingPunctuation preset hangs stops fully past the margin", async ({ page }) => {
  await enhance(page, { hyphenate: true, protrusion: "hanging", expansion: false });
  const paragraphs = await readGeometry(page);
  const advances = await page.evaluate(() => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = "17px Georgia, serif";
    return { ",": ctx.measureText(",").width, ".": ctx.measureText(".").width };
  });
  const punctuated = paragraphs
    .flatMap((p) => p.lines.map((l) => ({ ...l, contentRight: p.contentRight })))
    .filter((l) => !l.last && /[.,]$/.test(l.text.trim()));
  expect(punctuated.length).toBeGreaterThan(0);
  for (const line of punctuated) {
    const expected = advances[line.text.trim().slice(-1) as "," | "."];
    const overhang = line.right - line.contentRight;
    expect(overhang, `"${line.text.slice(0, 40)}"`).toBeGreaterThan(0.85 * expected);
    expect(overhang, `"${line.text.slice(0, 40)}"`).toBeLessThan(expected + 1.5);
  }
});

test("applyLayoutOptions re-lays out in place, keeping what it does not own", async ({
  page,
}) => {
  // Same configuration as the rectangular-endings test: a roomier stretch pool
  // keeps a flush ending reachable at the fixture's own measure.
  await page.evaluate(async () => {
    const w = window as unknown as { __relayouts: number };
    w.__relayouts = 0;
    const j = window.__justif;
    j.controller?.destroy();
    j.controller = j.justify(document.querySelectorAll("#host p"), {
      hyphenate: j.hyphenateEnUS,
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
      tracking: false,
      spacing: { stretch: 1, shrink: 1 / 3 },
      lastLineMinWidth: 1,
      onRelayout: () => w.__relayouts++,
    });
    await j.controller.ready;
  });
  await waitForQuiescence(page);

  const readState = () =>
    page.evaluate(() => {
      const p = document.getElementById("p1")!;
      const g = window.__justifLines(p);
      const last = g.lines[g.lines.length - 1]!;
      return {
        endingGap: +(g.contentRight - last.right).toFixed(2),
        enhanced: p.hasAttribute("data-justif"),
        managed: window.__justif.controller!.managed.length,
        relayouts: (window as unknown as { __relayouts: number }).__relayouts,
      };
    });

  const before = await readState();
  // Complete replacement: `spacing` and `lastLineMinWidth` are omitted, so both
  // must fall back to the library defaults rather than persisting.
  await page.evaluate(() => {
    window.__justif.controller!.applyLayoutOptions({
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
      tracking: false,
    });
  });
  await waitForQuiescence(page);
  const after = await readState();
  const result = { before, after, relayoutsBefore: before.relayouts, relayoutsAfter: after.relayouts };

  // Rectangular endings before; the default 0.33 floor lets it be ragged after.
  expect(result.before.endingGap).toBeLessThan(1);
  expect(result.after.endingGap).toBeGreaterThan(1);
  // Still the same live enhancement — not torn down and rebuilt.
  expect(result.before.enhanced).toBe(true);
  expect(result.after.enhanced).toBe(true);
  expect(result.after.managed).toBe(result.before.managed);
  // `onRelayout` is outside LayoutOptions, so it survived — and it reports the
  // reconfiguration itself, like any other re-layout.
  expect(result.relayoutsAfter).toBeGreaterThan(result.relayoutsBefore);
});

/**
 * Everything the breaker itself is configured by has to reach it, not just
 * the settings the run metrics are rebuilt from. Only `lastLineMinWidth`
 * moves here — the spacing pool is identical either side — so a rendering
 * that does not change is a reconfiguration the line breaking never saw.
 */
test("applyLayoutOptions reaches the line breaker, not only the metrics", async ({ page }) => {
  const config = {
    protrusion: false,
    hangingPunctuation: "none",
    expansion: false,
    tracking: false,
    spacing: { stretch: 1, shrink: 1 / 3 },
  };
  await page.evaluate(async (config) => {
    const j = window.__justif;
    j.controller?.destroy();
    j.controller = j.justify(document.querySelectorAll("#host p"), {
      ...config,
      hyphenate: j.hyphenateEnUS,
      lastLineMinWidth: 0,
    });
    await j.controller.ready;
  }, config);
  await waitForQuiescence(page);

  const endingGap = () =>
    page.evaluate(() => {
      const g = window.__justifLines(document.getElementById("p1")!);
      return +(g.contentRight - g.lines[g.lines.length - 1]!.right).toFixed(2);
    });

  const before = await endingGap();
  await page.evaluate((config) => {
    window.__justif.controller!.applyLayoutOptions({ ...config, lastLineMinWidth: 1 });
  }, config);
  await waitForQuiescence(page);
  const after = await endingGap();

  // Ragged at 0, rectangular at 1.
  expect(before).toBeGreaterThan(1);
  expect(after).toBeLessThan(1);
});

test("applyLayoutOptions keeps the hyphenator it was constructed with", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const p = document.createElement("p");
    // A measure too narrow for the long word: hyphenation is not merely
    // preferred here, it is the only way to set the paragraph.
    p.style.cssText = "width: 120px; text-align: justify; font: 17px Georgia, serif";
    p.textContent =
      "Alpha beta antidisestablishmentarianism gamma delta epsilon zeta eta theta.";
    host.append(p);
    const skips: string[] = [];
    const controller = window.__justif.justify(p, {
      hyphenate: window.__justif.hyphenateEnUS,
      expansion: false,
      tracking: false,
      onSkip: (_el: HTMLElement, reason: string) => skips.push(reason),
    });
    await controller.ready;
    const before = p.querySelectorAll(".justif-hyphen").length;
    controller.applyLayoutOptions({ protrusion: false, hangingPunctuation: "none" });
    const after = p.querySelectorAll(".justif-hyphen").length;
    controller.destroy();
    p.remove();
    return { before, after, skips };
  });

  expect(result.skips).toEqual([]);
  expect(result.before).toBeGreaterThan(0);
  // Still hyphenating after the reconfiguration: `hyphenate` is outside
  // LayoutOptions, so replacing the layout config cannot drop it.
  expect(result.after).toBeGreaterThan(0);
});

/**
 * `protrusion: false` switches off the protrusion MODEL, not hanging: the hang
 * overlay composes over an empty base, so the eligible marks still hang their
 * own depth while ordinary glyphs sit exactly flush. That state is the only way
 * to reject a font's measured optical alignment without losing hanging quotes,
 * and it was unreachable while the two settings were entangled.
 */
test("protrusion off still hangs marks, with ordinary glyphs flush", async ({ page }) => {
  await enhance(page, {
    hyphenate: true,
    protrusion: false,
    hangingPunctuation: "line-end-only",
    expansion: false,
  });
  const paragraphs = await readGeometry(page);
  const advances = await page.evaluate(() => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = "17px Georgia, serif";
    return { ",": ctx.measureText(",").width, ".": ctx.measureText(".").width };
  });
  const lines = paragraphs.flatMap((p) =>
    p.lines.map((l) => ({ ...l, contentRight: p.contentRight })),
  );
  const punctuated = lines.filter((l) => !l.last && /[.,]$/.test(l.text.trim()));
  const lettered = lines.filter((l) => !l.last && /\p{L}$/u.test(l.text.trim()));
  expect(punctuated.length).toBeGreaterThan(0);
  expect(lettered.length).toBeGreaterThan(0);
  // The marks hang by their own advance, exactly as with the model on.
  for (const line of punctuated) {
    const expected = advances[line.text.trim().slice(-1) as "," | "."];
    const overhang = line.right - line.contentRight;
    expect(overhang, `"${line.text.slice(0, 40)}"`).toBeGreaterThan(0.85 * expected);
    expect(overhang, `"${line.text.slice(0, 40)}"`).toBeLessThan(expected + 1.5);
  }
  // Letters get NO optical protrusion: with the model off they are flush, which
  // is what distinguishes this from the default configuration.
  for (const line of lettered) {
    expect(
      Math.abs(line.right - line.contentRight),
      `"${line.text.slice(0, 40)}"`,
    ).toBeLessThan(0.5);
  }
});

test("protrusion and hanging policies resolve with their compatibility aliases", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    host.replaceChildren();
    const text =
      "“Alpha beta gamma delta epsilon zeta,” she said. “A second quotation " +
      "makes the line-start policy visible while this sentence supplies enough " +
      "punctuated text to wrap across several lines.”";
    const make = (
      id: string,
      protrusion: boolean | Record<string, { l?: number; r?: number }> | undefined,
      hangingPunctuation?:
        | true
        | false
        | "none"
        | "line-end-only"
        | "all-line-edges"
        | "first-line-and-line-ends"
        | "first-line"
        | "all-lines"
        | undefined,
    ) => {
      const p = document.createElement("p");
      p.id = id;
      p.style.cssText = "width: 245px; text-align: justify; font: 17px Georgia, serif";
      p.textContent = text;
      host.append(p);
      const controller = window.__justif.justify(p, {
        expansion: false,
        tracking: false,
        protrusion,
        hangingPunctuation,
      });
      return { p, controller };
    };
    const modes = {
      defaultMode: make("protrusion-default", undefined),
      trueMode: make("protrusion-true", true),
      lineEndOnly: make("hang-line-end-only", true, "line-end-only"),
      hangingTrue: make("hang-true", true, true),
      noFullHang: make("hang-none", true, "none"),
      hangingFalse: make("hang-false", true, false),
      protrusionOff: make("protrusion-off", false),
      protrusionOffNoHang: make("protrusion-off-no-hang", false, "none"),
      firstLine: make("hang-first-line", true, "first-line-and-line-ends"),
      oldFirstLine: make("hang-old-first-line", true, "first-line"),
      allEdges: make("hang-all-edges", true, "all-line-edges"),
      oldAllLines: make("hang-old-all-lines", true, "all-lines"),
    };
    await Promise.all(Object.values(modes).map(({ controller }) => controller.ready));
    const snapshot = (p: HTMLElement) => {
      const edge = p.getBoundingClientRect();
      return window.__justifLines(p).lines.map((line) => ({
        texts: line.texts,
        left: +(line.left - edge.left).toFixed(3),
        right: +(line.right - edge.right).toFixed(3),
      }));
    };
    return Object.fromEntries(
      Object.entries(modes).map(([name, { p }]) => [name, snapshot(p)]),
    ) as Record<keyof typeof modes, ReturnType<typeof snapshot>>;
  });

  const expectEquivalent = (
    actual: typeof result.defaultMode,
    expected: typeof result.defaultMode,
  ) => {
    expect(actual.map((line) => line.texts)).toEqual(expected.map((line) => line.texts));
    expect(actual).toHaveLength(expected.length);
    for (let i = 0; i < actual.length; i++) {
      expect(Math.abs(actual[i]!.left - expected[i]!.left)).toBeLessThan(0.1);
      expect(Math.abs(actual[i]!.right - expected[i]!.right)).toBeLessThan(0.1);
    }
  };
  expect(result.defaultMode.length).toBeGreaterThan(2);
  expectEquivalent(result.defaultMode, result.lineEndOnly);
  expectEquivalent(result.trueMode, result.defaultMode);
  expectEquivalent(result.hangingTrue, result.defaultMode);
  expectEquivalent(result.hangingFalse, result.noFullHang);
  // NOT equivalent any more: protrusion off leaves hanging on, and the two
  // differ wherever a line ends in a hanging mark. Whether this fixture's
  // breaks land on one is incidental, so the semantics are asserted by
  // "protrusion off still hangs marks, with ordinary glyphs flush" above
  // rather than by comparing these two snapshots here.
  expect(result.protrusionOffNoHang.length).toBeGreaterThan(2);
  expectEquivalent(result.oldAllLines, result.allEdges);
  expectEquivalent(result.oldFirstLine, result.firstLine);
  // "first-line-and-line-ends" is a distinct policy: full opener on line 0,
  // line-end hangs throughout, and flush later starts.
  expect(result.firstLine).not.toEqual(result.defaultMode);
});

/**
 * Issue #14: a paragraph must never show two hang depths for the same mark.
 * In "first-line-and-line-ends" the opener hangs fully and every later line
 * start sets the full-hang characters FLUSH — the CSS `first` model. A mark
 * hung fully on one line and by optical alignment on the next reads as a
 * misaligned edge instead of as either style.
 */
test('a wrapped-line quote sets flush in "first-line-and-line-ends"', async ({
  page,
}) => {
  const edges = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const p = document.createElement("p");
    p.id = "issue14-wrapped-quote";
    p.style.cssText = "width: 1000px; text-align: justify; font: 17px Georgia, serif";
    const prefix = "“Alpha beta gamma delta epsilon zeta ";
    p.textContent = `${prefix}“Quotationthatstartsaline and the paragraph then runs on for a further line of text.`;
    host.append(p);
    // Size the measure to the prefix so the quoted word CANNOT fit line 0 —
    // deterministic across engines and fonts, unlike a hand-picked width.
    const range = document.createRange();
    range.setStart(p.firstChild!, 0);
    range.setEnd(p.firstChild!, prefix.length);
    p.style.width = `${range.getBoundingClientRect().width + 8}px`;
    const controller = window.__justif.justify(p, {
      expansion: false,
      tracking: false,
      hangingPunctuation: "first-line-and-line-ends",
    });
    await controller.ready;
    const contentLeft = p.getBoundingClientRect().left;
    const lines = window.__justifLines(p).lines.map((l) => ({
      offset: +(l.left - contentLeft).toFixed(2),
      head: l.texts[0] ?? "",
    }));
    controller.destroy();
    p.remove();
    return lines;
  });

  expect(edges.length).toBeGreaterThan(2);
  // The opener hangs: its quote sits outside the measure.
  expect(edges[0]!.head.startsWith("“")).toBe(true);
  expect(edges[0]!.offset).toBeLessThan(-1);
  // The wrapped quote-led line is the case in the report.
  const wrapped = edges.slice(1);
  expect(wrapped.filter((l) => l.head.startsWith("“")).length).toBeGreaterThan(0);
  // Every line after the first shares ONE left edge, quote-led or not. Two
  // things widen the tolerance from an exact match: measured protrusion nudges
  // letter-led lines out by a fraction of a pixel, and WebKit's range rects
  // quantize such a nudge to a whole pixel (its element rects report the true
  // 0.14px). What must not happen is a line stepping out like the opener does,
  // which is the staircase in the report.
  for (const line of wrapped) {
    expect(Math.abs(line.offset), `line "${line.head}"`).toBeLessThan(1.2);
  }
  const quoteLed = wrapped.filter((l) => l.head.startsWith("“")).map((l) => l.offset);
  const letterLed = wrapped.filter((l) => !l.head.startsWith("“")).map((l) => l.offset);
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  expect(mean(quoteLed)).toBeGreaterThanOrEqual(mean(letterLed) - 0.1);
});

/**
 * Issue #14, second half: a one-line paragraph keeps its native rendering
 * (nothing to justify, no DOM rewrite) but still owes the margin its
 * line-start alignment. It is bought with an inline text-indent, so the fast
 * path survives, and it must leave no residue behind.
 */
test("a native one-line paragraph aligns its opener like its multi-line neighbour", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const wrapper = document.createElement("div");
    wrapper.style.cssText = "width: 340px; font: 17px Georgia, serif";
    const make = (id: string, text: string) => {
      const p = document.createElement("p");
      p.id = id;
      p.style.textAlign = "justify";
      p.textContent = text;
      wrapper.append(p);
      return p;
    };
    const short = make("issue14-one-line", "“Show me some?”");
    const long = make(
      "issue14-multi-line",
      "“Show me some of them,” she replies, and the paragraph carries on long " +
        "enough to need several lines of its own.",
    );
    const plain = make("issue14-one-line-plain", "Show me some?");
    const shortBefore = short.outerHTML;
    host.append(wrapper);
    const controller = window.__justif.justify(wrapper.querySelectorAll("p"), {
      expansion: false,
      tracking: false,
    });
    await controller.ready;
    const firstGlyphOffset = (p: HTMLElement) => {
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      range.setStart(walker.nextNode()!, 0);
      range.setEnd(range.startContainer, 1);
      return +(range.getBoundingClientRect().left - p.getBoundingClientRect().left).toFixed(2);
    };
    const out = {
      shortNative: !short.hasAttribute("data-justif"),
      shortSegments: short.querySelectorAll(".justif-seg").length,
      shortOffset: firstGlyphOffset(short),
      longEnhanced: long.hasAttribute("data-justif"),
      longOffset: firstGlyphOffset(long),
      // A one-line paragraph whose first character has no line-start
      // protrusion is not touched at all.
      plainStyle: plain.getAttribute("style"),
      plainOffset: firstGlyphOffset(plain),
      restoredExactly: "",
    };
    controller.destroy();
    out.restoredExactly = short.outerHTML === shortBefore ? "yes" : short.outerHTML;
    wrapper.remove();
    return out;
  });

  expect(result.shortNative).toBe(true);
  expect(result.shortSegments).toBe(0);
  expect(result.longEnhanced).toBe(true);
  // Both openers hang, by the same amount.
  expect(result.shortOffset).toBeLessThan(-1);
  expect(Math.abs(result.shortOffset - result.longOffset)).toBeLessThan(0.1);
  expect(result.plainStyle).toBe("text-align: justify;");
  expect(result.plainOffset).toBe(0);
  // destroy() puts the author's markup and style attribute back byte-for-byte.
  expect(result.restoredExactly).toBe("yes");
});

/**
 * An author's own first-line indent and a hanging opener meet on the same line,
 * and the hang is relative to the indent, not to the margin: the mark sits just
 * before where the indented text starts. Both paths have to agree — the enhanced
 * one buys the hang with a negative margin on the line's first segment, the
 * native one-line path with an inline `text-indent` that must carry the author's
 * own indent along with it.
 */
test("hangingPunctuation takes a character set, replacing the default per side", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const text =
      "(Typography exists to honor content.) There are few things more distracting " +
      "than text justification done poorly, and this measure makes the wrap certain " +
      "whatever the engine decides to do with it.";
    const make = (id: string) => {
      const p = document.createElement("p");
      p.id = id;
      p.setAttribute(
        "style",
        "width: 300px; text-align: justify; font: 17px Georgia, serif; margin: 0 0 1em",
      );
      p.textContent = text;
      host.append(p);
      return p;
    };
    const plain = make("hang-chars-plain");
    const brackets = make("hang-chars-brackets");
    await window.__justif.justify([plain], { hangingPunctuation: "all-line-edges" }).ready;
    await window.__justif.justify([brackets], {
      hangingPunctuation: {
        edges: "all-line-edges",
        // Brackets are out of the built-in set by design; CSS `first` hangs
        // the whole Ps category, and this is how a caller asks for that.
        characters: { start: window.__justif.hangingCharacters.start + "(" },
      },
    }).ready;
    const startOf = (p: HTMLElement) => {
      const geometry = window.__justifLines(p);
      return geometry.lines[0]!.left - p.getBoundingClientRect().left;
    };
    return { plain: startOf(plain), brackets: startOf(brackets) };
  });

  // Unclassified, the bracket takes its ordinary optical protrusion — a
  // fraction of a pixel. Classified, it clears its whole advance.
  expect(result.plain).toBeGreaterThan(-2);
  expect(result.brackets).toBeLessThan(-3);
});

test("a first-line hang composes with the author's own text-indent", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const text =
      "“Alpha beta gamma delta epsilon zeta,” she said, and the paragraph then " +
      "runs on for several further lines of ordinary text so that the wrap is " +
      "never in doubt at this measure whatever the engine decides to do.";
    const base = "width: 300px; text-align: justify; font: 17px Georgia, serif; margin: 0 0 1em";
    const make = (id: string, indent: string, content: string) => {
      const p = document.createElement("p");
      p.id = id;
      p.setAttribute("style", indent === "" ? base : `${base}; text-indent: ${indent}`);
      p.textContent = content;
      host.append(p);
      return p;
    };
    const paragraphs = {
      // The reference hang: same paragraph, no indent of its own.
      plain: make("indent-hang-none", "", text),
      positive: make("indent-hang-positive", "32px", text),
      // The classic hanging-indent idiom, where line 0 starts LEFT of the rest.
      negative: make("indent-hang-negative", "-24px", text),
      // One line, so it keeps its native rendering and pays for the hang with an
      // inline text-indent instead of a DOM rewrite. It opens on the same two
      // characters as the reference: a fully hung mark carries the protrusion
      // of the glyph behind it, so "“A" and "“S" hang by different amounts.
      oneLine: make("indent-hang-one-line", "32px", "“Alpha quoted line.”"),
    };
    const controller = window.__justif.justify(Object.values(paragraphs), {
      expansion: false,
      tracking: false,
      hangingPunctuation: "first-line-and-line-ends",
    });
    await controller.ready;
    const read = (p: HTMLElement) => {
      const geometry = window.__justifLines(p);
      const edge = p.getBoundingClientRect().left;
      return {
        enhanced: p.hasAttribute("data-justif"),
        indent: p.style.textIndent,
        lines: geometry.lines.map((line) => ({
          left: +(line.left - edge).toFixed(2),
          right: +(line.right - geometry.contentRight).toFixed(2),
          head: line.texts[0] ?? "",
        })),
      };
    };
    return Object.fromEntries(
      Object.entries(paragraphs).map(([name, p]) => [name, read(p)]),
    ) as Record<keyof typeof paragraphs, ReturnType<typeof read>>;
  });

  // The un-indented reference: the opener hangs into the margin, later lines are
  // flush, and the hang is big enough for the comparisons below to mean anything.
  const hang = -result.plain.lines[0]!.left;
  expect(result.plain.enhanced).toBe(true);
  expect(result.plain.lines.length).toBeGreaterThan(3);
  expect(hang).toBeGreaterThan(2);

  for (const [name, indent] of [
    ["positive", 32],
    ["negative", -24],
  ] as const) {
    const { enhanced, lines } = result[name];
    expect(enhanced, name).toBe(true);
    expect(lines.length, name).toBeGreaterThan(3);
    // Line 0 starts at the author's indent, less the hang.
    expect(Math.abs(lines[0]!.left - (indent - hang)), `${name} first line`).toBeLessThan(1);
    expect(lines[0]!.head, name).toBe("“Alpha");
    // The indent belongs to line 0 alone: every later line keeps the shared
    // left edge, and every line but the last stays flush at the right.
    for (const [i, line] of lines.entries()) {
      if (i > 0) expect(Math.abs(line.left), `${name} line ${i} left`).toBeLessThan(1.2);
      if (i < lines.length - 1) {
        expect(Math.abs(line.right), `${name} line ${i} right`).toBeLessThan(1.5);
      }
    }
  }

  // The native one-line path: the indent it writes is the author's own minus the
  // same hang, so the rendered line lands where the enhanced first lines do.
  expect(result.oneLine.enhanced).toBe(false);
  expect(parseFloat(result.oneLine.indent)).toBeCloseTo(32 - hang, 1);
  expect(Math.abs(result.oneLine.lines[0]!.left - (32 - hang))).toBeLessThan(1);
});

/**
 * `rescan()`: author CSS is a scan input, and the scan is otherwise read once.
 * Everything here changes styling AFTER enhancement — the case `refresh()`
 * cannot serve, because it re-measures from the cached scan.
 */
test("rescan() picks up author CSS changes and leaves the rest alone", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const text =
      "The extraordinarily complicated development of unquestionably " +
      "international typographical conventions demonstrates considerable " +
      "responsibility, naturally, whenever compositors compare alternatives.";
    const make = (id: string, extra = "") => {
      const p = document.createElement("p");
      p.id = id;
      p.setAttribute(
        "style",
        `width: 260px; text-align: justify; font: 17px Georgia, serif; hyphens: auto;` +
          ` margin: 0 0 1em; ${extra}`,
      );
      p.textContent = text;
      host.append(p);
      return p;
    };
    const subject = make("rescan-subject");
    const bystander = make("rescan-bystander");
    // Declined at scan time: `capitalize` renders by word position, which
    // words measured in isolation cannot reproduce.
    const declined = make("rescan-declined", "text-transform: capitalize;");
    const skips: string[] = [];
    const relayouts: string[] = [];
    const controller = window.__justif.justify([subject, bystander, declined], {
      hyphenate: window.__justif.hyphenateEnUS,
      expansion: false,
      tracking: false,
      onSkip: (p: HTMLElement) => skips.push(p.id),
      onRelayout: (p: HTMLElement) => relayouts.push(p.id),
    } as object);
    await controller.ready;

    const shape = (p: HTMLElement) => ({
      hyphens: p.querySelectorAll(".justif-hyphen").length,
      lines: window.__justifLines(p).lines.length,
      enhanced: p.hasAttribute("data-justif"),
    });
    const before = {
      subject: shape(subject),
      bystander: shape(bystander),
      declined: shape(declined),
      skips: [...skips],
    };

    // (1) A style change with nothing to notice: same key, so no work at all.
    subject.style.color = "darkred";
    const noop = controller.rescan().map((p) => p.id);

    // (2) A scan input, on one paragraph only.
    subject.style.hyphens = "none";
    relayouts.length = 0;
    const rescanned = controller.rescan().map((p) => p.id);
    const afterHyphens = {
      subject: shape(subject),
      bystander: shape(bystander),
      relayouts: [...relayouts],
    };

    // (3) The reason for the decline, removed: a rescan reconsiders it.
    declined.style.textTransform = "none";
    skips.length = 0;
    const retried = controller.rescan([declined]).map((p) => p.id);
    const afterRetry = { declined: shape(declined), skips: [...skips] };

    // (4) Released by hand: stays released, whatever its CSS does next.
    window.__justif.unjustify([bystander]);
    bystander.style.letterSpacing = "0.4px";
    const afterRelease = controller.rescan().map((p) => p.id);

    const managed = controller.managed.map((p) => (p as HTMLElement).id);
    controller.destroy();
    host.replaceChildren();
    return {
      before,
      noop,
      rescanned,
      afterHyphens,
      retried,
      afterRetry,
      afterRelease,
      managed,
    };
  });

  // The fixture has to hyphenate to start with, or nothing below is a signal.
  expect(result.before.subject.hyphens).toBeGreaterThan(0);
  expect(result.before.bystander.hyphens).toBe(result.before.subject.hyphens);
  expect(result.before.declined.enhanced).toBe(false);
  expect(result.before.skips).toEqual(["rescan-declined"]);

  // (1) Nothing the scan reads changed, so nothing was re-read.
  expect(result.noop).toEqual([]);

  // (2) `hyphens: none` now suppresses hyphenation — and only where it was set.
  expect(result.rescanned).toEqual(["rescan-subject"]);
  expect(result.afterHyphens.subject.hyphens).toBe(0);
  expect(result.afterHyphens.subject.enhanced).toBe(true);
  expect(result.afterHyphens.bystander.hyphens).toBe(result.before.bystander.hyphens);
  expect(result.afterHyphens.bystander.lines).toBe(result.before.bystander.lines);
  // Re-enhancing is a relayout, and reported as one — for the subject alone.
  expect(result.afterHyphens.relayouts).toEqual(["rescan-subject"]);

  // (3) The declined paragraph is enhanced now, and not re-reported as skipped.
  expect(result.retried).toEqual(["rescan-declined"]);
  expect(result.afterRetry.declined.enhanced).toBe(true);
  expect(result.afterRetry.skips).toEqual([]);

  // (4) A hand-torn-down paragraph is not re-adopted by a rescan.
  expect(result.afterRelease).toEqual([]);
  expect(result.managed).toEqual(["rescan-subject", "rescan-declined"]);
});

test("managed plus data-justif discriminates justified, idle, and declined", async ({
  page,
}) => {
  // The documented contract: `managed` answers "is the controller still
  // watching this paragraph?", the data-justif attribute answers "is
  // justif's rendering on the page right now?", and a managed paragraph
  // without the attribute is idle — watched, currently native.
  const result = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const text =
      "The extraordinarily complicated development of unquestionably " +
      "international typographical conventions demonstrates considerable " +
      "responsibility, naturally, whenever compositors compare alternatives.";
    const make = (id: string, content: string, extra = "") => {
      const p = document.createElement("p");
      p.id = id;
      p.setAttribute(
        "style",
        `width: 260px; text-align: justify; font: 17px Georgia, serif; margin: 0 0 1em; ${extra}`,
      );
      p.textContent = content;
      host.append(p);
      return p;
    };
    const long = make("state-long", text);
    const short = make("state-short", "A short line.");
    const declined = make("state-declined", text, "text-transform: capitalize;");
    const released = make("state-released", text);
    const controller = window.__justif.justify([long, short, declined, released]);
    await controller.ready;
    const shape = () => ({
      managed: controller.managed.map((el) => el.id),
      justified: [long, short, declined, released]
        .filter((p) => p.hasAttribute("data-justif"))
        .map((p) => p.id),
    });
    const initial = shape();
    window.__justif.unjustify([released]);
    const afterRelease = shape();
    controller.destroy();
    const afterDestroy = shape();
    host.replaceChildren();
    return { initial, afterRelease, afterDestroy };
  });
  // The one-line paragraph is managed yet unjustified — the idle state the
  // two signals together identify; the declined paragraph is neither.
  expect(result.initial).toEqual({
    managed: ["state-long", "state-short", "state-released"],
    justified: ["state-long", "state-released"],
  });
  expect(result.afterRelease).toEqual({
    managed: ["state-long", "state-short"],
    justified: ["state-long"],
  });
  expect(result.afterDestroy).toEqual({ managed: [], justified: [] });
});

/**
 * What a re-read must NOT cost, all of it invisible to the tests above because
 * they never rescan before tearing down:
 *
 * - the author's style attribute, restored byte-for-byte at teardown. Undoing
 *   justif's declarations one property at a time is what preserves the parts a
 *   CSSOM round trip would drop — a fallback declaration pair, a property this
 *   engine does not parse — while still honouring an inline edit the author made
 *   after the enhancement landed;
 * - the `!important` on the text-autosizing opt-out, whose whole purpose is that
 *   no later author rule may move the metrics measurement was taken from;
 * - the `onRelayout` report when a paragraph loses its rendered output.
 */
test("rescan() costs neither the author's style attribute nor its guarantees", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const text =
      "The extraordinarily complicated development of unquestionably " +
      "international typographical conventions demonstrates considerable " +
      "responsibility, naturally, whenever compositors compare alternatives.";
    // A fallback declaration pair and a property no engine parses, both of which
    // a serialize-and-restore round trip loses.
    const ATTRIBUTE =
      "width:260px;text-align:justify;font:17px Georgia, serif;hyphens:auto;" +
      "color:red;color:rgb(1, 2, 3);-moz-osx-font-smoothing:grayscale";
    const make = (id: string) => {
      const p = document.createElement("p");
      p.id = id;
      p.setAttribute("style", ATTRIBUTE);
      p.textContent = text;
      host.append(p);
      return p;
    };
    const subject = make("rescan-attr");
    const untouched = make("rescan-untouched");
    const demoted = make("rescan-demoted");
    const relayouts: string[] = [];
    const controller = window.__justif.justify([subject, untouched, demoted], {
      hyphenate: window.__justif.hyphenateEnUS,
      expansion: false,
      tracking: false,
      onRelayout: (p: HTMLElement) => relayouts.push(p.id),
    } as object);
    await controller.ready;

    // Both spellings: which one an engine accepts differs, and one of them
    // carrying `important` is the guarantee — whichever it is.
    const priorityOf = (p: HTMLElement) =>
      [
        p.style.getPropertyPriority("-webkit-text-size-adjust"),
        p.style.getPropertyPriority("text-size-adjust"),
      ].join("/");
    const before = { priority: priorityOf(subject) };

    // A rescan that finds nothing to do must still leave both intact.
    controller.rescan();
    const afterNoop = { priority: priorityOf(subject) };

    // And one that re-reads: an inline edit the author makes now is honoured,
    // not reverted.
    subject.style.letterSpacing = "0.2px";
    controller.rescan();
    const afterEdit = {
      priority: priorityOf(subject),
      letterSpacing: subject.style.letterSpacing,
      enhanced: subject.hasAttribute("data-justif"),
    };

    // A re-read driven from a STYLESHEET, leaving the attribute alone. This is
    // the case that has to come back byte-for-byte.
    const sheet = document.createElement("style");
    sheet.textContent = "#rescan-untouched { letter-spacing: 0.3px }";
    document.head.append(sheet);
    controller.rescan([untouched]);

    // A paragraph the re-read sends back to native rendering: its output is gone,
    // which is a layout change like any other.
    relayouts.length = 0;
    demoted.style.whiteSpace = "pre";
    controller.rescan([demoted]);
    const afterDemotion = {
      relayouts: [...relayouts],
      enhanced: demoted.hasAttribute("data-justif"),
      segments: demoted.querySelectorAll(".justif-seg").length,
    };

    controller.destroy();
    const restored = {
      untouched: untouched.getAttribute("style"),
      subject: subject.getAttribute("style"),
      demoted: demoted.getAttribute("style"),
    };
    sheet.remove();
    host.replaceChildren();
    return {
      before,
      afterNoop,
      afterEdit,
      afterDemotion,
      restored,
      expected: ATTRIBUTE,
      untouchedRescanned: untouched.hasAttribute("data-justif"),
    };
  });

  // The autosizing opt-out keeps the priority it was written with across both
  // kinds of rescan. Asserted as stability rather than as a literal, because
  // which spelling an engine accepts is its own business — and on the engines
  // that accept one, demoting it is exactly the regression this catches.
  expect(result.afterNoop.priority).toBe(result.before.priority);
  expect(result.afterEdit.priority).toBe(result.before.priority);
  if (result.before.priority !== "/") expect(result.before.priority).toContain("important");
  // The author's later inline edit survived the re-read that noticed it.
  expect(result.afterEdit.letterSpacing).toBe("0.2px");
  expect(result.afterEdit.enhanced).toBe(true);
  // Losing the enhancement is reported.
  expect(result.afterDemotion.enhanced).toBe(false);
  expect(result.afterDemotion.segments).toBe(0);
  expect(result.afterDemotion.relayouts).toEqual(["rescan-demoted"]);
  // Teardown returns the attribute the author wrote, character for character —
  // including the two parts no CSSOM round trip preserves — however many times the
  // paragraph has been re-read in between.
  expect(result.restored.untouched).toBe(result.expected);
  // Where the author DID write to the attribute, their value is what survives:
  // reverting it to reclaim the original text would be the worse trade.
  expect(result.restored.subject).toContain("letter-spacing: 0.2px");
  expect(result.restored.demoted).toContain("white-space: pre");
});

/**
 * A paragraph adopted by a rescan is a full member: the wrap guarantee's measured
 * correction reaches it. The correction parks until the paragraph is known to be
 * near the viewport, so one that nothing observes keeps its provisional safety pad
 * — every line 1.5px short of the measure — for good, and re-parks on every later
 * patch. Read as the corrective margins themselves, which is where an uncorrected
 * paragraph is unmistakable.
 */
test("rescan() gives an adopted paragraph the wrap guarantee", async ({ page }) => {
  const margins = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const text =
      "The extraordinarily complicated development of unquestionably " +
      "international typographical conventions demonstrates considerable " +
      "responsibility, naturally, whenever compositors compare alternatives.";
    const make = (id: string, extra = "") => {
      const p = document.createElement("p");
      p.id = id;
      p.setAttribute(
        "style",
        `width: 260px; text-align: justify; font: 17px Georgia, serif; margin: 0 0 1em; ${extra}`,
      );
      p.textContent = text;
      host.append(p);
      return p;
    };
    const control = make("wrap-control");
    // Declined at first scan, so it is not among the paragraphs the observers
    // were given.
    const adopted = make("wrap-adopted", "text-transform: capitalize;");
    const controller = window.__justif.justify([control, adopted], {
      hyphenate: window.__justif.hyphenateEnUS,
      expansion: false,
      tracking: false,
    });
    await controller.ready;
    // Let the viewport observers report first: adopting DURING the initial flush
    // is the easy case, since the synchronous seed still covers what is on screen.
    await new Promise((resolve) => setTimeout(resolve, 400));

    adopted.style.textTransform = "none";
    controller.rescan([adopted]);
    await new Promise((resolve) => setTimeout(resolve, 800));

    const corrections = (p: HTMLElement) =>
      [...p.querySelectorAll<HTMLElement>(".justif-seg")]
        .map((seg) => +parseFloat(getComputedStyle(seg).marginInlineEnd || "0").toFixed(2))
        .filter((margin) => margin !== 0);
    const out = { control: corrections(control), adopted: corrections(adopted) };
    controller.destroy();
    host.replaceChildren();
    return out;
  });

  // Identical text at an identical measure, so identical corrections. Uncorrected,
  // the adopted paragraph carries -1.5px pads its control does not have.
  expect(margins.control.length).toBeGreaterThan(0);
  expect(margins.adopted).toEqual(margins.control);
});

/**
 * A rescan of ONE paragraph must not cost the others their font convergence: the
 * controller's probes describe everything it holds, so a face arriving later
 * still re-measures the paragraphs waiting for it. Replacing the probe set with
 * the rescanned subset left them on their fallback line breaks for good.
 */
test("rescan() keeps font convergence for the paragraphs it did not read", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const FACE = "JunicodeAfterRescan";
    const host = document.getElementById("host")!;
    const make = (id: string, family: string) => {
      const p = document.createElement("p");
      p.id = id;
      p.style.cssText = `font-family:${family};text-align:justify;width:300px;margin:0 0 1em`;
      p.textContent =
        "them the that this then they there their theme thence thermal took time " +
        "these those through thought thorough threshold therefore thereafter";
      host.append(p);
      return p;
    };
    // The face is absent, so this first justifies in the fallback.
    const waiting = make("probe-waiting", `"${FACE}", monospace`);
    const other = make("probe-other", "Georgia, serif");
    const lines = (p: HTMLElement) =>
      [...p.querySelectorAll<HTMLElement>(".justif-seg")].map((s) =>
        (s.textContent ?? "").trim(),
      );

    const controller = window.__justif.justify([waiting, other], { hyphenate: undefined });
    await controller.ready;
    const beforeLoad = lines(waiting);

    // A rescan driven by the OTHER paragraph entirely.
    other.style.letterSpacing = "0.3px";
    const rescanned = controller.rescan().map((p) => p.id);

    const face = new FontFace(FACE, 'url("/demo/fonts/Junicode-Roman.ttf")');
    document.fonts.add(face);
    await face.load();
    await new Promise((resolve) => setTimeout(resolve, 600));
    const afterLoad = lines(waiting);
    controller.destroy();
    host.replaceChildren();
    return { rescanned, beforeLoad, afterLoad };
  });

  expect(result.rescanned).toEqual(["probe-other"]);
  expect(result.beforeLoad.length).toBeGreaterThan(2);
  // The waiting paragraph re-measured on the real face, despite never being the
  // subject of the rescan.
  expect(result.afterLoad).not.toEqual(result.beforeLoad);
});

test("an unchanged native hang does not report or mutate a relayout", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const p = document.createElement("p");
    p.style.cssText =
      "width:340px;text-align:justify;font:17px Georgia,serif";
    p.textContent = "“A short native line.”";
    document.getElementById("host")!.replaceChildren(p);
    let relayouts = 0;
    const controller = window.__justif.justify(p, {
      expansion: false,
      tracking: false,
      onRelayout: () => relayouts++,
    });
    await controller.ready;
    await new Promise((resolve) => setTimeout(resolve, 0));
    const before = {
      relayouts,
      style: p.getAttribute("style"),
      indent: p.style.textIndent,
    };
    let styleMutations = 0;
    const observer = new MutationObserver((records) => {
      styleMutations += records.filter(
        (record) => record.type === "attributes" && record.attributeName === "style",
      ).length;
    });
    observer.observe(p, { attributes: true, attributeFilter: ["style"] });
    controller.refresh();
    await new Promise((resolve) => setTimeout(resolve, 0));
    observer.disconnect();
    const after = {
      relayouts,
      style: p.getAttribute("style"),
      indent: p.style.textIndent,
      styleMutations,
    };
    controller.destroy();
    return { before, after };
  });

  expect(result.before.indent).not.toBe("");
  expect(result.after).toEqual({ ...result.before, styleMutations: 0 });
});

test("pseudo-hyphens sit after their word, never overlapping it", async ({ page }) => {
  // Narrow measure + no emergency stretch: pass 2 must hyphenate.
  await page.evaluate(() => {
    document.getElementById("host")!.style.width = "230px";
  });
  await enhance(page, { hyphenate: true, protrusion: true, expansion: false, emergencyStretch: 0 });
  const gaps = await page.evaluate(() => {
    const out: Array<{ tail: string; gap: number }> = [];
    for (const h of document.querySelectorAll(".justif-hyphen")) {
      const prev = h.previousSibling;
      if (prev === null) continue;
      const range = document.createRange();
      range.selectNodeContents(prev);
      out.push({
        tail: (prev.textContent ?? "").slice(-12),
        gap: h.getBoundingClientRect().x - range.getBoundingClientRect().right,
      });
    }
    return out;
  });
  expect(gaps.length).toBeGreaterThan(0);
  for (const { tail, gap } of gaps) {
    expect(gap, `hyphen after "${tail}"`).toBeGreaterThan(-0.1);
    expect(gap, `hyphen after "${tail}"`).toBeLessThan(1);
  }
});

test("author emergency-break licences never strand a hyphen or blow spacing out", async ({
  page,
}) => {
  // overflow-wrap/word-break/line-break all let the engine break where the
  // text offers no opportunity. A line's ink deliberately overhangs the
  // measure (hanging hyphen + wrap-safety pad), so Chromium and Firefox read
  // it as overflowing and re-break at the segment/hyphen boundary, painting
  // the hyphen at the START of the next line. The deferred correction pass
  // then measures that coordinate as the line's painted end and stretches
  // word-spacing by most of a column width (50-75px, issue #10).
  for (const licence of [
    { "overflow-wrap": "break-word" },
    { "overflow-wrap": "anywhere" },
    { "word-break": "break-all" },
    { "line-break": "anywhere" },
  ]) {
    // A fresh document per licence. enhance() destroys the previous
    // controller first, and destroy() restores the style attribute snapshotted
    // at the FIRST justify() — writing the next licence before that would put
    // every iteration back on the first one.
    await openFixture(page);
    await page.evaluate((declarations) => {
      // Narrow measure: pass 2 must hyphenate for the licence to have a
      // segment/hyphen boundary to break at.
      document.getElementById("host")!.style.width = "230px";
      for (const p of document.querySelectorAll<HTMLElement>("#host p")) {
        for (const [property, value] of Object.entries(declarations)) {
          p.style.setProperty(property, value);
        }
      }
    }, licence);
    const label = Object.entries(licence)[0]!.join(": ");
    // Assert the licence is live on the paragraph BEFORE enhancement — which
    // deliberately overrides it — so this loop can't retest one licence four
    // times and read as four-way coverage.
    const applied = await page.evaluate(
      (property) =>
        getComputedStyle(document.querySelector<HTMLElement>("#host p")!).getPropertyValue(
          property,
        ),
      Object.keys(licence)[0]!,
    );
    expect(applied, `${label}: licence live before enhancement`).toBe(
      Object.values(licence)[0],
    );
    await enhance(page, { hyphenate: true });
    const lines = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("#host p")].flatMap((p) =>
        window.__justifLines(p).lines.map((l) => l.texts),
      ),
    );
    expect(lines.some((texts) => texts.includes("-")), `${label}: hyphenated`).toBe(true);
    for (const texts of lines) {
      // A hyphen belongs to the line it ends. Stranded, it leads the next one.
      expect(texts.indexOf("-"), `${label}: line "${texts.join(" ").slice(0, 40)}"`).not.toBe(0);
    }
    const spacing = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("#host .justif-seg")].map(
        (s) => parseFloat(getComputedStyle(s).wordSpacing) || 0,
      ),
    );
    expect(Math.max(...spacing), `${label}: max word-spacing`).toBeLessThan(10);
  }
});

test("hyphens render as pseudo-content; words stay whole for AT and find", async ({ page }) => {
  // Narrow measure + no emergency stretch: pass 2 must hyphenate.
  await page.evaluate(() => {
    document.getElementById("host")!.style.width = "230px";
  });
  await enhance(page, { hyphenate: true, emergencyStretch: 0 });
  const hyphens = await page.locator(".justif-hyphen").count();
  expect(hyphens).toBeGreaterThan(0);
  const hyphenTexts = await page.evaluate(() =>
    [...document.querySelectorAll(".justif-hyphen")].map((el) => el.textContent),
  );
  expect(hyphenTexts.every((t) => t === "")).toBe(true);
  // A hyphenated word is findable as one word across the zero-width joint.
  const found = await page.evaluate(() => {
    const hyphen = document.querySelector(".justif-hyphen")!;
    // The hyphen's previous sibling is the .justif-seg SPAN holding the
    // word's head fragment (not a text node — use textContent).
    const head = (hyphen.previousSibling?.textContent ?? "").split(" ").at(-1) ?? "";
    // Reconstruct the full word from textContent (no hyphen pollutes it).
    // Anchor the head fragment at a word start — a short head like "as"
    // (from "as-tonished") would otherwise match inside an earlier word.
    const text = document.getElementById("p1")!.textContent ?? "";
    const escaped = head.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const word = new RegExp(`(?:^|\\s)(${escaped}\\S*)`).exec(text)?.[1];
    if (word === undefined || word.length < 4) {
      throw new Error(`failed to reconstruct hyphenated word from fragment "${head}" (got "${word}")`);
    }
    const r = window.find(word, false, false, false);
    getSelection()?.removeAllRanges();
    return { word, found: r };
  });
  expect(found.found, `word "${found.word}" findable across hyphen break`).toBe(true);
  const text = await page.evaluate(() => document.getElementById("p1")!.textContent);
  expect(text!.replace(/\s+/g, " ")).toContain("olden times when wishing still helped");
});

test("hyphens: none is honored on a run whose typography matches its paragraph", async ({
  page,
}) => {
  // `hyphens` is deliberately absent from the measurement cache key (it
  // cannot change a width), so a run that differs ONLY there must still get
  // its own styling context: otherwise it collapses into the paragraph's and
  // silently inherits `auto`. The distinct-key paragraph is the reference —
  // one hundredth of a pixel of letter-spacing used to be what decided
  // whether the same CSS worked.
  const result = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    host.style.width = "150px";
    const make = (id: string, spanStyle: string): HTMLParagraphElement => {
      const p = document.createElement("p");
      p.id = id;
      p.style.hyphens = "auto";
      p.innerHTML = `Fox <span class="target" style="${spanStyle}">incomprehensibilities</span> end.`;
      return p;
    };
    const sameKey = make("nohyph-same", "hyphens: none");
    const distinctKey = make("nohyph-distinct", "hyphens: none; letter-spacing: 0.01px");
    const control = make("nohyph-control", "");
    host.replaceChildren(sameKey, distinctKey, control);
    const c = window.__justif.justify([sameKey, distinctKey, control], {
      hyphenate: window.__justif.hyphenateEnUS,
    });
    await c.ready;
    const fragments = (p: HTMLElement): string[] =>
      [...p.querySelectorAll<HTMLElement>(".target .justif-seg")].map((s) => s.textContent ?? "");
    return {
      same: fragments(sameKey),
      distinct: fragments(distinctKey),
      control: fragments(control),
    };
  });
  // The control proves the measure really does force a break inside the word.
  expect(result.control.length).toBeGreaterThan(1);
  expect(result.same).toEqual(["incomprehensibilities"]);
  expect(result.distinct).toEqual(["incomprehensibilities"]);
});

test("find-in-page matches phrases across line breaks", async ({ page }) => {
  await enhance(page, { hyphenate: true, protrusion: false, hangingPunctuation: "none", expansion: false });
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

test("links wrap across lines as single elements with exact text", async ({ page }) => {
  await enhance(page, { hyphenate: true });
  const links = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLAnchorElement>("#p2 a")].map((a) => ({
      href: a.getAttribute("href"),
      id: a.id,
      text: a.textContent,
    })),
  );
  expect(links.length).toBe(2); // never cloned
  expect(links[0]).toEqual({
    href: "#target",
    id: "link1",
    text: "rolled straight into the water",
  });
  // Exact text: no adjacent prose spaces leak into the element (they would
  // extend the underline and the accessible name).
  expect(links[1]).toEqual({ href: "#well", id: "link2", text: "the deep well" });
});

test("coalesces JSX-style literal-space text nodes", async ({ page }) => {
  const results = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const paragraphs: HTMLElement[] = [];
    const originals = new Map<string, string>();
    const link = (): HTMLAnchorElement => {
      const a = document.createElement("a");
      a.href = "https://magit.vc/";
      a.textContent = "Magit";
      return a;
    };
    const add = (p: HTMLElement): void => {
      p.style.width = "280px";
      host.append(p);
      paragraphs.push(p);
      originals.set(p.id, p.textContent ?? "");
    };

    for (const comments of [false, true]) {
      const p = document.createElement("p");
      p.id = comments ? "jsx-space-comment" : "jsx-space-adjacent";
      p.append(
        document.createTextNode(
          "Magritte is a fast, keyboard-first git client imbued with the spirit of",
        ),
      );
      // Server-rendered JSX may delimit adjacent text children with comments.
      if (comments) p.append(document.createComment(""));
      // JSX's {" "} is emitted as its own text node.
      p.append(
        document.createTextNode(" "),
        link(),
        document.createTextNode(", no Emacs required."),
      );
      add(p);
    }

    // Exercise the mirrored form too. At a real element boundary the
    // renderer may still need NBSP for deterministic wrapping, but splitting
    // the following prose into JSX text children must not create another run.
    for (const explicit of [false, true]) {
      const p = document.createElement("p");
      p.id = explicit ? "jsx-space-after-explicit" : "jsx-space-after-merged";
      p.append(
        document.createTextNode(
          "Magritte is a fast, keyboard-first git client inspired by ",
        ),
        link(),
      );
      const suffix = "and designed for fast work without requiring Emacs.";
      if (explicit) {
        p.append(
          document.createComment(""),
          document.createTextNode(" "),
          document.createTextNode(suffix),
        );
      } else {
        p.append(document.createTextNode(` ${suffix}`));
      }
      add(p);
    }

    const controller = window.__justif.justify(paragraphs, {
      expansion: false,
      protrusion: false,
      hangingPunctuation: "none",
    });
    await controller.ready;
    return paragraphs.map((p) => ({
      id: p.id,
      enhanced: p.hasAttribute("data-justif"),
      original: originals.get(p.id),
      rendered: p.textContent,
      linkText: p.querySelector("a")?.textContent,
      lines: window.__justifLines(p).lines.length,
      segments: [...p.querySelectorAll<HTMLElement>(".justif-seg")].map((s) => s.textContent),
    }));
  });

  for (const result of results) {
    expect(result.enhanced, result.id).toBe(true);
    expect(result.lines, result.id).toBeGreaterThan(1);
    expect(result.linkText, result.id).toBe("Magit");
  }

  const adjacent = results.find((r) => r.id === "jsx-space-adjacent")!;
  const comment = results.find((r) => r.id === "jsx-space-comment")!;
  expect(adjacent.rendered).toBe(adjacent.original);
  expect(comment.rendered).toBe(comment.original);
  expect(comment.segments).toEqual(adjacent.segments);

  const mergedAfter = results.find((r) => r.id === "jsx-space-after-merged")!;
  const explicitAfter = results.find((r) => r.id === "jsx-space-after-explicit")!;
  expect(explicitAfter.rendered?.replace(/\u00a0/g, " ")).toBe(explicitAfter.original);
  expect(explicitAfter.rendered).toBe(mergedAfter.rendered);
  expect(explicitAfter.segments).toEqual(mergedAfter.segments);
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
    const range = (
      start: Node,
      startOffset: number,
      end: Node,
      endOffset: number,
    ): Range => {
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
    const leadingEmpty = copy([range(previousText, previousText.length, followingText, followingText.length)]);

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

test("fixed-width Unicode spaces retain their text and native advances", async ({
  page,
}) => {
  const source =
    "Alpha\u2002beta marks an en space while gamma\u2003delta marks an em space " +
    "inside a paragraph long enough to require several carefully justified lines. " +
    "Two adjacent marks remain visible here:\u2003\u2003and figure\u2007space plus " +
    "narrow\u202Fspace retain their source characters through rendering and copying.";
  const native = await page.evaluate((text) => {
    const host = document.createElement("div");
    host.id = "fixed-space-host";
    host.style.width = "420px";
    const p = document.createElement("p");
    p.id = "fixed-space-paragraph";
    p.style.cssText =
      "font:20px/1.5 Georgia,serif;text-align:justify;word-spacing:11px;margin:0";
    p.textContent = text;
    host.append(p);
    document.body.append(host);

    const probe = document.createElement("span");
    probe.style.cssText =
      "position:absolute;visibility:hidden;white-space:pre;font:20px/1.5 Georgia,serif;" +
      "word-spacing:11px";
    document.body.append(probe);
    const widths: Array<{ char: string; width: number }> = [];
    for (const char of text) {
      if (char !== "\u2002" && char !== "\u2003") continue;
      probe.textContent = char;
      widths.push({ char, width: probe.getBoundingClientRect().width });
    }
    probe.remove();
    return widths;
  }, source);

  await enhance(page, { expansion: false }, "#fixed-space-host p");
  await waitForQuiescence(page, "#fixed-space-host");

  const enhanced = await page.evaluate(() => {
    const p = document.getElementById("fixed-space-paragraph")!;
    const range = document.createRange();
    const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    const widths: Array<{ char: string; width: number }> = [];
    for (
      let node = walker.nextNode() as Text | null;
      node !== null;
      node = walker.nextNode() as Text | null
    ) {
      for (let i = 0; i < node.length; i++) {
        const char = node.data[i]!;
        if (char !== "\u2002" && char !== "\u2003") continue;
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        const tracking = parseFloat(getComputedStyle(node.parentElement!).letterSpacing) || 0;
        widths.push({
          char,
          width: range.getBoundingClientRect().width - tracking,
        });
      }
    }

    const selection = getSelection()!;
    range.selectNodeContents(p);
    selection.removeAllRanges();
    selection.addRange(range);
    const copy = new ClipboardEvent("copy", {
      clipboardData: new DataTransfer(),
      cancelable: true,
    });
    document.dispatchEvent(copy);
    selection.removeAllRanges();

    return {
      enhanced: p.hasAttribute("data-justif"),
      text: p.textContent,
      copied: copy.clipboardData!.getData("text/plain"),
      widths,
    };
  });

  expect(enhanced.enhanced).toBe(true);
  expect(enhanced.text).toBe(source);
  expect(enhanced.copied).toBe(source);
  expect(enhanced.widths.map(({ char }) => char)).toEqual(native.map(({ char }) => char));
  for (let i = 0; i < native.length; i++) {
    expect(enhanced.widths[i]!.width).toBeCloseTo(native[i]!.width, 0);
  }
  expect(enhanced.widths.filter(({ char }) => char === "\u2003")).toHaveLength(3);
});

test("figure-space breaks preserve adjacent source spaces and fit", async ({ page }) => {
  const source = "Charlie delta \u2007 —BBBB echo foxtrot golf hotel.";
  await page.evaluate((text) => {
    const host = document.createElement("div");
    host.id = "figure-space-break-host";
    for (let width = 70; width <= 180; width += 5) {
      const p = document.createElement("p");
      p.style.cssText =
        `width:${width}px;font:16px/1.5 Georgia,serif;text-align:justify;margin:0`;
      p.textContent = text;
      host.append(p);
    }
    document.body.append(host);
  }, source);

  await enhance(page, { expansion: false }, "#figure-space-break-host p");

  const result = await page.evaluate((text) => {
    let sawDashOnNextLine = false;
    let sawNaturalHangGlue = false;
    let mismatch = "";
    for (const p of document.querySelectorAll<HTMLElement>("#figure-space-break-host p")) {
      if (p.textContent !== text) {
        mismatch = p.textContent ?? "";
        break;
      }
      const segments = [...p.querySelectorAll<HTMLElement>(":scope > .justif-seg")];
      const figureIndex = segments.findIndex((segment) => segment.textContent?.includes("\u2007"));
      const figure = segments[figureIndex];
      const dash = segments.find((segment) => segment.textContent?.includes("—"));
      if (
        figure !== undefined &&
        dash !== undefined &&
        dash.getBoundingClientRect().top > figure.getBoundingClientRect().top + 1
      ) {
        sawDashOnNextLine = true;
        const preceding = segments[figureIndex - 1];
        if (
          preceding?.textContent === " " &&
          Math.abs(Number.parseFloat(getComputedStyle(preceding).wordSpacing) || 0) < 0.01
        ) {
          sawNaturalHangGlue = true;
        }
      }
    }
    return { mismatch, sawDashOnNextLine, sawNaturalHangGlue };
  }, source);

  expect(result.mismatch).toBe("");
  expect(result.sawDashOnNextLine).toBe(true);
  expect(result.sawNaturalHangGlue).toBe(true);
});

test("fixed-width spaces never open a soft-wrapped line", async ({ page }) => {
  const source =
    "AAAA \u2003BBBB CCCC\u2003\u2003DDDD EEEE \u2002FFFF GGGG\u2002\u2003HHHH " +
    "IIII \u2003JJJJ KKKK\u2003\u2003LLLL.";
  await page.evaluate((text) => {
    const host = document.createElement("div");
    host.id = "fixed-space-wrap-host";
    host.style.width = "150px";
    const p = document.createElement("p");
    p.style.cssText = "font:20px/1.5 Georgia,serif;text-align:justify;margin:0";
    p.textContent = text;
    host.append(p);
    document.body.append(host);
  }, source);

  await enhance(page, { expansion: false }, "#fixed-space-wrap-host p");

  const result = await page.evaluate(() => {
    const p = document.querySelector<HTMLElement>("#fixed-space-wrap-host p")!;
    const firstByLine = new Map<number, string>();
    for (const segment of p.querySelectorAll<HTMLElement>(":scope > .justif-seg")) {
      const top = Math.round(segment.getBoundingClientRect().top);
      if (!firstByLine.has(top)) firstByLine.set(top, segment.textContent ?? "");
    }
    return {
      enhanced: p.hasAttribute("data-justif"),
      text: p.textContent,
      firstSegments: [...firstByLine.values()],
    };
  });

  expect(result.enhanced).toBe(true);
  expect(result.text).toBe(source);
  expect(result.firstSegments.length).toBeGreaterThan(2);
  for (const text of result.firstSegments.slice(1)) {
    expect(text).not.toMatch(/^[\u1680\u2000-\u200A\u205F\u3000]/);
  }
});

test("fixed-width spaces introduce no artificial body-line slack", async ({
  page,
}) => {
  const source =
    "AAAA \u2003BBBB begins the first example. CCCC \u2003DDDD follows it, then " +
    "EEEE \u2002FFFF and GGGG \u2003HHHH make the wrapping choice visible as " +
    "the measure changes.";
  await page.evaluate((text) => {
    const host = document.createElement("div");
    host.id = "fixed-space-quality-host";
    host.style.width = "334px";
    const p = document.createElement("p");
    p.style.cssText = "font:20px/1.5 Georgia,serif;text-align:justify;margin:0";
    p.textContent = text;
    host.append(p);
    document.body.append(host);
  }, source);

  await enhance(page, { expansion: false }, "#fixed-space-quality-host p");

  const result = await page.evaluate(() => {
    const p = document.querySelector<HTMLElement>("#fixed-space-quality-host p")!;
    const paragraphRect = p.getBoundingClientRect();
    const lines = new Map<number, { first: string; last: string; inkEnd: number }>();
    for (const segment of p.querySelectorAll<HTMLElement>(":scope > .justif-seg")) {
      const rect = segment.getBoundingClientRect();
      const top = Math.round(rect.top);
      const text = segment.textContent ?? "";
      const line = lines.get(top) ?? {
        first: text,
        last: text,
        inkEnd: paragraphRect.left,
      };
      line.last = text;
      if (!/^[\u1680\u2000-\u200A\u205F\u3000]+$/u.test(text)) {
        const trailing = text.match(/\s+$/u)?.[0].length ?? 0;
        const node = segment.firstChild;
        if (trailing > 0 && node instanceof Text && node.length > trailing) {
          const range = document.createRange();
          range.setStart(node, 0);
          range.setEnd(node, node.length - trailing);
          line.inkEnd = Math.max(line.inkEnd, range.getBoundingClientRect().right);
        } else {
          line.inkEnd = Math.max(line.inkEnd, rect.right);
        }
      }
      lines.set(top, line);
    }
    return {
      enhanced: p.hasAttribute("data-justif"),
      text: p.textContent,
      lines: [...lines.values()].map((line) => ({
        first: line.first,
        last: line.last,
        fill: (line.inkEnd - paragraphRect.left) / paragraphRect.width,
      })),
    };
  });

  expect(result.enhanced).toBe(true);
  expect(result.text).toBe(source);
  for (const line of result.lines.slice(0, -1)) {
    expect(line.first).not.toMatch(/^[\u1680\u2000-\u200A\u205F\u3000]/);
    expect(line.fill).toBeGreaterThan(0.9);
  }
});

test("adjacent fixed-space runs wrap only after the complete run", async ({
  page,
}) => {
  const source =
    "Adjacent spaces stay intact: AAAA\u2003\u2003BBBB, CCCC\u2002\u2003DDDD, " +
    "and EEEE\u2003\u2002\u2003FFFF all remain complete fixed-space runs when a line wraps.";
  await page.evaluate((text) => {
    const host = document.createElement("div");
    host.id = "adjacent-fixed-space-quality-host";
    host.style.width = "240px";
    const p = document.createElement("p");
    p.style.cssText = "font:18px/1.5 Georgia,serif;text-align:justify;margin:0";
    p.textContent = text;
    host.append(p);
    document.body.append(host);
  }, source);

  await enhance(page, { expansion: false }, "#adjacent-fixed-space-quality-host p");

  const result = await page.evaluate(() => {
    const p = document.querySelector<HTMLElement>("#adjacent-fixed-space-quality-host p")!;
    const segments = [
      ...p.querySelectorAll<HTMLElement>(":scope > .justif-seg"),
    ];
    const lines = new Map<number, { first: string; last: string }>();
    let adjacentPairs = 0;
    let adjacentPairsShareLine = true;
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i]!;
      const top = Math.round(segment.getBoundingClientRect().top);
      const text = segment.textContent ?? "";
      const line = lines.get(top) ?? { first: text, last: text };
      line.last = text;
      lines.set(top, line);
      const next = segments[i + 1];
      if (
        next !== undefined &&
        /^[\u1680\u2000-\u200A\u205F\u3000]$/u.test(text) &&
        /^[\u1680\u2000-\u200A\u205F\u3000]$/u.test(next.textContent ?? "")
      ) {
        adjacentPairs++;
        if (Math.round(next.getBoundingClientRect().top) !== top) {
          adjacentPairsShareLine = false;
        }
      }
    }
    return {
      text: p.textContent,
      adjacentPairs,
      adjacentPairsShareLine,
      lines: [...lines.values()],
    };
  });

  expect(result.text).toBe(source);
  expect(result.adjacentPairs).toBeGreaterThan(0);
  expect(result.adjacentPairsShareLine).toBe(true);
  for (const line of result.lines.slice(0, -1)) {
    expect(line.first).not.toMatch(/^[\u1680\u2000-\u200A\u205F\u3000]/);
  }
});

test("fixed-space paragraphs remain stable with tracking and expansion", async ({
  page,
}) => {
  const source =
    "Variable-width letters surround AAAA\u2003BBBB and CCCC\u2002\u2003DDDD " +
    "while ordinary spaces retain enough flexibility for several balanced lines.";
  await page.evaluate(async (text) => {
    await document.fonts.load('18px "Junicode"');
    const host = document.createElement("div");
    host.id = "fixed-space-expansion-host";
    host.style.width = "280px";
    const p = document.createElement("p");
    p.style.cssText =
      'font:18px/1.5 "Junicode",Georgia,serif;text-align:justify;margin:0';
    p.textContent = text;
    host.append(p);
    document.body.append(host);
  }, source);

  // Expansion and tracking both use their public defaults.
  await enhance(page, {}, "#fixed-space-expansion-host p");

  const result = await page.evaluate(() => {
    const p = document.querySelector<HTMLElement>("#fixed-space-expansion-host p")!;
    const lines = new Map<number, { first: string; maxWordSpacing: number }>();
    let stretched = 0;
    for (const segment of p.querySelectorAll<HTMLElement>(":scope > .justif-seg")) {
      const top = Math.round(segment.getBoundingClientRect().top);
      const text = segment.textContent ?? "";
      const line = lines.get(top) ?? { first: text, maxWordSpacing: 0 };
      line.maxWordSpacing = Math.max(
        line.maxWordSpacing,
        Number.parseFloat(getComputedStyle(segment).wordSpacing) || 0,
      );
      lines.set(top, line);
      if (segment.style.fontStretch !== "") stretched++;
    }
    return {
      enhanced: p.hasAttribute("data-justif"),
      text: p.textContent,
      stretched,
      lines: [...lines.values()],
    };
  });

  expect(result.enhanced).toBe(true);
  expect(result.text).toBe(source);
  expect(result.stretched).toBeGreaterThan(0);
  expect(result.lines.length).toBeGreaterThan(2);
  for (const line of result.lines.slice(0, -1)) {
    expect(line.first).not.toMatch(/^[\u1680\u2000-\u200A\u205F\u3000]/);
    expect(line.maxWordSpacing).toBeLessThan(18);
  }
});

test("a fixed-space run ending a line beside a float hangs whole", async ({
  page,
}) => {
  // Beside a float the engines fit a line by its physical ink width, so its
  // hang has to leave the line box for real rather than ride on an end
  // margin. A trailing separator run hangs SEVERAL boxes: hang one of them
  // and the rest either drops the whole line below the float or gets
  // squeezed back out of the line's word spaces. The second shape also
  // hangs the collapsible space in front of the run.
  const sources = {
    welded:
      "an all too common one at that. Wide\u2003\u2003\u2003 gaps and rivers of " +
      "whitespace certainly do not honor content and more words here to fill.",
    spaced:
      "an all too common one at that. Wide \u2003\u2003\u2003 gaps and rivers of " +
      "whitespace certainly do not honor content and more words here to fill.",
  };
  /** The fixture paragraphs' own line box: 20px × 1.35. */
  const LINE_HEIGHT_PX = 27;
  await page.evaluate((texts) => {
    const host = document.createElement("div");
    host.id = "float-fixed-space-host";
    for (const [id, text] of Object.entries(texts)) {
      const p = document.createElement("p");
      p.id = `float-fixed-space-${id}`;
      p.style.cssText = "font:20px/1.35 Georgia,serif;text-align:justify;margin:0 0 24px";
      const marker = document.createElement("span");
      marker.className = "marker";
      marker.style.cssText =
        "float:left;width:80px;height:80px;margin-right:8px;background:#ddd";
      p.append(marker, document.createTextNode(text));
      host.append(p);
    }
    document.body.append(host);
  }, sources);

  await enhance(page, {}, "#float-fixed-space-host p");

  interface Measured {
    paragraph: string;
    width: number;
    /** Largest step between successive line tops. A line the engine refuses
     * to fit beside the float lands under it, leaving the float's whole
     * height as a hole in the text. */
    topStep: number;
    /** Lines ending in a fixed-separator run while beside the float. */
    runEnds: Array<{
      /** Narrowest gap on the line as a fraction of the natural space
       * advance: a fully shrunken line keeps most of it, a line paying for
       * an unhung run loses all of it and sets its words on top of each
       * other. */
      gapRatio: number;
      /** Distance from the line's painted end to the measure. */
      endGap: number;
    }>;
  }
  const measured: Measured[] = [];
  // From 210px up: at 200 the measure beside the float leaves this text no
  // spare at all, and the engines drop the line below the float on any build.
  for (const width of [210, 220, 230, 240, 260, 280]) {
    await page.evaluate((w) => {
      const host = document.getElementById("float-fixed-space-host")!;
      host.style.width = `${w}px`;
      // These paragraphs are appended below every other fixture block, well
      // past the viewport, and a resize there parks its corrections until
      // the reveal observer promotes them. An uncorrected line carries the
      // model's drift in its ink — which beside a float, where the fit test
      // reads ink and not the safety margin, is enough to drop a line under
      // the float on its own. Assert about the corrected geometry the reader
      // sees: scroll the paragraphs in, and let quiescence cover the reveal.
      host.scrollIntoView({ block: "center" });
    }, width);
    await waitForQuiescence(page, "#float-fixed-space-host");
    measured.push(
      ...(await page.evaluate((w) => {
        const probe = document.createElement("span");
        probe.style.cssText =
          "font:20px/1.35 Georgia,serif;position:absolute;visibility:hidden;white-space:pre";
        document.body.append(probe);
        probe.textContent = "a a";
        const spaced = probe.getBoundingClientRect().width;
        probe.textContent = "aa";
        const space = spaced - probe.getBoundingClientRect().width;
        probe.remove();

        return [...document.querySelectorAll<HTMLElement>("#float-fixed-space-host p")].map(
          (p) => {
            const box = p.getBoundingClientRect();
            const markerWidth = p
              .querySelector<HTMLElement>(".marker")!
              .getBoundingClientRect().width;
            const lines = new Map<
              number,
              { top: number; left: number; right: number; last: string; gap: number }
            >();
            for (const segment of p.querySelectorAll<HTMLElement>(".justif-seg")) {
              const rect = segment.getBoundingClientRect();
              const text = segment.textContent ?? "";
              const top = Math.round(rect.top);
              const line = lines.get(top) ?? {
                top,
                left: rect.left,
                right: rect.right,
                last: text,
                gap: Infinity,
              };
              line.right = Math.max(line.right, rect.right);
              line.last = text;
              if (text.includes(" ")) {
                const wordSpacing =
                  Number.parseFloat(getComputedStyle(segment).wordSpacing) || 0;
                line.gap = Math.min(line.gap, space + wordSpacing);
              }
              lines.set(top, line);
            }
            const tops = [...lines.keys()].sort((a, b) => a - b);
            let topStep = 0;
            for (let i = 1; i < tops.length; i++) {
              topStep = Math.max(topStep, tops[i]! - tops[i - 1]!);
            }
            const runEnds = [...lines.values()]
              .filter(
                (line) =>
                  /^[\u1680\u2000-\u200A\u205F\u3000]+$/u.test(line.last) &&
                  line.left > box.left + markerWidth * 0.8,
              )
              .map((line) => ({
                gapRatio: line.gap === Infinity ? 1 : line.gap / space,
                endGap: box.right - line.right,
              }));
            return { paragraph: p.id, width: w, topStep, runEnds };
          },
        );
      }, width)),
    );
  }

  const texts = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("#float-fixed-space-host p")].map((p) => ({
      id: p.id,
      text: p.textContent ?? "",
      enhanced: p.hasAttribute("data-justif"),
    })),
  );
  for (const { id, text, enhanced } of texts) {
    expect(enhanced, `${id} is enhanced`).toBe(true);
    // The run and the space hung with it are source text, not spacing:
    // hanging them must not consume either.
    expect(text, `${id} keeps its separator run`).toContain(
      id.endsWith("spaced") ? "Wide \u2003\u2003\u2003" : "Wide\u2003\u2003\u2003",
    );
  }

  for (const shape of Object.keys(sources)) {
    const paragraph = `float-fixed-space-${shape}`;
    const own = measured.filter((entry) => entry.paragraph === paragraph);
    for (const entry of own) {
      expect
        .soft(entry.topStep, `${shape} at ${entry.width}px sets every line beside the float`)
        .toBeLessThan(LINE_HEIGHT_PX * 1.5);
      for (const line of entry.runEnds) {
        expect
          .soft(line.gapRatio, `${shape} at ${entry.width}px keeps its word spaces`)
          .toBeGreaterThan(0.5);
        expect
          .soft(line.endGap, `${shape} at ${entry.width}px fills the measure`)
          .toBeLessThan(2);
        expect
          .soft(line.endGap, `${shape} at ${entry.width}px stays inside the measure`)
          .toBeGreaterThan(-2);
      }
    }
    // Checked last so the diagnostics above are reported too: without a line
    // that ends at the run while beside the float, they would all pass on a
    // build that simply drops such lines under it.
    expect(
      own.reduce((sum, entry) => sum + entry.runEnds.length, 0),
      `${shape} ends a line at the run beside the float`,
    ).toBeGreaterThan(0);
  }
});

test("a parked line beside a float still fits beside it", async ({ page }) => {
  // A paragraph the viewport observers call far parks its corrections: after
  // a resize its lines keep the model's drift in their ink until the reader
  // scrolls them in. Beside a float that is the state that matters, because
  // the fit test reads the line's advance and NOT the negative end margin
  // the wrap-safety pad lives in — so a few hundredths of a pixel used to
  // put a whole line under the float and leave a float-sized hole in the
  // text. The pad is shed from the closing box's advance instead, and a hang
  // too big for that box to shed is paid for in spacing. Nothing here is
  // scrolled into view: that is the point.
  // Not covered here: a line whose trailing punctuation hangs FAR (a comma
  // and a close quote together ask for more than the closing cluster's whole
  // advance). Chromium fits such a line beside a float by where its glyphs
  // PAINT, and a hang paints outside the box by definition, so no shed
  // represents it there — the line still drops while parked, as it did
  // before this test existed. Its corrected geometry is fine in all three
  // engines, which is why the sweep above this one covers it.
  const sources = {
    plain:
      "an all too common one at that. Wide gaps and rivers of " +
      "whitespace certainly do not honor content and more words here to fill.",
    hyphenated:
      "an all too common one at that. Wide gaps and extraordinary rivers of " +
      "whitespace certainly do not honor complicated content and more here.",
    // A trailing fixed-separator run hangs whole boxes, several of them.
    separators:
      "an all too common one at that. Wide    gaps and rivers of " +
      "whitespace certainly do not honor content and more words here to fill.",
  };
  /** The fixture paragraphs' own line box: 20px × 1.35. */
  const LINE_HEIGHT_PX = 27;
  await page.evaluate((texts) => {
    const host = document.createElement("div");
    host.id = "parked-float-host";
    for (const [id, text] of Object.entries(texts)) {
      const p = document.createElement("p");
      p.id = `parked-float-${id}`;
      p.style.cssText = "font:20px/1.35 Georgia,serif;text-align:justify;margin:0 0 24px";
      const marker = document.createElement("span");
      marker.className = "marker";
      marker.style.cssText =
        "float:left;width:80px;height:80px;margin-right:8px;background:#ddd";
      p.append(marker, document.createTextNode(text));
      host.append(p);
    }
    document.body.append(host);
  }, sources);

  await enhance(page, { hyphenate: true }, "#parked-float-host p");

  // Widths chosen from a 205–300px sweep of all three engines: each one
  // dropped a line under the float on the build before this test, and the
  // set spans all three shapes and all three engines. Sub-pixel drift moves
  // the exact offenders between platforms, so the sweep's whole span is
  // sampled rather than one knife edge.
  const measured: Array<{ paragraph: string; width: number; topStep: number }> = [];
  for (const width of [221, 227, 229, 232, 243, 262, 281, 289, 294, 300]) {
    await page.evaluate((w) => {
      document.getElementById("parked-float-host")!.style.width = `${w}px`;
      // Back to the top: these paragraphs sit below every other fixture
      // block, so this is what leaves their corrections parked.
      window.scrollTo(0, 0);
    }, width);
    await waitForQuiescence(page, "#parked-float-host");
    measured.push(
      ...(await page.evaluate((w) => {
        return [...document.querySelectorAll<HTMLElement>("#parked-float-host p")].map((p) => {
          const tops = new Set<number>();
          for (const segment of p.querySelectorAll<HTMLElement>(".justif-seg")) {
            tops.add(Math.round(segment.getBoundingClientRect().top));
          }
          const sorted = [...tops].sort((a, b) => a - b);
          let topStep = 0;
          for (let i = 1; i < sorted.length; i++) {
            topStep = Math.max(topStep, sorted[i]! - sorted[i - 1]!);
          }
          return { paragraph: p.id, width: w, topStep };
        });
      }, width)),
    );
  }

  for (const entry of measured) {
    expect
      .soft(
        entry.topStep,
        `${entry.paragraph} at ${entry.width}px sets every line beside the float while parked`,
      )
      .toBeLessThan(LINE_HEIGHT_PX * 1.5);
  }
  // The paragraphs must actually have been parked: a correction that ran
  // would rescue these lines and the assertions above would prove nothing.
  const parked = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("#parked-float-host p")].every(
      (p) => p.getBoundingClientRect().top > window.innerHeight,
    ),
  );
  expect(parked, "the paragraphs stayed below the viewport").toBe(true);
});

test("Unicode line and paragraph separators leave paragraphs native", async ({
  page,
}) => {
  const sources = [
    "A line separator\u2028must remain under native browser layout.",
    "A paragraph separator\u2029must remain under native browser layout.",
  ];
  await page.evaluate((texts) => {
    const host = document.createElement("div");
    host.id = "forced-separator-host";
    host.style.width = "340px";
    for (const text of texts) {
      const p = document.createElement("p");
      p.style.cssText = "font:20px/1.5 Georgia,serif;text-align:justify;margin:0";
      p.textContent = text;
      host.append(p);
    }
    document.body.append(host);
  }, sources);

  await enhance(page, {}, "#forced-separator-host p");

  const result = await page
    .locator("#forced-separator-host p")
    .evaluateAll((paragraphs) =>
      paragraphs.map((p) => ({
        enhanced: p.hasAttribute("data-justif"),
        text: p.textContent,
        segments: p.querySelectorAll(".justif-seg").length,
      })),
    );
  expect(result).toEqual(
    sources.map((text) => ({ enhanced: false, text, segments: 0 })),
  );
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

test("text autosizing is disabled before scanning and author styles are restored", async ({
  page,
}) => {
  const r = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    host.replaceChildren();

    const p = document.createElement("p");
    p.style.cssText =
      "width:340px;font:17px/1.45 Georgia,serif;text-align:justify;color:rgb(1,2,3)";
    p.style.setProperty("-webkit-text-size-adjust", "145%", "important");
    p.style.setProperty("text-size-adjust", "145%", "important");
    p.innerHTML =
      "In <strong>olden times</strong> <em>wishing still helped one</em>, there lived a king whose daughters " +
      "were all beautiful, and the youngest astonished the sun whenever it shone in her face.";
    const strong = p.querySelector<HTMLElement>("strong")!;
    const em = p.querySelector<HTMLElement>("em")!;
    em.style.color = "rgb(4, 5, 6)";
    em.style.setProperty("-webkit-text-size-adjust", "160%", "important");
    em.style.setProperty("text-size-adjust", "160%", "important");

    const skipped = document.createElement("p");
    skipped.style.cssText =
      "width:340px;font:17px/1.45 Georgia,serif;text-align:justify;text-transform:capitalize";
    skipped.textContent = "This unsupported paragraph must remain byte-identical.";
    host.append(p, skipped);

    const original = {
      pStyle: p.getAttribute("style"),
      strongStyle: strong.getAttribute("style"),
      emStyle: em.getAttribute("style"),
      markup: p.innerHTML,
      skippedStyle: skipped.getAttribute("style"),
    };
    const supportedProperties = ["text-size-adjust", "-webkit-text-size-adjust"].filter(
      (property) => CSS.supports(property, "100%"),
    );
    const adjustments = (el: HTMLElement) =>
      supportedProperties.map((property) => ({
        property,
        value: el.style.getPropertyValue(property),
        priority: el.style.getPropertyPriority(property),
      }));

    let pAtFirstRead: ReturnType<typeof adjustments> | null = null;
    let strongAtFirstRead: ReturnType<typeof adjustments> | null = null;
    let emAtFirstRead: ReturnType<typeof adjustments> | null = null;
    const nativeGetComputedStyle = window.getComputedStyle;
    window.getComputedStyle = ((element: Element, pseudo?: string | null) => {
      if (element === p && pAtFirstRead === null) pAtFirstRead = adjustments(p);
      if (element === strong && strongAtFirstRead === null) {
        strongAtFirstRead = adjustments(strong);
      }
      if (element === em && emAtFirstRead === null) emAtFirstRead = adjustments(em);
      return nativeGetComputedStyle.call(window, element, pseudo);
    }) as typeof window.getComputedStyle;

    let skippedStyleSeenByCallback: string | null = null;
    let controller: ReturnType<typeof window.__justif.justify>;
    try {
      controller = window.__justif.justify([p, skipped], {
        protrusion: false,
        hangingPunctuation: "none",
        expansion: false,
        onSkip(el: HTMLElement) {
          if (el === skipped) skippedStyleSeenByCallback = el.getAttribute("style");
        },
      });
    } finally {
      window.getComputedStyle = nativeGetComputedStyle;
    }
    await controller.ready;

    const rendered = {
      pAdjustments: adjustments(p),
      segmentAdjustments: [...p.querySelectorAll<HTMLElement>(".justif-seg")].map(adjustments),
      strongStyle: p.querySelector("strong")?.getAttribute("style") ?? null,
      skippedStyle: skipped.getAttribute("style"),
    };
    controller.destroy();

    return {
      supportedProperties,
      pAtFirstRead,
      strongAtFirstRead,
      emAtFirstRead,
      skippedStyleSeenByCallback,
      rendered,
      restored: {
        pStyle: p.getAttribute("style"),
        strongStyle: strong.getAttribute("style"),
        emStyle: em.getAttribute("style"),
        markup: p.innerHTML,
        skippedStyle: skipped.getAttribute("style"),
      },
      original,
    };
  });

  const pinned = r.supportedProperties.map((property) => ({
    property,
    value: "100%",
    priority: "important",
  }));
  expect(r.pAtFirstRead).toEqual(pinned);
  expect(r.strongAtFirstRead).toEqual(pinned);
  expect(r.emAtFirstRead).toEqual(pinned);
  expect(r.skippedStyleSeenByCallback).toBe(r.original.skippedStyle);
  expect(r.rendered.pAdjustments).toEqual(pinned);
  expect(r.rendered.segmentAdjustments.length).toBeGreaterThan(0);
  for (const adjustments of r.rendered.segmentAdjustments) expect(adjustments).toEqual(pinned);
  expect(r.rendered.strongStyle).toBeNull();
  expect(r.rendered.skippedStyle).toBe(r.original.skippedStyle);
  expect(r.restored).toEqual(r.original);
});

test("nowrap lines do not widen a paragraph in a fit-content grid column", async ({
  page,
}) => {
  await openFixture(page);
  const r = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    document.body.replaceChildren(host);
    document.body.style.margin = "0";
    // The reported case, and the narrowest reproduction of it: the paragraph
    // sits DIRECTLY in a column sized to its own content, so its generated
    // nowrap lines are what the column measures. WebKit reads their combined
    // width where the other engines do not, and the column grows past its
    // fit-content ceiling. A paragraph one wrapper deeper, or in a `1fr`
    // column, is insulated and reproduces nothing.
    host.style.cssText =
      "display:grid;grid-template-columns:fit-content(180px) 1fr;gap:24px;" +
      "width:900px;max-width:100%;";
    const p = document.createElement("p");
    p.textContent =
      "Handling dynamic hotspots is one of the core experiences in a parametric model. " +
      "The values remain editable in the viewport while their printed dimensions stay stable. " +
      "That distinction becomes especially important when model space and paper space meet.";
    const rail = document.createElement("aside");
    host.replaceChildren(p, rail);

    const widths = () => ({
      host: host.getBoundingClientRect().width,
      paragraph: p.getBoundingClientRect().width,
      document: document.documentElement.scrollWidth,
    });
    const before = widths();
    const controller = window.__justif.justify(p, {
      protrusion: false,
      expansion: false,
      tracking: false,
    });
    await controller.ready;
    const after = widths();
    return {
      before,
      after,
      enhanced: p.hasAttribute("data-justif"),
      segments: p.querySelectorAll(".justif-seg").length,
    };
  });

  expect(r.enhanced).toBe(true);
  expect(r.segments).toBeGreaterThan(1);
  expect(r.before.paragraph).toBeCloseTo(180, 1);
  expect(r.after.paragraph).toBeCloseTo(r.before.paragraph, 1);
  expect(r.after.host).toBeCloseTo(r.before.host, 1);
  expect(r.after.document).toBe(r.before.document);
});

test("nowrap lines do not widen a block nested inside a grid item", async ({
  page,
  browserName,
}) => {
  // The shape of the reported case: the paragraphs are ordinary blocks several
  // levels inside the element that is the grid item, so nothing writable on a
  // paragraph reaches that item's automatic minimum. Their min-content
  // contribution travels up to it instead, and because each justified
  // paragraph widens the track the next one is measured against, the overflow
  // ratchets — every paragraph comes out wider than the one before.
  test.skip(browserName !== "webkit", "only WebKit lets the contribution escape");
  await openFixture(page);
  const r = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    document.body.replaceChildren(host);
    document.body.style.margin = "0";
    // The grid's own padding makes its content box narrower than the item's
    // max-width, and that gap is the room the automatic minimum expands into.
    // Without it the item is already at its ceiling and nothing can grow.
    host.style.cssText = "display:grid;width:390px;box-sizing:border-box;padding:0 22.5px";
    const main = document.createElement("main");
    main.style.cssText = "max-width:390px";
    const article = document.createElement("article");
    const paragraphs = Array.from({ length: 6 }, (_, index) => {
      const p = document.createElement("p");
      p.style.margin = "0 0 1em";
      p.textContent =
        `Paragraph ${index} handles dynamic hotspots, one of the core experiences in a ` +
        "parametric model. The values remain editable in the viewport while their printed " +
        "dimensions stay stable, which matters when model space and paper space meet.";
      return p;
    });
    article.append(...paragraphs);
    main.append(article);
    host.replaceChildren(main);

    const before = {
      document: document.documentElement.scrollWidth,
      paragraph: +paragraphs[0]!.getBoundingClientRect().width.toFixed(1),
    };
    const controller = window.__justif.justify(paragraphs, {
      protrusion: false,
      expansion: false,
      tracking: false,
    });
    await controller.ready;
    return {
      before,
      after: {
        document: document.documentElement.scrollWidth,
        paragraph: +paragraphs[0]!.getBoundingClientRect().width.toFixed(1),
      },
      widths: paragraphs.map((p) => +p.getBoundingClientRect().width.toFixed(1)),
      enhanced: paragraphs.filter((p) => p.hasAttribute("data-justif")).length,
      segments: document.querySelectorAll(".justif-seg").length,
    };
  });

  // Justified, and at the measure the page gave them — not a native fallback,
  // which would also produce no overflow while losing the feature entirely.
  expect(r.enhanced).toBe(6);
  expect(r.segments).toBeGreaterThan(6);
  expect(r.after.document).toBe(r.before.document);
  expect(r.after.paragraph).toBeCloseTo(r.before.paragraph, 1);
  // No ratchet: every paragraph ends on the same measure as the first.
  for (const width of r.widths) expect(width).toBeCloseTo(r.widths[0]!, 1);
});

test("stable enhancement does not touch the paragraph's minimum size", async ({ page }) => {
  await openFixture(page);
  const r = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    host.replaceChildren();
    const p = document.createElement("p");
    p.style.width = "340px";
    p.textContent =
      "No intrinsic-size guard is needed when generated lines leave this deliberately fixed " +
      "paragraph at exactly the measure it had while its native content was being scanned.";
    host.append(p);
    const controller = window.__justif.justify(p, {
      protrusion: false,
      expansion: false,
      tracking: false,
    });
    await controller.ready;
    return {
      enhanced: p.hasAttribute("data-justif"),
      inlineMinWidth: p.style.minWidth,
      minWidth: getComputedStyle(p).minWidth,
    };
  });

  expect(r.enhanced).toBe(true);
  expect(r.inlineMinWidth).toBe("");
  // Outside a flex or grid item there is no automatic minimum to drop, and the
  // browsers report that by resolving `auto` to 0px.
  expect(r.minWidth).toBe("0px");
});

test("rescan picks up an author minimum-size change", async ({ page }) => {
  await openFixture(page);
  const r = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    host.replaceChildren();
    const style = document.createElement("style");
    style.textContent = ".author-minimum{min-width:500px}";
    document.head.append(style);
    const p = document.createElement("p");
    p.style.width = "340px";
    p.textContent =
      "A deliberate rescan must adopt a minimum size added by the author after this paragraph " +
      "was enhanced, on the very property the intrinsic-size guard writes.";
    host.append(p);
    const controller = window.__justif.justify(p, {
      protrusion: false,
      expansion: false,
      tracking: false,
    });
    await controller.ready;
    p.classList.add("author-minimum");
    const changed = controller.rescan([p]);
    await controller.ready;
    return {
      changed: changed.includes(p),
      minWidth: getComputedStyle(p).minWidth,
      width: p.getBoundingClientRect().width,
      enhanced: p.hasAttribute("data-justif"),
    };
  });

  expect(r.changed).toBe(true);
  expect(r.minWidth).toBe("500px");
  expect(r.width).toBeCloseTo(500, 1);
  expect(r.enhanced).toBe(true);
});

test("an author's own minimum size is never replaced by the guard", async ({ page }) => {
  await openFixture(page);
  const r = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    host.replaceChildren();
    // The author has set this paragraph's floor themselves, so the enhancement
    // is not what raised it and the guard has nothing to take away. Justif must
    // break at the measure that minimum produces rather than overrule it.
    const style = document.createElement("style");
    style.textContent =
      "@layer components{#author-minimum{width:340px;min-width:520px}}" +
      "#author-minimum[data-justif]:not([style*='min-width']){width:620px}";
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "author-minimum";
    p.textContent =
      "An author supplied minimum size must retain precedence while this sufficiently long " +
      "paragraph is enhanced into several deliberately selected and measured lines of prose.";
    host.append(p);

    const controller = window.__justif.justify(p, {
      protrusion: false,
      expansion: false,
      tracking: false,
    });
    await controller.ready;
    const rendered = {
      enhanced: p.hasAttribute("data-justif"),
      minWidth: getComputedStyle(p).minWidth,
      inlineMinWidth: p.style.minWidth,
      width: p.getBoundingClientRect().width,
    };
    controller.destroy();
    return {
      rendered,
      restoredMinWidth: getComputedStyle(p).minWidth,
      restoredStyle: p.getAttribute("style"),
    };
  });

  expect(r.rendered.enhanced).toBe(true);
  expect(r.rendered.minWidth).toBe("520px");
  expect(r.rendered.inlineMinWidth).toBe("");
  expect(r.rendered.width).toBeCloseTo(620, 1);
  expect(r.restoredMinWidth).toBe("520px");
  expect(r.restoredStyle).toBeNull();
});

test("re-breaks when an author-important minimum blocks the guard", async ({
  page,
  browserName,
}) => {
  // The real blowout, not a stand-in: only WebKit lets the generated lines'
  // min-content contribution out into the track, so only WebKit can exercise a
  // guard that is written, outranked, and then taken back off again.
  test.skip(browserName !== "webkit", "only WebKit reproduces the blowout");
  await openFixture(page);
  const r = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    document.body.replaceChildren(host);
    document.body.style.margin = "0";
    host.style.cssText =
      "display:grid;grid-template-columns:fit-content(180px) 1fr;gap:24px;width:900px";
    // `!important` outranks the guard's own declaration, so the automatic
    // minimum cannot be dropped. Justif takes its useless declaration back off
    // and breaks at the measure it is actually given, rather than going native.
    const style = document.createElement("style");
    style.textContent = "#important-minimum{min-width:auto!important}";
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "important-minimum";
    p.textContent =
      "Handling dynamic hotspots is one of the core experiences in a parametric model. " +
      "The values remain editable in the viewport while their printed dimensions stay stable. " +
      "That distinction becomes especially important when model space and paper space meet.";
    host.replaceChildren(p, document.createElement("aside"));
    const reasons: string[] = [];

    const before = p.getBoundingClientRect().width;
    const controller = window.__justif.justify(p, {
      protrusion: false,
      expansion: false,
      tracking: false,
      onSkip(_paragraph: HTMLElement, why: string) {
        reasons.push(why);
      },
    });
    await controller.ready;
    return {
      before,
      width: p.getBoundingClientRect().width,
      enhanced: p.hasAttribute("data-justif"),
      managed: controller.managed.includes(p),
      inlineMinWidth: p.style.minWidth,
      segments: p.querySelectorAll(".justif-seg").length,
      reasons,
    };
  });

  expect(r.before).toBeCloseTo(180, 1);
  expect(r.enhanced).toBe(true);
  expect(r.managed).toBe(true);
  expect(r.segments).toBeGreaterThan(1);
  // The floor stays, so the track stays open — but the useless declaration is
  // gone and the lines are broken to the measure the paragraph really has.
  expect(r.inlineMinWidth).toBe("");
  expect(r.width).toBeGreaterThan(180);
  expect(r.reasons).toEqual([]);
});

test("isolates a correction measurement failure to its paragraph", async ({ page }) => {
  await openFixture(page);
  const r = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    host.replaceChildren();
    const bad = document.createElement("p");
    bad.id = "bad-correction";
    bad.style.width = "340px";
    bad.textContent =
      "A hostile geometry method should disable only this paragraph while every sibling in the " +
      "same correction batch finishes its own enhancement normally.";
    const good = document.createElement("p");
    good.id = "good-correction";
    good.style.width = "340px";
    good.textContent =
      "Independent measurement keeps this paragraph justified even when another paragraph throws " +
      "during the shared geometry pass.";
    host.append(bad, good);
    const original = Element.prototype.getClientRects;
    Element.prototype.getClientRects = function () {
      if (this === bad && bad.hasAttribute("data-justif")) {
        throw new Error("synthetic rect failure");
      }
      return original.call(this);
    };
    const reasons = new Map<string, string>();
    try {
      const controller = window.__justif.justify([bad, good], {
        protrusion: false,
        expansion: false,
        tracking: false,
        onSkip(paragraph: HTMLElement, why: string) {
          reasons.set(paragraph.id, why);
        },
      });
      await controller.ready;
      return {
        badEnhanced: bad.hasAttribute("data-justif"),
        badManaged: controller.managed.includes(bad),
        badReason: reasons.get(bad.id),
        goodEnhanced: good.hasAttribute("data-justif"),
        goodManaged: controller.managed.includes(good),
      };
    } finally {
      Element.prototype.getClientRects = original;
    }
  });

  expect(r.badEnhanced).toBe(false);
  expect(r.badManaged).toBe(false);
  expect(r.badReason).toBe("threw while measuring: synthetic rect failure");
  expect(r.goodEnhanced).toBe(true);
  expect(r.goodManaged).toBe(true);
});

test("repatches a sibling resized by an intrinsic-size guard", async ({ page }) => {
  await openFixture(page);
  const r = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    host.replaceChildren();
    const style = document.createElement("style");
    style.textContent =
      "#host{display:grid}#guard-source,#guard-sibling{width:340px}" +
      "#guard-source[data-justif]:not([style*='min-width']){width:620px}" +
      "#host:has(#guard-source[style*='min-width']) #guard-sibling{width:420px}";
    document.head.append(style);

    const source = document.createElement("p");
    source.id = "guard-source";
    source.textContent =
      "The first paragraph changes measure when enhanced, requiring the intrinsic-size guard " +
      "before its selected line breaks can safely remain in the document.";
    const sibling = document.createElement("p");
    sibling.id = "guard-sibling";
    sibling.textContent =
      "The sibling begins with a stable measure, but the first paragraph's guard changes that " +
      "measure and therefore requires the entire batch to be checked again.";
    host.append(source, sibling);
    const siblingMarkup = sibling.innerHTML;

    const controller = window.__justif.justify([source, sibling], {
      protrusion: false,
      expansion: false,
      tracking: false,
    });
    await controller.ready;
    return {
      source: {
        enhanced: source.hasAttribute("data-justif"),
        minWidth: source.style.minWidth,
        width: source.getBoundingClientRect().width,
      },
      sibling: {
        enhanced: sibling.hasAttribute("data-justif"),
        managed: controller.managed.includes(sibling),
        minWidth: sibling.style.minWidth,
        markup: sibling.innerHTML,
        width: sibling.getBoundingClientRect().width,
      },
    };
  });

  expect(r.source.enhanced).toBe(true);
  expect(r.source.minWidth).toBe("0px");
  expect(r.source.width).toBeCloseTo(340, 1);
  expect(r.sibling.enhanced).toBe(true);
  expect(r.sibling.managed).toBe(true);
  expect(r.sibling.minWidth).toBe("");
  expect(r.sibling.markup).toContain("justif-seg");
  expect(r.sibling.width).toBeCloseTo(420, 1);
});

test("a cascade past the settling budget keeps every paragraph justified", async ({
  page,
}) => {
  await openFixture(page);
  const r = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    host.replaceChildren();
    const chain = 8;
    // Each paragraph goes unstable only once its predecessor's guard has been
    // written, so the batch needs one settling pass per link.
    const rules = [
      "#host{display:grid}",
      `${Array.from({ length: chain }, (_, i) => `#chain-${i}`).join(",")}{width:340px}`,
      "#chain-0[data-justif]:not([style*='min-width']){width:620px}",
      ...Array.from(
        { length: chain - 1 },
        (_, i) =>
          `#host:has(#chain-${i}[style*='min-width']) ` +
          `#chain-${i + 1}[data-justif]:not([style*='min-width']){width:620px}`,
      ),
    ];
    const style = document.createElement("style");
    style.textContent = rules.join("");
    document.head.append(style);
    const paragraphs = Array.from({ length: chain }, (_, index) => {
      const p = document.createElement("p");
      p.id = `chain-${index}`;
      p.textContent =
        `Paragraph ${index} becomes unstable only after the preceding intrinsic-size guard is ` +
        "written, exercising the hard ceiling on synchronous stabilization passes.";
      return p;
    });
    host.append(...paragraphs);
    const reasons = new Map<string, string>();
    const controller = window.__justif.justify(paragraphs, {
      protrusion: false,
      expansion: false,
      tracking: false,
      onSkip(paragraph: HTMLElement, why: string) {
        reasons.set(paragraph.id, why);
      },
    });
    await controller.ready;
    return {
      enhanced: paragraphs.map((p) => p.hasAttribute("data-justif")),
      managed: paragraphs.map((p) => controller.managed.includes(p)),
      widths: paragraphs.map((p) => p.getBoundingClientRect().width),
      reasons: [...reasons],
    };
  });

  // The budget covers the first five links, which are guarded and return to
  // their own measure. The sixth overruns it and keeps the enhancement it has
  // at the measure it has — running out of passes must not cost a page of
  // prose its justification, so nothing here is handed back to the engine.
  expect(r.enhanced).toEqual([true, true, true, true, true, true, true, true]);
  expect(r.managed).toEqual([true, true, true, true, true, true, true, true]);
  expect(r.reasons).toEqual([]);
  for (const width of [...r.widths.slice(0, 5), ...r.widths.slice(6)]) {
    expect(width).toBeCloseTo(340, 1);
  }
  expect(r.widths[5]).toBeCloseTo(620, 1);
});

test("a paragraph narrowed by enhancement is re-broken without a guard probe", async ({
  page,
}) => {
  await openFixture(page);
  const r = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    host.replaceChildren();
    // Stands in for the real narrowing causes — a classic scrollbar appearing
    // once the re-break changes the document height, a late image, a font swap.
    const style = document.createElement("style");
    style.textContent = "#narrowed{width:420px}#narrowed[data-justif]{width:260px}";
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "narrowed";
    p.textContent =
      "Generated lines can only ever raise a paragraph's intrinsic contribution, so a measure " +
      "that gets narrower came from outside and dropping its minimum could not repair it.";
    host.append(p);
    const styleHistory: Array<string | null> = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) styleHistory.push(record.oldValue);
    });
    observer.observe(p, { attributes: true, attributeFilter: ["style"], attributeOldValue: true });

    const controller = window.__justif.justify(p, {
      protrusion: false,
      expansion: false,
      tracking: false,
    });
    await controller.ready;
    observer.disconnect();
    return {
      enhanced: p.hasAttribute("data-justif"),
      managed: controller.managed.includes(p),
      width: p.getBoundingClientRect().width,
      minWidth: p.style.minWidth,
      probed:
        styleHistory.some((entry) => entry?.includes("min-width") === true) ||
        p.style.minWidth !== "",
    };
  });

  expect(r.enhanced).toBe(true);
  expect(r.managed).toBe(true);
  expect(r.width).toBeCloseTo(260, 1);
  expect(r.minWidth).toBe("");
  expect(r.probed).toBe(false);
});

test("repatches far-offscreen output when author CSS changes its width", async ({
  page,
}) => {
  await openFixture(page);
  const r = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    host.replaceChildren();
    const spacer = document.createElement("div");
    spacer.style.height = "300vh";
    const style = document.createElement("style");
    style.textContent = "#unstable:has(.justif-seg){width:620px!important}";
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "unstable";
    p.style.width = "340px";
    p.innerHTML =
      "A renderer must never alter its own containing measure and leave the page in that " +
      "self-induced state, however valid the generated line breaks might otherwise be.";
    host.append(spacer, p);
    const controller = window.__justif.justify(p, {
      protrusion: false,
      expansion: false,
      tracking: false,
    });
    await controller.ready;
    return {
      enhanced: p.hasAttribute("data-justif"),
      managed: controller.managed.includes(p),
      width: p.getBoundingClientRect().width,
      minWidth: p.style.minWidth,
    };
  });

  expect(r.enhanced).toBe(true);
  expect(r.managed).toBe(true);
  expect(r.width).toBeCloseTo(620, 1);
  expect(r.minWidth).toBe("");
});

test("enhances under a strict Content-Security-Policy (no inline styles)", async ({ page }) => {
  // fixture-csp.html serves style-src 'self': an injected <style> element
  // is blocked, so the segment rules must arrive via adoptedStyleSheets.
  const cspViolations: string[] = [];
  page.on("console", (m) => {
    if (m.text().includes("Content-Security-Policy") || m.text().includes("Refused to apply")) {
      cspViolations.push(m.text());
    }
  });
  await page.goto("/test-e2e/fixture-csp.html");
  await page.waitForFunction(() => window.__ready === true);
  const r = await page.evaluate(async () => {
    const c = window.__justif.justify(document.querySelectorAll("#host p"));
    await c.ready;
    const seg = document.querySelector<HTMLElement>("#host .justif-seg");
    const paragraph = document.querySelector<HTMLElement>("#host [data-justif]");
    const paragraphStyle = paragraph === null ? null : getComputedStyle(paragraph);
    return {
      segs: document.querySelectorAll("#host .justif-seg").length,
      // The load-bearing assertion: the nowrap rule genuinely applies —
      // without it the line model silently collapses.
      whiteSpace: seg === null ? null : getComputedStyle(seg).whiteSpace,
      // Mobile Safari's text autosizing runs after justif has measured and
      // can independently boost the nowrap fragments. Active output opts
      // out without changing the host page's text-sizing policy.
      supportsTextSizeAdjust:
        CSS.supports("text-size-adjust", "100%") ||
        CSS.supports("-webkit-text-size-adjust", "100%"),
      textSizeAdjust: paragraphStyle === null
        ? []
        : [
            paragraphStyle.getPropertyValue("text-size-adjust"),
            paragraphStyle.getPropertyValue("-webkit-text-size-adjust"),
          ],
      adopted: document.adoptedStyleSheets.length,
    };
  });
  expect(r.segs).toBeGreaterThan(0);
  expect(r.whiteSpace).toBe("nowrap");
  if (r.supportsTextSizeAdjust) expect(r.textSizeAdjust).toContain("100%");
  expect(r.adopted).toBeGreaterThan(0);
  expect(cspViolations).toEqual([]);
});

test("enhances paragraphs inside shadow DOM (rules reach the shadow root)", async ({ page }) => {
  const r = await page.evaluate(async () => {
    const host = document.createElement("div");
    host.style.width = "440px";
    document.body.append(host);
    const root = host.attachShadow({ mode: "open" });
    const p = document.createElement("p");
    p.style.cssText =
      "font-family: Georgia, serif; font-size: 17px; line-height: 1.45; text-align: justify; margin: 0;";
    p.textContent =
      "In olden times when wishing still helped one, there lived a king " +
      "whose daughters were all beautiful; and the youngest was so beautiful " +
      "that the sun itself, which has seen so much, was astonished whenever " +
      "it shone in her face.";
    root.append(p);
    // Flush is asserted, so no protrusion/expansion (hangs are legitimate
    // deviations), and the deferred wrap-guarantee corrections must settle:
    // poll until the paragraph's DOM is stable across two 120ms samples.
    const c = window.__justif.justify(p, { protrusion: false, hangingPunctuation: "none", expansion: false });
    await c.ready;
    let last = p.innerHTML;
    for (let i = 0; i < 16; i++) {
      await new Promise((r) => setTimeout(r, 120));
      const now = p.innerHTML;
      if (now === last) break;
      last = now;
    }
    const seg = p.querySelector(".justif-seg");
    const g = window.__justifLines(p);
    const out = {
      enhanced: p.hasAttribute("data-justif"),
      whiteSpace: seg === null ? null : getComputedStyle(seg).whiteSpace,
      adoptedOnRoot: root.adoptedStyleSheets.length,
      lines: g.lines.length,
      maxDev: Math.max(
        ...g.lines.slice(0, -1).map((l) => Math.abs(l.right - g.contentRight)),
      ),
    };
    c.destroy();
    host.remove();
    return out;
  });
  expect(r.enhanced).toBe(true);
  expect(r.whiteSpace).toBe("nowrap");
  expect(r.adoptedOnRoot).toBeGreaterThan(0);
  expect(r.lines).toBeGreaterThan(2);
  expect(r.maxDev).toBeLessThan(1);
});

test("auto drop-in: enhances justified text only, language-gated hyphenation", async ({ page }) => {
  const leftBefore = "This paragraph is left aligned";
  await page.goto("/test-e2e/fixture-auto.html");
  // Await `booted`: it settles only after every language group — including
  // controllers pushed later by dynamic pattern-module imports — has
  // committed and converged. A snapshot of `controllers` taken when
  // window.justif appears would miss the dynamic groups.
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });
  // Both computed-justify paragraphs enhanced; the left-aligned one untouched.
  expect(await page.locator("#en-just .justif-seg").count()).toBeGreaterThan(0);
  expect(await page.locator("#de-just .justif-seg").count()).toBeGreaterThan(0);
  expect(await page.locator("#en-left .justif-seg").count()).toBe(0);
  expect(await page.evaluate(() => document.getElementById("en-left")!.hasAttribute("data-justif"))).toBe(false);
  expect(await page.evaluate(() => document.getElementById("en-left")!.textContent)).toContain(leftBefore);
  // Language detection: en-US patterns hyphenate the English paragraph;
  // the lang="de" paragraph hyphenates too — via the German pattern module
  // loaded on demand from a sibling file, never via English patterns
  // (verified below with a German-only break). The lang="cs" paragraph
  // (no bundled patterns) enhances with spacing only: wrong-language
  // hyphenation is worse than none.
  expect(await page.locator("#en-just .justif-hyphen").count()).toBeGreaterThan(0);
  expect(await page.locator("#de-just .justif-hyphen").count()).toBeGreaterThan(0);
  expect(await page.locator("#cs-just .justif-seg").count()).toBeGreaterThan(0);
  expect(await page.locator("#cs-just .justif-hyphen").count()).toBe(0);
  // The de hyphenator really is German: its module hyphenates a word the
  // en-US patterns leave whole.
  const isGerman = await page.evaluate(async () => {
    const url = "/dist/hyphenate/de.js";
    const m = (await import(url)) as { hyphenateDe(w: string): string[] };
    return m.hyphenateDe("silbentrennung").join("-");
  });
  expect(isGerman).toBe("sil-ben-tren-nung");
});

test("auto drop-in: booted awaits delayed pattern modules", async ({ page }) => {
  // The German patterns arrive by dynamic import; delay them well past the
  // initial commit. `booted` must not settle before that group's final
  // controller exists and has hyphenated its paragraph.
  await page.route("**/dist/hyphenate/de.js", async (route) => {
    await new Promise((r) => setTimeout(r, 500));
    await route.continue();
  });
  await page.goto("/test-e2e/fixture-auto.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  const controllers = await page.evaluate(async () => {
    const g = window as Window & { justif?: { booted: Promise<void>; controllers: unknown[] } };
    await g.justif!.booted;
    return g.justif!.controllers.length;
  });
  expect(controllers).toBe(3); // en-US, de, and the unbundled-language group
  expect(await page.locator("#de-just .justif-hyphen").count()).toBeGreaterThan(0);
});

test("auto drop-in: data-justif-defer waits for the page's own transform", async ({
  page,
}) => {
  // A page whose script rewrites the text — a math renderer, a highlighter —
  // has to finish before justif reads a paragraph, and this fixture registers
  // that work in a DOMContentLoaded listener AFTER the drop-in's own tag: the
  // arrangement that the default boot, and a listener of justif's own, would
  // both beat. With the attribute the read happens one task after the whole
  // DOMContentLoaded dispatch, so the page's order is the one that holds.
  await page.goto("/test-e2e/fixture-auto-late.html");
  const result = await page.evaluate(async () => {
    const g = window as Window & {
      justif?: { booted: Promise<void>; controllers: unknown[] };
      __page?: { segsBeforeTransform: number | null; transformed: number };
    };
    await g.justif!.booted;
    const p = document.getElementById("manual-math")!;
    const contentRight = p.getBoundingClientRect().right;
    const lines: Array<{ top: number; right: number }> = [];
    for (const seg of p.querySelectorAll<HTMLElement>(".justif-seg")) {
      const rect = seg.getBoundingClientRect();
      const line = lines.find((l) => Math.abs(l.top - rect.top) < 4);
      if (line === undefined) lines.push({ top: rect.top, right: rect.right });
      else line.right = Math.max(line.right, rect.right);
    }
    lines.sort((a, b) => a.top - b.top);
    return {
      segsBeforeTransform: g.__page!.segsBeforeTransform,
      transformed: g.__page!.transformed,
      controllers: g.justif!.controllers.length,
      objectsInSegments: p.querySelectorAll(".justif-seg > .formula").length,
      rawSourceLeft: /\$/.test(p.textContent ?? ""),
      lines: lines.length,
      maxDeviation: Math.max(
        ...lines.slice(0, -1).map((l) => Math.abs(l.right - contentRight)),
      ),
    };
  });

  // Nothing had been read when the page's own listener ran.
  expect(result.segsBeforeTransform).toBe(0);
  expect(result.transformed).toBe(1);
  expect(result.controllers).toBe(1);
  // The object the transform inserted is modeled, not stranded in prose.
  expect(result.objectsInSegments).toBe(1);
  expect(result.rawSourceLeft).toBe(false);
  expect(result.lines).toBeGreaterThan(2);
  expect(result.maxDeviation).toBeLessThan(1);
});

test("auto drop-in: configures typography from CSS custom properties", async ({ page }) => {
  const messages: Array<{ type: string; text: string }> = [];
  page.on("console", (m) => messages.push({ type: m.type(), text: m.text() }));
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });

  const state = await page.evaluate(() => {
    const g = window as Window & {
      justif?: { controllers: Array<{ paragraphs: readonly HTMLElement[] }> };
    };
    // Which paragraphs ended up sharing a controller IS the resolved
    // configuration: the loader groups by (language, effective config).
    const groups = g
      .justif!.controllers.map((c) => c.paragraphs.map((p) => p.id).sort())
      .sort((a, b) => (a[0] ?? "").localeCompare(b[0] ?? ""));
    /** How far the furthest line's ink reaches past the content edge. */
    const overhang = (id: string) => {
      const p = document.getElementById(id)!;
      const cs = getComputedStyle(p);
      const contentRight =
        p.getBoundingClientRect().right -
        parseFloat(cs.paddingRight) -
        parseFloat(cs.borderRightWidth);
      let most = -Infinity;
      for (const seg of p.querySelectorAll<HTMLElement>(".justif-seg")) {
        most = Math.max(most, seg.getBoundingClientRect().right - contentRight);
      }
      return { most: +most.toFixed(2), enhanced: p.hasAttribute("data-justif") };
    };
    return { groups, plain: overhang("plain"), flush: overhang("flush") };
  });

  // Four distinct configurations, and membership shows how each was resolved:
  // inheritance carries the section rule to #inherited; inline style and a
  // higher-specificity class rule both reach all-line-edges; and #as-default
  // (explicitly the library default), #bogus (unparseable), #typo (misspelled
  // property) and #run-scoped (configured on an inline run, which is not a
  // paragraph) all resolve to the default and share ONE controller with #plain.
  expect(state.groups).toEqual([
    ["as-default", "bogus", "plain", "run-scoped", "type-invalid", "typo"],
    ["class-override", "inline-override"],
    ["flush"],
    ["inherited"],
  ]);

  // The options really reach the layout, not just the grouping: #plain and
  // #flush hold identical comma-dense text at the same measure, so the only
  // thing that can differ is the configuration. Compared against each other
  // rather than against an absolute edge, because the wrap guarantee gives every
  // line a sub-pixel pad of its own.
  expect(state.plain.enhanced).toBe(true);
  expect(state.flush.enhanced).toBe(true);
  expect(state.flush.most).toBeLessThan(1);
  expect(state.plain.most).toBeGreaterThan(state.flush.most + 2);

  // An out-of-range value warns once and falls back, rather than failing to
  // enhance; a misspelled property name is reported on the debug channel.
  const warnings = messages.filter((m) => m.type === "warning");
  expect(warnings).toHaveLength(1);
  expect(warnings[0]!.text).toContain("--justif-tracking");
  expect(warnings[0]!.text).toContain("-3%");
  expect(messages.some((m) => m.text.includes("--justif-trakcing"))).toBe(true);

  // Where the properties are registered, a value of the wrong TYPE never reaches
  // the parser: the engine substitutes the initial value first, so there is
  // nothing for us to report — and #type-invalid still lands in the default
  // group above either way.
  const live = await page.evaluate(
    () =>
      typeof CSS.registerProperty === "function" &&
      CSS.supports("transition-behavior", "allow-discrete"),
  );
  if (live) {
    expect(warnings.some((m) => m.text.includes("3px"))).toBe(false);
    // Preflight ran and found nothing to displace, so the watcher is armed.
    expect(
      await page.evaluate(() =>
        document.getElementById("plain")!.hasAttribute("data-justif-watch"),
      ),
    ).toBe(true);
  }
});

/**
 * These two properties are registered `*`, the only syntax admitting the quoted
 * string their value is. Three things here only a browser can check: that such a
 * registration is accepted at all, that the value survives the engine's own
 * serialization on the way back to us, and that a non-interpolable property
 * still carries the live-update signal under `allow-discrete`.
 */
test("auto drop-in: --justif-hanging-characters-* selects which marks hang", async ({
  page,
}) => {
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });

  const overhang = () =>
    page.evaluate(async () => {
      const g = window as Window & { justif?: { reconfigure: () => Promise<void> } };
      await g.justif!.reconfigure();
      const p = document.getElementById("plain")!;
      const cs = getComputedStyle(p);
      const contentRight =
        p.getBoundingClientRect().right -
        parseFloat(cs.paddingRight) -
        parseFloat(cs.borderRightWidth);
      let most = -Infinity;
      for (const seg of p.querySelectorAll<HTMLElement>(".justif-seg")) {
        most = Math.max(most, seg.getBoundingClientRect().right - contentRight);
      }
      return +most.toFixed(2);
    });

  const before = await overhang();
  expect(before).toBeGreaterThan(2);

  // Empty the line-end set: the marks stop being marginal, so they keep only
  // the optical protrusion the model gives them.
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--justif-hanging-characters-end", "none");
  });
  await expect.poll(overhang, { timeout: 4000 }).toBeLessThan(before - 1);

  // An arbitrary set as a quoted string: the escape hatch for anything the
  // groups do not spell. Registered `*`, so this is the one value shape whose
  // round trip through the engine's own serialization only a browser can check.
  await page.evaluate(() => {
    document.documentElement.style.setProperty(
      "--justif-hanging-characters-end",
      '".,\u201D\u2019"',
    );
  });
  await expect.poll(overhang, { timeout: 4000 }).toBeGreaterThan(before - 0.5);

  // The same set written with CSS escapes is the same configuration.
  await page.evaluate(() => {
    document.documentElement.style.setProperty(
      "--justif-hanging-characters-end",
      '"\\2E\\2C\u201D\u2019"',
    );
  });
  await expect.poll(overhang, { timeout: 4000 }).toBeGreaterThan(before - 0.5);

  // And back: the change is not one-way, and reverting rejoins the original
  // configuration rather than accumulating controllers.
  await page.evaluate(() => {
    document.documentElement.style.removeProperty("--justif-hanging-characters-end");
  });
  await expect.poll(overhang, { timeout: 4000 }).toBeGreaterThan(before - 0.5);
});

test("auto drop-in: a CSS configuration change applies by itself", async ({ page }) => {
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });
  const live = await page.evaluate(
    () =>
      typeof CSS.registerProperty === "function" &&
      CSS.supports("transition-behavior", "allow-discrete"),
  );
  test.skip(!live, "engine lacks @property or allow-discrete: liveness is opt-out here");

  const read = () =>
    page.evaluate(() => {
      const p = document.getElementById("plain")!;
      const cs = getComputedStyle(p);
      const contentRight =
        p.getBoundingClientRect().right -
        parseFloat(cs.paddingRight) -
        parseFloat(cs.borderRightWidth);
      const segments = [...p.querySelectorAll<HTMLElement>(".justif-seg")];
      let most = -Infinity;
      for (const seg of segments) {
        most = Math.max(most, seg.getBoundingClientRect().right - contentRight);
      }
      return { most: +most.toFixed(2), segments: segments.length };
    });
  const overhang = async () => (await read()).most;

  const before = await read();
  expect(before.segments).toBeGreaterThan(0);
  expect(before.most).toBeGreaterThan(2);

  // Switch hanging off through the cascade, with no library call of any kind.
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--justif-hanging-punctuation", "none");
  });
  // Measured against the previous value, not against the content edge: with
  // hanging off, optical protrusion still moves the edge, just far less.
  await expect.poll(overhang, { timeout: 4000 }).toBeLessThan(before.most - 1);
  const off = await read();
  // Still enhanced. Without this, a teardown would satisfy the poll above by
  // leaving nothing to measure.
  expect(off.segments).toBe(before.segments);

  // And back: the change is not one-way, and reverting rejoins the original
  // configuration rather than accumulating controllers.
  await page.evaluate(() => {
    document.documentElement.style.removeProperty("--justif-hanging-punctuation");
  });
  await expect.poll(overhang, { timeout: 4000 }).toBeGreaterThan(before.most - 0.5);
  expect((await read()).segments).toBe(before.segments);
  expect(
    await page.evaluate(
      () => (window as Window & { justif?: { controllers: unknown[] } }).justif!.controllers.length,
    ),
  ).toBe(4);
});

/**
 * `true`/`false` alias `auto`/`none` on the CSS surface, for authors arriving from
 * the JavaScript API where these switches are booleans. Registration is the half
 * only a browser can check: a keyword missing from the `@property` syntax is
 * substituted away before the parser sees it.
 *
 * Line STARTS are the probe. The default hanging policy touches line ends only,
 * so with protrusion on, starts sit a fraction of a pixel outside the content
 * edge, and with it off they must be exactly flush — a difference no overhang
 * measurement at the right edge can see, because the fully hanging stops there
 * dominate it whatever protrusion does.
 */
test("auto drop-in: --justif-protrusion accepts false for none", async ({ page }) => {
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });

  const lineStarts = () =>
    page.evaluate(async () => {
      const g = window as Window & { justif?: { reconfigure: () => Promise<void> } };
      await g.justif!.reconfigure();
      const p = document.getElementById("plain")!;
      const style = getComputedStyle(p);
      const contentLeft =
        p.getBoundingClientRect().left +
        parseFloat(style.paddingLeft) +
        parseFloat(style.borderLeftWidth);
      // One entry per rendered line: its leftmost segment's offset from the
      // content edge. Rows are keyed on a coarse top so sub-pixel noise within a
      // line cannot split it in two.
      const rows = new Map<number, number>();
      for (const seg of p.querySelectorAll<HTMLElement>(".justif-seg")) {
        const rect = seg.getBoundingClientRect();
        const row = Math.round(rect.top / 4);
        rows.set(row, Math.min(rows.get(row) ?? Infinity, +(rect.left - contentLeft).toFixed(2)));
      }
      return { starts: [...rows.values()], segments: p.querySelectorAll(".justif-seg").length };
    });

  const before = await lineStarts();
  expect(before.starts.length).toBeGreaterThan(2);
  // Something must protrude, or the assertion below proves nothing.
  expect(Math.min(...before.starts)).toBeLessThan(-0.05);

  await page.evaluate(() => {
    document.documentElement.style.setProperty("--justif-protrusion", "false");
  });
  // Polled: the watcher's own transition lands the new computed value a frame
  // later, so the first read can still see the old one.
  await expect
    .poll(async () => Math.min(...(await lineStarts()).starts), { timeout: 4000 })
    .toBeGreaterThan(-0.05);
  const off = await lineStarts();
  // Every line, not just the minimum — and still enhanced, so the poll cannot
  // have been satisfied by a teardown leaving nothing to measure.
  for (const start of off.starts) expect(Math.abs(start)).toBeLessThan(0.05);
  expect(off.segments).toBe(before.segments);

  // `false` and `none` are one configuration, so switching between them must not
  // re-lay anything out or split the group.
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--justif-protrusion", "none");
  });
  const asNone = await lineStarts();
  expect(asNone.starts).toEqual(off.starts);
});

test('auto drop-in: "first-line-and-line-ends" is part of the CSS surface', async ({
  page,
}) => {
  // Registration is the thing only a browser can check: a keyword missing from
  // the `@property` syntax is substituted away before our parser ever sees it,
  // so the declaration would silently do nothing.
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });

  // Set at the root, like the liveness test: the paragraph's own style attribute
  // is the layout's working surface, so a declaration parked there does not
  // survive the next patch.
  await page.evaluate(() => {
    document.documentElement.style.setProperty(
      "--justif-hanging-punctuation",
      "first-line-and-line-ends",
    );
  });
  // #plain now resolves to the new policy while #as-default keeps the library
  // default explicitly, so the group they shared must split. A keyword the
  // `@property` syntax rejected would compute as `auto` and leave them together.
  // Polled: the watcher's own transition lands the new computed value a frame
  // later, so a single synchronous read still sees the old one.
  const split = () =>
    page.evaluate(async () => {
      const g = window as Window & {
        justif?: {
          reconfigure: () => Promise<void>;
          controllers: Array<{ paragraphs: readonly HTMLElement[] }>;
        };
      };
      await g.justif!.reconfigure();
      return g.justif!.controllers.some((c) => {
        const ids = c.paragraphs.map((p) => p.id);
        return ids.includes("plain") && !ids.includes("as-default");
      });
    });
  await expect.poll(split, { timeout: 4000 }).toBe(true);
  expect(
    await page.evaluate(() => document.getElementById("plain")!.hasAttribute("data-justif")),
  ).toBe(true);
});

/**
 * The drop-in notices standard CSS as well as `--justif-*`: a `hyphens` change
 * from a stylesheet applies on its own, with no library call.
 *
 * The hazard this also pins down is a feedback loop. The enhancement writes
 * inline declarations on properties the watcher compares (`hyphens` among them),
 * and each write is a style mutation, the same signal an author's edit gives. A
 * comparison that did not set the enhancement's own declarations aside would read
 * every re-scan as an AUTHOR change and trigger the next one for as long as the
 * page is open.
 */
test("auto drop-in: a standard CSS change applies by itself", async ({ page }) => {
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });
  const live = await page.evaluate(
    () =>
      typeof CSS.registerProperty === "function" &&
      CSS.supports("transition-behavior", "allow-discrete"),
  );
  test.skip(!live, "engine lacks @property or allow-discrete: liveness is opt-out here");

  // #as-default holds prose that hyphenates readily; a narrow measure is all it
  // needs. Width changes travel by ResizeObserver, so this needs no rescan.
  await page.evaluate(() => {
    const style = document.createElement("style");
    style.id = "probe";
    style.textContent = ".col { width: 190px }";
    document.head.append(style);
  });
  const hyphens = () =>
    page.evaluate(() => document.querySelectorAll("#as-default .justif-hyphen").length);
  await expect.poll(hyphens, { timeout: 4000 }).toBeGreaterThan(0);

  // From here on, count DOM churn inside the paragraph: a feedback loop between
  // the enhancement's own inline writes and the watcher would never stop.
  await page.evaluate(() => {
    const global = window as Window & { __churn?: number };
    global.__churn = 0;
    new MutationObserver((records) => {
      global.__churn! += records.length;
    }).observe(document.getElementById("as-default")!, { childList: true, subtree: true });
  });

  // The change under test: one stylesheet edit, no library call of any kind.
  await page.evaluate(() => {
    document.getElementById("probe")!.textContent =
      ".col { width: 190px } .col p { hyphens: none }";
  });
  await expect.poll(hyphens, { timeout: 4000 }).toBe(0);

  const settled = await page.evaluate(async () => {
    const global = window as Window & { __churn?: number };
    const before = global.__churn!;
    await new Promise((r) => setTimeout(r, 700));
    return {
      quiet: global.__churn === before,
      segments: document.querySelectorAll("#as-default .justif-seg").length,
      enhanced: document.getElementById("as-default")!.hasAttribute("data-justif"),
    };
  });
  // Still enhanced, and the DOM stops changing once it has caught up.
  expect(settled.enhanced).toBe(true);
  expect(settled.segments).toBeGreaterThan(0);
  expect(settled.quiet).toBe(true);
});

/**
 * A check must not schedule the next one.
 *
 * To read a paragraph's `hyphens` as the author styled it, a re-scan lifts the
 * enhancement's own declaration and puts it back: two style mutations on a
 * paragraph the watcher observes, so the check echoes back as the signal it
 * answers. Acting on that echo is a loop with nothing to show for itself: an
 * unguarded watcher was measured at 240 rescan passes over two IDLE seconds on a
 * page nobody was touching, with no DOM change from any of them.
 */
test("auto drop-in: re-reading does not feed itself", async ({ page }) => {
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });
  const live = await page.evaluate(
    () =>
      typeof CSS.registerProperty === "function" &&
      CSS.supports("transition-behavior", "allow-discrete"),
  );
  test.skip(!live, "engine lacks @property or allow-discrete: liveness is opt-out here");

  const result = await page.evaluate(async () => {
    // `hyphens: auto` is what makes the enhancement write its own `hyphens`
    // declaration — without one there is nothing to lift and nothing to prove.
    const style = document.createElement("style");
    style.id = "hyphenation";
    style.textContent = ".col p { hyphens: auto }";
    document.head.append(style);
    await new Promise((resolve) => setTimeout(resolve, 900));

    // Count the passes the WATCHER schedules, by counting calls the page did not
    // make itself.
    let passes = 0;
    const global = window as Window & {
      justif?: { controllers: Array<{ rescan: (t?: unknown) => readonly unknown[] }> };
    };
    for (const controller of global.justif!.controllers) {
      const original = controller.rescan.bind(controller);
      controller.rescan = (targets?: unknown) => {
        passes++;
        return original(targets as never);
      };
    }

    await new Promise((resolve) => setTimeout(resolve, 1200));
    const idle = passes;

    // One real change: it must be answered, and then it must stop. Not `hyphens`
    // itself — the enhancement's own declaration for it means an author change
    // there no longer computes differently, so there is nothing to notice (see
    // beginEnhancement, and the README's note about it).
    passes = 0;
    document.getElementById("hyphenation")!.textContent =
      ".col p { hyphens: auto; letter-spacing: 0.2px }";
    await new Promise((resolve) => setTimeout(resolve, 900));
    const answered = passes;
    passes = 0;
    await new Promise((resolve) => setTimeout(resolve, 1200));

    return {
      idle,
      answered,
      afterwards: passes,
      hyphens: document.getElementById("plain")!.style.getPropertyValue("hyphens"),
      letterSpacing: getComputedStyle(
        document.querySelector("#as-default .justif-seg")!,
      ).letterSpacing,
    };
  });

  // The premise: the enhancement really is masking an author `hyphens: auto`, so
  // the check below does lift something.
  expect(result.hyphens).toBe("manual");
  // Nothing was touching the page, so nothing should have run.
  expect(result.idle).toBe(0);
  // The change was answered — and by a handful of passes, not a stream.
  expect(result.answered).toBeGreaterThan(0);
  expect(result.answered).toBeLessThan(6);
  // And the page went quiet again afterwards.
  expect(result.afterwards).toBe(0);
  // The change really landed, so this is not quiet through inaction: the segments
  // were rebuilt under the new letter-spacing.
  expect(parseFloat(result.letterSpacing)).toBeGreaterThan(0.1);
});

/**
 * An author transition on a property the scan reads has a real duration. A
 * comparison woken by the change that started it would sample a value still
 * interpolating; unless the watcher waits for the transition to end, the
 * paragraph stays laid out for a letter-spacing the text only passed through.
 */
test("auto drop-in: a transitioned CSS change is read at its settled value", async ({
  page,
}) => {
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });
  const live = await page.evaluate(
    () =>
      typeof CSS.registerProperty === "function" &&
      CSS.supports("transition-behavior", "allow-discrete"),
  );
  test.skip(!live, "engine lacks @property or allow-discrete: liveness is opt-out here");

  // The author's own transition, added after the watcher was armed, so a
  // letter-spacing change on the paragraph now takes 150ms to arrive.
  await page.evaluate(() => {
    const style = document.createElement("style");
    style.id = "authored";
    style.textContent =
      ".col { width: 200px } .col p { transition: letter-spacing 150ms linear }";
    document.head.append(style);
  });
  // This fixture is the drop-in's, without the line reader; distinct segment tops
  // are line count enough here.
  const layout = () =>
    page.evaluate(() => {
      const p = document.getElementById("as-default")!;
      const tops = new Set(
        [...p.querySelectorAll<HTMLElement>(".justif-seg")].map((seg) =>
          Math.round(seg.getBoundingClientRect().top),
        ),
      );
      return { lines: tops.size, enhanced: p.hasAttribute("data-justif") };
    });
  await expect.poll(async () => (await layout()).lines, { timeout: 4000 }).toBeGreaterThan(2);

  await page.evaluate(() => {
    document.getElementById("authored")!.textContent =
      ".col { width: 200px } .col p { transition: letter-spacing 150ms linear;" +
      " letter-spacing: 1px }";
  });
  // Well past the transition's end.
  await page.waitForTimeout(900);
  const settled = await layout();

  // The value is final now, so asking for a re-read by hand must find nothing
  // left to do: that equality IS the invariant. Sampling mid-transition leaves a
  // layout only the manual call can correct.
  await page.evaluate(async () => {
    await (window as Window & { justif?: { reconfigure: () => Promise<void> } }).justif!.reconfigure();
  });
  await page.waitForTimeout(300);
  const afterManual = await layout();

  expect(settled.enhanced).toBe(true);
  expect(afterManual.enhanced).toBe(true);
  expect(settled.lines).toBe(afterManual.lines);
});

test("auto drop-in: an author transition is never replaced", async ({ page }) => {
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });

  // Give one paragraph an author transition and re-preflight. Even at zero
  // specificity the watcher would win this by source order, so the loader must
  // stand down instead — the author's animation is the thing that matters.
  const state = await page.evaluate(async () => {
    const p = document.getElementById("as-default")!;
    p.style.transition = "color 200ms";
    const g = window as Window & { justif?: { reconfigure: () => Promise<void> } };
    await g.justif!.reconfigure();
    const cs = getComputedStyle(p);
    return {
      watched: p.hasAttribute("data-justif-watch"),
      property: cs.transitionProperty,
      duration: cs.transitionDuration,
      stillEnhanced: p.hasAttribute("data-justif"),
    };
  });

  expect(state.watched).toBe(false);
  expect(state.property).toBe("color");
  expect(state.duration).toBe("0.2s");
  // Live `--justif-*` updates are what it loses, not enhancement.
  expect(state.stillEnhanced).toBe(true);
});

test("auto drop-in: reconfigure() does not re-adopt a torn-down paragraph", async ({ page }) => {
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });

  const after = await page.evaluate(async () => {
    const g = window as Window & {
      justif?: { unjustify: (t: Iterable<Element>) => void; reconfigure: () => Promise<void> };
    };
    const p = document.getElementById("plain")!;
    g.justif!.unjustify([p]);
    const textAfterTeardown = p.textContent;
    // A configuration change now must not bring it back: the consumer's
    // teardown is a decision, not a transient state.
    document.documentElement.style.setProperty("--justif-tracking", "none");
    await g.justif!.reconfigure();
    return {
      segments: p.querySelectorAll(".justif-seg").length,
      enhanced: p.hasAttribute("data-justif"),
      textUnchanged: p.textContent === textAfterTeardown,
    };
  });

  expect(after.segments).toBe(0);
  expect(after.enhanced).toBe(false);
  expect(after.textUnchanged).toBe(true);
});

test("auto drop-in: a one-line group still receives its hyphenator", async ({ page }) => {
  // Regression: the loader decided whether a group had been torn down while its
  // patterns were in flight by looking for `data-justif` on the elements. A
  // paragraph that fits on one line is managed but carries no such attribute,
  // so a group where every paragraph fits read as torn down and the final
  // hyphenated controller was never created. Nothing looked wrong until the
  // measure narrowed and the text wrapped — unhyphenated, forever.
  await page.route("**/dist/hyphenate/de.js", async (route) => {
    // Land the patterns well after the interim controller commits, so this
    // exercises the interim path rather than depending on paint timing.
    await new Promise((r) => setTimeout(r, 300));
    await route.continue();
  });
  await page.goto("/test-e2e/fixture-auto-oneline.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });

  // Boot state: one line, native markup, no attribute — but managed.
  expect(await page.locator("#de-oneline .justif-seg").count()).toBe(0);
  expect(
    await page.evaluate(() => document.getElementById("de-oneline")!.hasAttribute("data-justif")),
  ).toBe(false);
  expect(
    await page.evaluate(
      () =>
        (window as Window & { justif?: { controllers: Array<{ managed: readonly Element[] }> } })
          .justif!.controllers.some((c) => c.managed.length > 0),
    ),
  ).toBe(true);

  // Narrow the measure until the compound cannot fit: the paragraph promotes
  // out of native layout, and the German patterns must be there to break it.
  await page.evaluate(() => {
    document.querySelector<HTMLElement>(".col")!.style.width = "200px";
  });
  await expect(page.locator("#de-oneline .justif-hyphen")).not.toHaveCount(0);
});

test("unicode-range subset fonts are awaited and converge without refresh()", async ({ page }) => {
  // A Greek-only face: font readiness must be judged with the content's own
  // characters — document.fonts.load()'s default U+0020 never matches this
  // face, and a fixed Latin probe cannot see its arrival. The paragraph
  // leads with 300+ DISTINCT Latin code points so any sample cap that
  // discards later content would drop the Greek and regress silently.
  await page.route("**/Junicode-Roman.ttf", async (route) => {
    await new Promise((r) => setTimeout(r, 600));
    await route.continue();
  });
  const r = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `@font-face {
      font-family: "GreekSubset";
      src: url("/demo/fonts/Junicode-Roman.ttf") format("truetype");
      unicode-range: U+0370-03FF, U+1F00-1FFF;
    }`;
    document.head.append(style);
    const uniques: string[] = [];
    for (const [a, b] of [
      [0x21, 0x7e],
      [0xa1, 0x17e],
    ] as const) {
      for (let c = a; c <= b; c++) uniques.push(String.fromCodePoint(c));
    }
    const latinNoise = uniques.join("").replace(/(.{8})/g, "$1 ");
    const greek =
      "Η στοίχιση του κειμένου απαιτεί ακριβείς μετρήσεις των γλυφών, και οι μετρήσεις πρέπει να γίνονται στη γραμματοσειρά που πράγματι αποδίδεται στην οθόνη, αλλιώς οι γραμμές δεν γεμίζουν το πλάτος της στήλης.";
    const p = document.createElement("p");
    p.style.cssText = "width: 320px; font: 18px/1.5 GreekSubset, serif; text-align: justify;";
    p.textContent = latinNoise + " " + greek;
    document.getElementById("host")!.append(p);
    // Independent witness that the face actually changed Greek metrics.
    const probe = document.createElement("span");
    probe.style.cssText =
      "position:absolute;visibility:hidden;white-space:pre;font:18px GreekSubset, serif;";
    probe.textContent = "γραμματοσειρά μετρήσεις";
    document.body.append(probe);
    const widthBefore = probe.getBoundingClientRect().width;

    let relayouts = 0;
    const t0 = performance.now();
    const ctl = window.__justif.justify(p, {
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
      onRelayout: () => relayouts++,
    });
    const relayoutsAtCommit = relayouts;
    await ctl.ready;
    const readyAfter = performance.now() - t0;
    const widthAfter = probe.getBoundingClientRect().width;
    const loaded = [...document.fonts].some(
      (f) => f.family.replace(/["']/g, "") === "GreekSubset" && f.status === "loaded",
    );
    const g = window.__justifLines(p);
    const maxDev = Math.max(
      ...g.lines.slice(0, -1).map((l) => Math.abs(l.right - g.contentRight)),
    );
    ctl.destroy();
    p.remove();
    probe.remove();
    style.remove();
    return {
      readyAfter,
      loaded,
      relayoutsAtCommit,
      relayouts,
      fontDelta: Math.abs(widthAfter - widthBefore),
      lines: g.lines.length,
      maxDev,
    };
  });
  expect(r.loaded).toBe(true);
  expect(r.readyAfter).toBeGreaterThan(400); // ready awaited the subset face, not just U+0020
  expect(r.relayoutsAtCommit).toBeGreaterThan(0); // interim committed synchronously
  expect(r.fontDelta).toBeGreaterThan(1); // the face genuinely changed Greek metrics…
  expect(r.relayouts).toBeGreaterThan(r.relayoutsAtCommit); // …and that triggered a re-measure
  expect(r.lines).toBeGreaterThan(2);
  expect(r.maxDev).toBeLessThan(1); // converged to the real font without refresh()
});

test("auto drop-in: an outside restore before pattern arrival is respected", async ({ page }) => {
  // The other side of `managed`: a consumer who takes the DOM back by hand
  // leaves the controller's record saying "enhanced" while the enhancement is
  // gone from the page. That must still read as torn down, or the arriving
  // patterns would re-enhance over the consumer's own markup.
  await page.route("**/dist/hyphenate/de.js", async (route) => {
    await new Promise((r) => setTimeout(r, 400));
    await route.continue();
  });
  await page.goto("/test-e2e/fixture-auto.html");
  await page.waitForFunction(
    () =>
      document.getElementById("de-just")?.hasAttribute("data-justif") === true,
  );
  const restored = "Diese Fassung gehört dem Aufrufer.";
  await page.evaluate((text) => {
    const p = document.getElementById("de-just")!;
    p.replaceChildren(document.createTextNode(text));
    p.removeAttribute("data-justif");
  }, restored);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });
  expect(await page.locator("#de-just .justif-seg").count()).toBe(0);
  expect(await page.evaluate(() => document.getElementById("de-just")!.textContent)).toBe(
    restored,
  );
});

test("auto drop-in: teardown before pattern arrival stays torn down", async ({ page }) => {
  await page.route("**/dist/hyphenate/de.js", async (route) => {
    await new Promise((r) => setTimeout(r, 400));
    await route.continue();
  });
  // Keep the page contentless-unpainted (test-owned CSS, no library
  // contract): with no paint entries at boot, the de group
  // deterministically commits an interim controller that teardown can
  // reach before its pattern module lands.
  await page.addInitScript(() => {
    const arm = (): void => {
      const style = document.createElement("style");
      style.textContent = "body { visibility: hidden; }";
      document.documentElement.append(style);
    };
    if (document.documentElement !== null) arm();
    else {
      new MutationObserver((_, obs) => {
        if (document.documentElement !== null) {
          obs.disconnect();
          arm();
        }
      }).observe(document, { childList: true });
    }
  });
  await page.goto("/test-e2e/fixture-auto.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  // Tear down through unjustify() — the public route that bypasses any
  // controller-level hook, so cancellation must key off element state.
  await page.evaluate(() => {
    const g = window as Window & { justif?: { unjustify: (t: Iterable<Element>) => void } };
    g.justif!.unjustify(document.querySelectorAll("p"));
  });
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });
  expect(await page.locator("#de-just .justif-seg").count()).toBe(0);
  expect(
    await page.evaluate(() => document.getElementById("de-just")!.hasAttribute("data-justif")),
  ).toBe(false);
});

test("destroy() before font convergence does not poison later controllers", async ({ page }) => {
  // A controller destroyed while its face is still loading must not leave
  // fallback-font metrics in the module-level measure caches: a later
  // justify() over the same specs would reuse them against the loaded
  // face and lay out permanently mis-fit lines.
  await page.route("**/Junicode-Roman.ttf", async (route) => {
    await new Promise((r) => setTimeout(r, 500));
    await route.continue();
  });
  const r = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `@font-face {
      font-family: "GreekLate";
      src: url("/demo/fonts/Junicode-Roman.ttf") format("truetype");
      unicode-range: U+0370-03FF, U+1F00-1FFF;
    }`;
    document.head.append(style);
    const p = document.createElement("p");
    p.style.cssText = "width: 320px; font: 18px/1.5 GreekLate, serif; text-align: justify;";
    p.textContent =
      "Η στοίχιση του κειμένου απαιτεί ακριβείς μετρήσεις των γλυφών, και οι μετρήσεις πρέπει να γίνονται στη γραμματοσειρά που πράγματι αποδίδεται στην οθόνη, αλλιώς οι γραμμές δεν γεμίζουν το πλάτος της στήλης.";
    document.getElementById("host")!.append(p);
    const first = window.__justif.justify(p, { protrusion: false, hangingPunctuation: "none", expansion: false });
    first.destroy(); // face still in flight
    await document.fonts.load('18px "GreekLate"', "γλ");
    const ctl = window.__justif.justify(p, { protrusion: false, hangingPunctuation: "none", expansion: false });
    await ctl.ready;
    const g = window.__justifLines(p);
    const maxDev = Math.max(
      ...g.lines.slice(0, -1).map((l) => Math.abs(l.right - g.contentRight)),
    );
    ctl.destroy();
    p.remove();
    style.remove();
    return { maxDev, lines: g.lines.length };
  });
  expect(r.lines).toBeGreaterThan(2);
  expect(r.maxDev).toBeLessThan(1); // measured with the loaded face, not stale cache
});

test("destroy() restores the original DOM byte-identically", async ({ page }) => {
  const before = await page.evaluate(() => document.getElementById("host")!.innerHTML);
  await enhance(page, { hyphenate: true });
  const enhanced = await page.evaluate(() => document.getElementById("host")!.innerHTML);
  expect(enhanced).not.toBe(before);
  await page.evaluate(() => window.__justif.controller!.destroy());
  const after = await page.evaluate(() => document.getElementById("host")!.innerHTML);
  expect(after).toBe(before);
});

test("justify() is idempotent and foreign controllers don't hijack state", async ({ page }) => {
  await enhance(page, { hyphenate: true });
  const first = await page.locator(".justif-seg").count();
  const html = await page.evaluate(() => document.getElementById("host")!.innerHTML);
  await page.evaluate(async () => {
    const j = window.__justif;
    const c = j.justify(document.querySelectorAll("#host p"), { lastLineMinWidth: 0.33 });
    await c.ready;
    c.destroy();
  });
  const second = await page.locator(".justif-seg").count();
  expect(second).toBe(first);
  const htmlAfter = await page.evaluate(() => document.getElementById("host")!.innerHTML);
  expect(htmlAfter).toBe(html);
});

test("resize re-layouts through the ResizeObserver fast path", async ({ page }) => {
  await enhance(page, { hyphenate: true, protrusion: false, hangingPunctuation: "none", expansion: false });
  const before = await readGeometry(page);
  await page.evaluate(() => {
    document.getElementById("host")!.style.width = "340px";
  });
  await page.waitForFunction(() => {
    // First visual line flush again = re-layout landed for the new width.
    const g = window.__justifLines(document.querySelector("#host p")!);
    const first = g.lines[0];
    return first !== undefined && Math.abs(first.right - g.contentRight) < 0.5;
  });
  const after = await readGeometry(page);
  expect(after).not.toEqual(before);
  for (const para of after) {
    for (const line of para.lines) {
      if (line.last) continue;
      expect
        .soft(Math.abs(line.right - para.contentRight), `${para.paragraph}: "${line.text.slice(0, 40)}"`)
        .toBeLessThan(0.5);
    }
  }
});

test("transformed resize measurements stay in one coordinate space", async ({ page }) => {
  await openFixture(page);
  const r = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    host.replaceChildren();
    const wrapper = document.createElement("div");
    wrapper.style.cssText = "transform:scale(1.5);transform-origin:top left";
    const p = document.createElement("p");
    p.style.cssText =
      "box-sizing:border-box;width:400px;padding:10px;font:17px/1.4 Georgia,serif";
    p.textContent =
      "A transformed paragraph must keep ResizeObserver and correction geometry in the same " +
      "coordinate space without acquiring an unrelated intrinsic-size guard after every resize.";
    wrapper.append(p);
    host.append(wrapper);
    let relayouts = 0;
    let resolveResize!: () => void;
    const resized = new Promise<void>((resolve) => {
      resolveResize = resolve;
    });
    const controller = window.__justif.justify(p, {
      protrusion: false,
      expansion: false,
      tracking: false,
      onRelayout() {
        relayouts++;
        if (relayouts === 2) resolveResize();
      },
    });
    await controller.ready;
    const styleHistory: Array<string | null> = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) styleHistory.push(record.oldValue);
    });
    observer.observe(p, { attributes: true, attributeFilter: ["style"], attributeOldValue: true });
    const before = p.getBoundingClientRect().width;
    p.style.width = "360px";
    await resized;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    observer.disconnect();
    // Let the correction pass settle before reading where lines end.
    for (let previous = p.innerHTML, i = 0; i < 16; i++) {
      await new Promise((resolve) => setTimeout(resolve, 120));
      if (p.innerHTML === previous) break;
      previous = p.innerHTML;
    }
    // Line ends in the paragraph's own CSS pixels, relative to its content
    // edge: client rects are 1.5x those.
    const rect = p.getBoundingClientRect();
    const scale = rect.width / p.offsetWidth;
    const style = getComputedStyle(p);
    const contentRight =
      rect.right - (parseFloat(style.paddingRight) + parseFloat(style.borderRightWidth)) * scale;
    const lines = window.__justifLines(p).lines;
    const context = document.createElement("canvas").getContext("2d")!;
    context.font = style.font;
    return {
      before,
      after: rect.width,
      minWidth: getComputedStyle(p).minWidth,
      inlineMinWidth: p.style.minWidth,
      enhanced: p.hasAttribute("data-justif"),
      probed: styleHistory.some((style) => style?.includes("min-width") === true),
      lineCount: lines.length,
      setLineOffsets: lines.slice(0, -1).map((line) => (line.right - contentRight) / scale),
      minWordSpacing: Math.min(
        ...[...p.querySelectorAll<HTMLElement>(".justif-seg")].map((seg) =>
          parseFloat(getComputedStyle(seg).wordSpacing),
        ),
      ),
      spacePx: context.measureText(" ").width,
    };
  });

  expect(r.before).toBeCloseTo(600, 1);
  expect(r.after).toBeCloseTo(540, 1);
  expect(r.enhanced).toBe(true);
  expect(r.minWidth).toBe("0px");
  expect(r.inlineMinWidth).toBe("");
  expect(r.probed).toBe(false);
  // Set to the 340px measure it has in its own pixels, not to the 510px its
  // client rect shows: flush, without squeezing spaces to get there.
  expect(r.lineCount).toBeGreaterThan(2);
  for (const offset of r.setLineOffsets) expect.soft(Math.abs(offset)).toBeLessThan(0.5);
  expect(r.minWordSpacing).toBeGreaterThanOrEqual(-r.spacePx / 3 - 0.05);
});

test("observeResize:false applies wrap-guarantee corrections before returning", async ({
  page,
}) => {
  // Regression: the viewport IntersectionObservers were registered only when
  // resize observation was on, so with observeResize: false every correction
  // parked forever. The synchronous viewport seed now corrects visible lines
  // before justify() returns; later observer delivery must leave them alone.
  const atReturn = await page.evaluate(() => {
    const j = window.__justif;
    j.controller?.destroy();
    j.controller = j.justify(document.querySelectorAll("#host p"), {
      hyphenate: j.hyphenateEnUS,
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
      observeResize: false,
    });
    return document.getElementById("host")!.innerHTML;
  });
  // "They ran" is a DOM fact: every body line's provisional −1.5px wrap-safety
  // pad was replaced by a measured margin. The two that remain are the
  // paragraph endings, ragged by design and outside the correction window.
  expect(atReturn.match(/-1\.5px/g)?.length ?? 0).toBe(2);
  await page.evaluate(() => window.__justif.controller!.ready);
  await waitForQuiescence(page);
  const settled = await page.evaluate(() => document.getElementById("host")!.innerHTML);
  expect(settled).toBe(atReturn);
  const paragraphs = await readGeometry(page);
  expect(paragraphs.length).toBe(2);
  for (const para of paragraphs) {
    expect(para.lines.length).toBeGreaterThan(3);
    for (const line of para.lines) {
      if (line.last) continue;
      expect
        .soft(Math.abs(line.right - para.contentRight), `${para.paragraph}: "${line.text.slice(0, 40)}"`)
        .toBeLessThan(0.5);
    }
  }
});

test("refresh() during queued corrections does not strand stale entries", async ({ page }) => {
  // Regression: a resize queues sliced patches whose corrections drain in
  // trailing rAF slices; refresh() re-patches every paragraph, detaching the
  // queued entries' segment DOM. Stale detached pendings used to survive the
  // re-patch, clobber the fresh entries, and re-park forever (detached nodes
  // measure all-zero rects, classifying as "hidden") — poisoning the
  // correction queue for every later resize.
  await enhance(page, { hyphenate: true, protrusion: false, hangingPunctuation: "none", expansion: false });
  await waitForQuiescence(page);
  await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const before = host.innerHTML;
    host.style.width = "340px";
    // Interpose refresh() in the rAF phase of the frame right AFTER the
    // resize patches land: their corrections are queued for that frame's
    // trailing slice, which runs after this callback (rAF callbacks fire in
    // registration order) — exactly the window the regression needed.
    await new Promise<void>((resolve) => {
      let frames = 0;
      const tick = (): void => {
        if (host.innerHTML !== before || ++frames > 60) {
          window.__justif.controller!.refresh();
          resolve();
        } else {
          requestAnimationFrame(tick);
        }
      };
      requestAnimationFrame(tick);
    });
  });
  await waitForQuiescence(page);
  const expectFlush = async (): Promise<void> => {
    for (const para of await readGeometry(page)) {
      expect(para.lines.length).toBeGreaterThan(3);
      for (const line of para.lines) {
        if (line.last) continue;
        expect
          .soft(Math.abs(line.right - para.contentRight), `${para.paragraph}: "${line.text.slice(0, 40)}"`)
          .toBeLessThan(1.5);
      }
    }
  };
  await expectFlush();
  // A second resize must also settle flush: the queue was not poisoned by
  // detached-node entries left over from the interposed refresh.
  await page.evaluate(() => {
    document.getElementById("host")!.style.width = "300px";
  });
  await waitForQuiescence(page);
  await expectFlush();
});

test("text-indent paragraphs: indented first line, all lines flush", async ({ page }) => {
  // Regression: the wrap-guarantee corrections compared an indented first
  // line against the full paragraph measure — positive indents left first
  // lines unprotected, and negative ones were "corrected" by roughly the
  // indent amount, so the browser re-wrapped them mid-line.
  // Body-level paragraph (not #host): default 16px font-SIZE, so 2em =
  // 32px — but the font FACE is pinned: on Linux WebKit the generic
  // `serif` resolves differently in canvas than in DOM rendering, which
  // sets every line a few px short (CI-only failure; macOS agrees with
  // itself). A deterministic face keeps this a text-indent test.
  const text =
    "the quick brown fox jumps over the lazy dog while the small grey cat " +
    "watches from the garden wall and the old man walks slowly down the long " +
    "dusty road toward the quiet village where the children play beside the " +
    "river under the tall green trees until the evening sun drops behind the " +
    "far hills and the fields grow dark and still and the last light fades " +
    "from the evening sky.";
  for (const c of [
    { name: "positive indent", style: "width:416px; text-indent: 2em; font-family: Georgia, serif", delta: 32 },
    // The classic hanging-indent idiom — padding-left gives the negative
    // indent room to start left of the other lines' edge.
    { name: "hanging indent", style: "width:416px; text-indent: -24px; padding-left: 24px; font-family: Georgia, serif", delta: -24 },
  ]) {
    await page.evaluate(
      async ([style, content]) => {
        const p = document.createElement("p");
        p.id = "indented";
        p.setAttribute("style", style!);
        p.textContent = content!;
        document.body.append(p);
        const j = window.__justif;
        j.controller?.destroy();
        j.controller = j.justify(p, { expansion: false });
        await j.controller.ready;
      },
      [c.style, text],
    );
    await waitForQuiescence(page, "#indented");
    const g = await page.evaluate(() => {
      const p = document.getElementById("indented")!;
      const lines = window.__justifLines(p);
      window.__justif.controller!.destroy();
      window.__justif.controller = null;
      p.remove();
      return lines;
    });
    expect(g.lines.length, c.name).toBeGreaterThan(3);
    const indent = g.lines[0]!.left - g.lines[1]!.left;
    expect(indent, `${c.name}: first line vs second line left`).toBeGreaterThan(c.delta - 2);
    expect(indent, `${c.name}: first line vs second line left`).toBeLessThan(c.delta + 2);
    for (const [i, line] of g.lines.entries()) {
      if (i === g.lines.length - 1) continue;
      expect
        .soft(Math.abs(line.right - g.contentRight), `${c.name}: line ${i} "${line.texts.slice(0, 5).join(" ")}"`)
        .toBeLessThan(1.5);
    }
  }
});

test("Japanese: multiple flush lines, bare zero-width joints, space-free copies", async ({ page }) => {
  const r = await page.evaluate(async () => {
    const p = document.getElementById("pja")!;
    const original = p.textContent!;
    const ctl = window.__justif.justify(p, { protrusion: false, hangingPunctuation: "none", expansion: false });
    await ctl.ready;
    const enhanced = p.hasAttribute("data-justif");
    const g = window.__justifLines(p);
    // Select the whole paragraph across every line break, as a copy would.
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    const copied = sel.toString();
    sel.removeAllRanges();
    return {
      original,
      enhanced,
      copied,
      text: p.textContent!,
      joints: p.querySelectorAll(".justif-break").length,
      contentRight: g.contentRight,
      lines: g.lines.map((l) => ({ right: l.right, text: l.texts.join("") })),
    };
  });
  expect(r.enhanced).toBe(true);
  expect(r.lines.length).toBeGreaterThan(3);
  // Justified: every non-last line ends flush at the measure. Tolerance is
  // 1px (vs 0.5 for Latin): the inter-character flex renders as
  // letter-spacing, whose trailing increment engines apply differently.
  for (const [i, line] of r.lines.entries()) {
    if (i === r.lines.length - 1) continue;
    expect
      .soft(Math.abs(line.right - r.contentRight), `line ${i}: "${line.text.slice(0, 14)}"`)
      .toBeLessThan(1);
  }
  // Line joints are bare zero-width break spans: the DOM text stays
  // byte-identical to the source — no space, NBSP, or hyphen injected
  // between characters.
  expect(r.joints).toBeGreaterThan(0);
  expect(r.text).toBe(r.original);
  // Copies too: selection across the line breaks carries no whitespace.
  expect(r.copied).not.toMatch(/[ \u00A0\u2060\u2010-]/);
  expect(r.copied.replace(/\s+/g, "")).toBe(r.original);
});

test("Japanese: kinsoku characters never start or end a rendered line", async ({ page }) => {
  const lines = await page.evaluate(async () => {
    const p = document.getElementById("pja")!;
    const ctl = window.__justif.justify(p, { protrusion: false, hangingPunctuation: "none", expansion: false });
    await ctl.ready;
    return window.__justifLines(p).lines.map((l) => l.texts.join(""));
  });
  expect(lines.length).toBeGreaterThan(3);
  const notStart = new Set(kinsokuNotAtLineStart);
  const notEnd = new Set(kinsokuNotAtLineEnd);
  for (const line of lines) {
    const chars = [...line];
    expect(notStart.has(chars[0]!), `line starts with "${chars[0]}": "${line.slice(0, 14)}"`).toBe(false);
    expect(notEnd.has(chars[chars.length - 1]!), `line ends with "${chars[chars.length - 1]}"`).toBe(false);
  }
});

test("Japanese: destroy() restores the original DOM byte-identically", async ({ page }) => {
  const r = await page.evaluate(async () => {
    const host = document.getElementById("ja-host")!;
    const before = host.innerHTML;
    const ctl = window.__justif.justify(document.getElementById("pja")!, {});
    await ctl.ready;
    const enhanced = host.innerHTML;
    ctl.destroy();
    return { before, enhanced, after: host.innerHTML };
  });
  expect(r.enhanced).not.toBe(r.before);
  expect(r.after).toBe(r.before);
});

test("resize keeps visible text scroll-anchored (no bounce)", async ({ page }) => {
  // Regression: viewport-first slicing lands off-screen patches frames
  // later, changing heights ABOVE the viewport — without per-slice scroll
  // anchoring the visible text bounced by 100+px moments after each width
  // change. (Native browser anchoring can't help: patches replace the
  // anchor node's contents.)
  await page.evaluate(() => {
    // ~40 paragraphs = several viewports tall.
    const host = document.getElementById("host")!;
    const originals = [...host.querySelectorAll("p")];
    for (let i = 0; i < 19; i++) {
      for (const p of originals) {
        const clone = p.cloneNode(true) as HTMLElement;
        clone.removeAttribute("id");
        for (const el of clone.querySelectorAll("[id]")) el.removeAttribute("id");
        host.append(clone);
      }
    }
  });
  await enhance(page, { hyphenate: true });
  await page.evaluate(() =>
    window.scrollTo(0, (document.documentElement.scrollHeight - window.innerHeight) / 2),
  );
  // Scrolling promotes parked far-paragraph corrections; let them settle.
  await waitForQuiescence(page);
  const r = await page.evaluate(async () => {
    // The user-tracked element: first paragraph whose TOP is inside the
    // viewport (the same rule the library's slice anchoring uses).
    const anchor = [...document.querySelectorAll<HTMLElement>("#host p")].find((p) => {
      const top = p.getBoundingClientRect().top;
      return top >= 0 && top < window.innerHeight;
    });
    if (anchor === undefined) throw new Error("no paragraph top inside the viewport");
    const initialTop = anchor.getBoundingClientRect().top;
    const scrolled = window.scrollY;
    document.getElementById("host")!.style.width = "340px";
    let worst = 0;
    const t0 = performance.now();
    while (performance.now() - t0 < 800) {
      await new Promise((res) => setTimeout(res, 50));
      worst = Math.max(worst, Math.abs(anchor.getBoundingClientRect().top - initialTop));
    }
    return { scrolled, worst };
  });
  expect(r.scrolled, "test precondition: mid-document scroll position").toBeGreaterThan(1000);
  // A line-height-ish bound: the uncompensated bug produced 100+px jumps.
  expect(r.worst).toBeLessThan(30);
  // Fresh page per test, but leave the fixture as found anyway.
  await page.evaluate(() => {
    document.getElementById("host")!.style.width = "";
    window.scrollTo(0, 0);
  });
});

// ---------------------------------------------------------------------------
// RTL (pure-RTL paragraphs only; mixed bidi bails to native)
// ---------------------------------------------------------------------------

/** Line geometry of one #rtl-host paragraph, plus its LEFT content edge
 * (__justifLines exposes the right edge; RTL lines END at the left). */
async function readRtlGeometry(page: Page, id: string) {
  return page.evaluate((pid) => {
    const p = document.getElementById(pid)!;
    const cs = getComputedStyle(p);
    const contentLeft =
      p.getBoundingClientRect().left +
      parseFloat(cs.paddingLeft) +
      parseFloat(cs.borderLeftWidth);
    const g = window.__justifLines(p);
    return {
      enhanced: p.hasAttribute("data-justif"),
      contentLeft,
      contentRight: g.contentRight,
      lines: g.lines,
    };
  }, id);
}

test("RTL hard-break paragraphs preserve direction and forced endings", async ({ page }) => {
  const sourceText = await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "rtl-hard-break";
    p.dir = "rtl";
    p.lang = "he";
    p.style.cssText =
      "width:280px;text-align:justify;text-align-last:justify";
    p.innerHTML =
      "בראשית ברא אלהים את השמים ואת הארץ והארץ היתה תהו ובהו וחשך על פני תהום" +
      "<br data-hard>" +
      "ויאמר אלהים יהי אור ויהי אור וירא אלהים את האור כי טוב ויבדל בין האור ובין החשך";
    document.getElementById("rtl-host")!.append(p);
    const text = p.innerText;
    const j = window.__justif;
    j.controller = j.justify(p, {
      expansion: false,
      tracking: false,
      protrusion: false,
      hangingPunctuation: "none",
      lastLineMinWidth: 0,
    });
    await j.controller.ready;
    return text;
  });
  await waitForQuiescence(page, "#rtl-hard-break");

  const geometry = await readRtlGeometry(page, "rtl-hard-break");
  const state = await page.evaluate(() => {
    const p = document.getElementById("rtl-hard-break")!;
    return {
      brCount: p.querySelectorAll("br[data-hard]").length,
      text: p.innerText,
      textAlign: getComputedStyle(p).textAlign,
      textAlignLast: getComputedStyle(p).textAlignLast,
    };
  });

  expect(geometry.enhanced).toBe(true);
  expect(geometry.lines.length).toBeGreaterThan(3);
  expect(state.brCount).toBe(1);
  expect(state.text).toBe(sourceText);
  expect(state.textAlign).toBe("right");
  expect(state.textAlignLast).toBe("right");
  for (const [i, line] of geometry.lines.entries()) {
    expect.soft(Math.abs(line.right - geometry.contentRight), `line ${i} start`).toBeLessThan(1);
  }
});

test("RTL paragraphs justify with lines flush at both edges", async ({ page }) => {
  // hyphenate passed on purpose: it must be ignored for RTL paragraphs.
  await enhance(
    page,
    { hyphenate: true, protrusion: false, hangingPunctuation: "none", expansion: false },
    "#rtl-host p",
  );
  for (const id of ["rtl-he", "rtl-ar"]) {
    const g = await readRtlGeometry(page, id);
    expect(g.enhanced, id).toBe(true);
    expect(g.lines.length, id).toBeGreaterThan(3);
    for (const [i, line] of g.lines.entries()) {
      const label = `${id} line ${i} "${line.texts.slice(-4).join(" ")}"`;
      // A line STARTS at the right edge in RTL: every line (including the
      // ragged last) sets out flush against the right content edge.
      expect.soft(Math.abs(line.right - g.contentRight), `${label} (start/right)`).toBeLessThan(1);
      // A line ENDS at the left edge: flush on all but the last line.
      if (i === g.lines.length - 1) continue;
      expect.soft(Math.abs(line.left - g.contentLeft), `${label} (end/left)`).toBeLessThan(1);
    }
    // No hyphenation artifacts whatsoever.
    expect(await page.locator(`#${id} .justif-hyphen`).count(), id).toBe(0);
  }
  // Visual order is RTL: the paragraph's first word renders at the first
  // line's RIGHT edge (texts are ordered by left position, so it is last).
  const he = await readRtlGeometry(page, "rtl-he");
  expect(he.lines[0]!.texts.at(-1)).toBe("בראשית");
});

test("expansion self-disables on RTL fallback glyphs (script-aware calibration)", async ({ page }) => {
  // #rtl-vf's primary font is Junicode — a wdth-variable Latin font with
  // no Hebrew glyphs, so the text renders in a fallback that ignores
  // font-stretch. Latin-calibrated expansion would make every expanded
  // line ragged by the expansion delta; script-aware calibration must
  // measure ~zero response on the Hebrew sample and disable expansion
  // for these runs (regression: found on the demo's RTL sample, ±2.6px
  // raggedness at the line end with expansion on).
  await page.evaluate(async () => {
    await document.fonts.load("17px Junicode");
    await document.fonts.ready;
  });
  await enhance(page, { protrusion: false, hangingPunctuation: "none" }, "#rtl-vf p"); // expansion: library default (ON)
  const g = await readRtlGeometry(page, "rtl-vf-he");
  expect(g.enhanced).toBe(true);
  expect(g.lines.length).toBeGreaterThan(3);
  for (const [i, line] of g.lines.entries()) {
    expect.soft(Math.abs(line.right - g.contentRight), `line ${i} start`).toBeLessThan(1);
    if (i < g.lines.length - 1) {
      expect.soft(Math.abs(line.left - g.contentLeft), `line ${i} end`).toBeLessThan(1);
    }
  }
  // The sharp assertion: no segment carries font-stretch at all.
  const stretched = await page.evaluate(
    () =>
      [...document.querySelectorAll("#rtl-vf .justif-seg")].filter(
        (s) => (s as HTMLElement).style.fontStretch !== "",
      ).length,
  );
  expect(stretched).toBe(0);
});

test("RTL protrusion hangs line-end punctuation past the LEFT edge", async ({ page }) => {
  // Full hangs make the check unambiguous (~a full comma advance).
  await enhance(page, { protrusion: "hanging", expansion: false }, "#rtl-host p");
  const punctuated: Array<{ label: string; overhang: number }> = [];
  for (const id of ["rtl-he", "rtl-ar"]) {
    const g = await readRtlGeometry(page, id);
    for (const [i, line] of g.lines.entries()) {
      if (i === g.lines.length - 1) continue;
      // texts are left-ordered, so texts[0] is the line's LAST (logical)
      // word; its trailing stop renders at the line's left end.
      if (!/[.,،؛]$/.test(line.texts[0] ?? "")) continue;
      punctuated.push({
        label: `${id} line ${i} "${line.texts[0]}"`,
        overhang: g.contentLeft - line.left,
      });
    }
  }
  // Both fixtures are stop-dense; across two paragraphs at least one
  // non-last line ends on punctuation in every engine's break pattern.
  expect(punctuated.length).toBeGreaterThan(0);
  for (const { label, overhang } of punctuated) {
    expect(overhang, label).toBeGreaterThan(0.5);
    expect(overhang, label).toBeLessThan(10);
  }
});

test("mixed-direction paragraphs bail to native rendering", async ({ page }) => {
  await enhance(page, { protrusion: false, hangingPunctuation: "none" }, "#rtl-host p");
  // Hebrew + English in one dir="rtl" paragraph: untouched.
  const mixed = await page.evaluate(() => {
    const p = document.getElementById("rtl-mixed")!;
    return {
      enhanced: p.hasAttribute("data-justif"),
      segs: p.querySelectorAll(".justif-seg").length,
    };
  });
  expect(mixed.enhanced).toBe(false);
  expect(mixed.segs).toBe(0);
  // The two pure-RTL siblings enhanced under the same controller.
  expect(await page.locator("#rtl-he .justif-seg").count()).toBeGreaterThan(0);
  // And the converse: an LTR paragraph containing strong-RTL characters
  // also bails (explicitly — not by silent measurement mismatch).
  const ltr = await page.evaluate(async () => {
    const p = document.createElement("p");
    p.textContent =
      "An English paragraph that quotes שלום עולם inline must keep native " +
      "rendering, because bidi reordering is out of scope for the enhancer, " +
      "however long the text runs on and wraps across its lines.";
    document.getElementById("host")!.append(p);
    const ctl = window.__justif.justify(p);
    await ctl.ready;
    const took = p.hasAttribute("data-justif");
    ctl.destroy();
    p.remove();
    return took;
  });
  expect(ltr).toBe(false);
});

test("destroy() restores RTL paragraphs byte-identically", async ({ page }) => {
  const before = await page.evaluate(() => document.getElementById("rtl-host")!.innerHTML);
  await enhance(page, { hyphenate: true }, "#rtl-host p");
  await waitForQuiescence(page, "#rtl-host");
  const enhanced = await page.evaluate(() => document.getElementById("rtl-host")!.innerHTML);
  expect(enhanced).not.toBe(before);
  await page.evaluate(() => window.__justif.controller!.destroy());
  const after = await page.evaluate(() => document.getElementById("rtl-host")!.innerHTML);
  expect(after).toBe(before);
});

test("canvas measureText advances are direction-independent (cache-key guard)", async ({ page }) => {
  // measure.ts deliberately keeps `direction` OUT of the width-cache key:
  // words are measured whole, so joining/reordering stay internal to the
  // string. This guards that assumption in every engine — if it ever
  // fails, direction must join FontSpec.key.
  const diffs = await page.evaluate(() => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = "17px Georgia, serif";
    const words = ["בראשית", "וּבְרָכָה", "העולם.", "السلام", "العربية،", "مرحبا", "ב12", "١٢٣", "(שלום)"];
    const out: Array<{ word: string; ltr: number; rtl: number }> = [];
    for (const word of words) {
      ctx.direction = "ltr";
      const ltr = ctx.measureText(word).width;
      ctx.direction = "rtl";
      const rtl = ctx.measureText(word).width;
      if (Math.abs(ltr - rtl) > 1e-6) out.push({ word, ltr, rtl });
    }
    return out;
  });
  expect(diffs).toEqual([]);
});

test("carries dash breaks into the DOM and keeps dashes off line starts", async ({ page }) => {
  // Compounds too long to sit on one line at these measures, so the model's
  // only useful break is the dash junction itself: the rendered lines prove
  // the zero-width joint carries a dash break into the DOM, adding no hyphen
  // glyph the way an explicit-hyphen break would not.
  const read = async (width: number) => {
    const result = await page.evaluate(async (w) => {
      document.body.innerHTML = `
        <style>
          #dashes {
            width: ${w}px;
            margin: 0;
            padding: 0;
            border: 0;
            font: 17px/24px Georgia, serif;
            text-align: justify;
          }
        </style>
        <p id="dashes"></p>
      `;
      const p = document.getElementById("dashes")!;
      p.textContent =
        "The unfortunately—nevertheless of it all, quite suddenly — the frog " +
        "king's own incomprehensibly—straightforward well, dug in 1914–1918.";
      const j = window.__justif;
      j.controller?.destroy();
      j.controller = j.justify([p], { observeResize: false });
      await j.controller.ready;
      return {
        segs: p.querySelectorAll(".justif-seg").length,
        lines: window.__justifLines(p).lines.map((l) => l.texts),
      };
    }, width);
    return result;
  };

  for (const width of [170, 210, 260]) {
    const { segs, lines } = await read(width);
    // Guard against the whole test passing against unenhanced browser layout,
    // which breaks dashes on BOTH sides and would satisfy some of the below.
    expect(segs, `${width}px: paragraph was not enhanced`).toBeGreaterThan(3);
    expect(lines.length).toBeGreaterThan(2);

    const texts = lines.map((l) => l.join(" "));
    // A line ends at an UNSPACED dash: a dash with a letter right before it,
    // which this text's standalone spaced dash cannot produce.
    expect
      .soft(texts.some((t) => /\p{L}—$/u.test(t.trimEnd())), `${width}px: ${JSON.stringify(texts)}`)
      .toBe(true);
    for (const [i, line] of lines.entries()) {
      const text = texts[i]!;
      expect.soft(text.trimStart().startsWith("—"), `${width}px opened with a dash: "${text}"`).toBe(false);
      // The fixture's line reader reports a materialized hyphen as its own
      // "-" entry; a dash break must never add one.
      expect.soft(line.includes("-"), `${width}px added a hyphen: "${text}"`).toBe(false);
    }
    // The numeric range never splits.
    expect.soft(texts.some((t) => t.includes("1914–1918"))).toBe(true);
  }
});

/**
 * A `text-transform` run is measured, not skipped. The proof is a control:
 * the same paragraph reached by transform and reached literally must break in
 * the same places, because the measurer is handed SOURCE text and has to
 * return the width of the RENDERED form.
 *
 * The lowercase pair is the reported idiom — `font-variant-caps: small-caps`
 * with `text-transform: lowercase`, the standard way to set an acronym as true
 * small caps — which used to fail the whole paragraph to native.
 */
test("text-transform runs set identically to the same text written literally", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const host = document.createElement("div");
    host.id = "transform-host";
    document.body.append(host);
    const source =
      "Die Strasse war gross und die Gruesse waren heiss, und dieser Satz " +
      "braucht genug Text damit mehrere Zeilen gesetzt werden und es zaehlt.";
    const make = (id: string, text: string, extra = "") => {
      const p = document.createElement("p");
      p.id = id;
      p.setAttribute(
        "style",
        "width: 300px; text-align: justify; font: 17px/1.5 Georgia, serif;" +
          ` hyphens: auto; margin: 0 0 1em; ${extra}`,
      );
      p.textContent = text;
      host.append(p);
      return p;
    };
    const upper = make("tt-upper", source, "text-transform: uppercase;");
    const upperLiteral = make("tt-upper-literal", source.toUpperCase());
    const lower = make("tt-lower", source.toUpperCase(), "text-transform: lowercase;");
    const lowerLiteral = make("tt-lower-literal", source.toLowerCase());

    const controller = window.__justif.justify(
      [upper, upperLiteral, lower, lowerLiteral],
      { hyphenate: window.__justif.hyphenateEnUS } as object,
    );
    await controller.ready;

    /**
     * Line right edges read from SEGMENT ELEMENT rects rather than the
     * fixture's Range-based line reader: WebKit's Range rects are unreliable
     * inside a `text-transform`, and the thing under test must not be
     * measured with an instrument the transform disturbs.
     */
    const shape = (p: HTMLElement) => {
      const cs = getComputedStyle(p);
      const contentRight =
        p.getBoundingClientRect().right -
        parseFloat(cs.paddingRight) -
        parseFloat(cs.borderRightWidth);
      const rows: Array<{ top: number; right: number; text: string }> = [];
      for (const seg of [...host.querySelectorAll<HTMLElement>(`#${p.id} .justif-seg`)]
        .map((s) => ({ r: s.getBoundingClientRect(), t: s.textContent ?? "" }))
        .sort((a, b) => a.r.top - b.r.top || a.r.left - b.r.left)) {
        const last = rows[rows.length - 1];
        if (last !== undefined && seg.r.top - last.top < 10) {
          last.right = Math.max(last.right, seg.r.right);
          last.text += seg.t;
        } else rows.push({ top: seg.r.top, right: seg.r.right, text: seg.t });
      }
      return {
        enhanced: p.hasAttribute("data-justif"),
        // Source text, so both members of a pair compare case-insensitively.
        breaks: rows.map((r) => r.text.trim().toLowerCase()),
        edges: rows.map((r) => +(r.right - contentRight).toFixed(2)),
        text: p.textContent,
      };
    };
    const out = {
      upper: shape(upper),
      upperLiteral: shape(upperLiteral),
      lower: shape(lower),
      lowerLiteral: shape(lowerLiteral),
    };
    controller.destroy();
    host.remove();
    return { ...out, source };
  });

  for (const key of ["upper", "lower"] as const) {
    const transformed = result[key];
    const literal = result[`${key}Literal` as const];
    expect(transformed.enhanced, `${key} enhanced`).toBe(true);
    expect(literal.enhanced).toBe(true);
    expect(transformed.breaks.length).toBeGreaterThan(2);
    // The whole claim: transformed text breaks where the rendered text does.
    expect(transformed.breaks, `${key} breaks`).toEqual(literal.breaks);
    // Every justified line still ends flush against the measure.
    for (const edge of transformed.edges.slice(0, -1)) {
      expect(Math.abs(edge), `${key} line edge ${edge}`).toBeLessThan(1);
    }
  }
  // The enhancement never rewrites the source: the case on the page is the
  // cascade's, and the DOM still holds what the author wrote.
  expect(result.upper.text).toBe(result.source);
});

/**
 * A `text-transform` that maps one source character to SEVERAL rendered ones
 * (`ß`→`SS`) is measured like any other. Widths were never the problem — the
 * probe is handed source text and returns the rendered advance — but the wrap
 * guarantee reads a line's painted end by source offset, and WebKit resolves
 * those against the untransformed glyph count. It reported this very sentence
 * 26px short, and the correction pass spent the difference as word spacing,
 * pushing the line 25.7px PAST the measure.
 *
 * The corrective reads now take element rects wherever a Range would have
 * spanned a whole text node, which is every emitted segment in practice, so
 * source offsets never index a glyph run at all.
 */
test("a length-changing text-transform is measured, not skipped", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const host = document.createElement("div");
    host.id = "transform-length-host";
    document.body.append(host);
    const source =
      "Die Straße war groß und die Grüße waren heiß, und dieser Satz braucht " +
      "genug Text damit mehrere Zeilen gesetzt werden und die Messung zählt.";
    const make = (id: string, text: string, extra = "") => {
      const p = document.createElement("p");
      p.id = id;
      p.setAttribute(
        "style",
        "width: 300px; text-align: justify; font: 17px/1.5 Georgia, serif;" +
          ` hyphens: auto; margin: 0 0 1em; ${extra}`,
      );
      p.textContent = text;
      host.append(p);
      return p;
    };
    const sharp = make("tt-sharp", source, "text-transform: uppercase;");
    // The same RENDERING, written out: ß already spelled SS, no transform.
    const literal = make("tt-literal", source.toUpperCase());
    // A host appended to the body lands past the fold of a fixture this
    // long, where corrections are parked until the reveal observer promotes
    // them — and the edges below are exactly what an uncorrected line gets
    // wrong. Scroll it in before enhancing, as the float fixtures do.
    host.scrollIntoView({ block: "center" });

    const skips: Record<string, string> = {};
    const controller = window.__justif.justify([sharp, literal], {
      hyphenate: window.__justif.hyphenateEnUS,
      onSkip: (el: HTMLElement, reason: string) => (skips[el.id] = reason),
    } as object);
    await controller.ready;

    // Segment ELEMENT rects: a Range-based reader is exactly the instrument
    // this case breaks, so it cannot be the one used to check it.
    const shape = (p: HTMLElement) => {
      const cs = getComputedStyle(p);
      const contentRight =
        p.getBoundingClientRect().right -
        parseFloat(cs.paddingRight) -
        parseFloat(cs.borderRightWidth);
      const rows: Array<{ top: number; right: number; text: string }> = [];
      for (const seg of [...p.querySelectorAll<HTMLElement>(".justif-seg")]
        .map((s) => ({ r: s.getBoundingClientRect(), t: s.textContent ?? "" }))
        .sort((a, b) => a.r.top - b.r.top || a.r.left - b.r.left)) {
        const last = rows[rows.length - 1];
        if (last !== undefined && seg.r.top - last.top < 10) {
          last.right = Math.max(last.right, seg.r.right);
          last.text += seg.t;
        } else rows.push({ top: seg.r.top, right: seg.r.right, text: seg.t });
      }
      return {
        enhanced: p.hasAttribute("data-justif"),
        // ß folded to ss so the transformed source can be compared with the
        // literal spelling at all.
        breaks: rows.map((r) => r.text.trim().toLowerCase().replace(/\u00df/g, "ss")),
        edges: rows.map((r) => +(r.right - contentRight).toFixed(2)),
      };
    };
    const out = {
      skips,
      sharp: shape(sharp),
      literal: shape(literal),
      // Read while enhanced: the source ß must survive in the DOM, with only
      // the RENDERING uppercased.
      liveText: sharp.textContent,
    };
    controller.destroy();
    const restored = sharp.innerHTML;
    host.remove();
    return { ...out, restored, source };
  });

  expect(result.skips).toEqual({});
  expect(result.sharp.enhanced).toBe(true);
  expect(result.sharp.breaks.length).toBeGreaterThan(2);
  // Breaks where the RENDERED text breaks, and lines that end where the
  // literal spelling's do. The regression this guards produced a line 25.7px
  // past the measure in WebKit while breaking in all the right places, so the
  // edges are the assertion that matters.
  expect(result.sharp.breaks).toEqual(result.literal.breaks);
  for (const [i, edge] of result.sharp.edges.entries()) {
    expect(Math.abs(edge - result.literal.edges[i]!), `line ${i}: ${edge}`).toBeLessThan(0.5);
  }
  for (const edge of result.sharp.edges.slice(0, -1)) {
    expect(edge, `line overflows by ${edge}`).toBeLessThan(1);
  }
  // The source keeps its ß; only the rendering is uppercase.
  expect(result.liveText).toBe(result.source);
  expect(result.restored).toBe(result.source);
});

/**
 * The reported shape itself: the transform on an inline DESCENDANT rather than
 * on the paragraph, combined with `font-variant-caps: small-caps`. Lowercasing
 * an acronym so the font can set it as true small caps is the standard way to
 * keep it from shouting, and it used to fail the whole paragraph to native —
 * so a paragraph with one such acronym set with visibly different spacing from
 * its neighbors.
 *
 * Both properties independently force the DOM measurement path, so this also
 * covers them combining on one run.
 */
test("a small-caps acronym lowercased by text-transform is enhanced", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const host = document.createElement("div");
    host.id = "smallcaps-host";
    document.body.append(host);
    const sheet = document.createElement("style");
    sheet.textContent =
      "#smallcaps-host .sc { font-variant-caps: small-caps; text-transform: lowercase; }" +
      "#smallcaps-host .scl { font-variant-caps: small-caps; }";
    document.head.append(sheet);
    const body =
      "This paragraph contains an <span class=sc>LLM</span> abbreviation and " +
      "enough further prose that the justifier has several lines to set against " +
      "a narrow measure, which is where any spacing drift would show itself.";
    const make = (id: string, html: string) => {
      const p = document.createElement("p");
      p.id = id;
      p.setAttribute(
        "style",
        "width: 300px; text-align: justify; font: 17px/1.5 Georgia, serif;" +
          " hyphens: auto; margin: 0 0 1em;",
      );
      p.innerHTML = html;
      host.append(p);
      return p;
    };
    const acronym = make("sc-acronym", body);
    // The SAME rendering reached without a transform: small caps applied to
    // source text that is already lowercase. Whatever the transform costs in
    // measurement accuracy shows up as a difference against this.
    const literal = make(
      "sc-literal",
      body.replace("class=sc>LLM<", "class=scl>llm<"),
    );

    // The serialized baseline, taken from the DOM rather than the source
    // string above, so attribute quoting is the parser's and not the test's.
    const before = acronym.innerHTML;
    const skips: Record<string, string> = {};
    const controller = window.__justif.justify([acronym, literal], {
      hyphenate: window.__justif.hyphenateEnUS,
      onSkip: (el: HTMLElement, reason: string) => (skips[el.id] = reason),
    } as object);
    await controller.ready;

    // Segment ELEMENT rects: WebKit's Range rects are unreliable inside a
    // text-transform, so the fixture's Range-based line reader cannot be the
    // instrument here.
    const edges = (p: HTMLElement) => {
      const cs = getComputedStyle(p);
      const contentRight =
        p.getBoundingClientRect().right -
        parseFloat(cs.paddingRight) -
        parseFloat(cs.borderRightWidth);
      const rows: Array<{ top: number; right: number }> = [];
      for (const r of [...p.querySelectorAll<HTMLElement>(".justif-seg")]
        .map((s) => s.getBoundingClientRect())
        .sort((a, b) => a.top - b.top || a.left - b.left)) {
        const last = rows[rows.length - 1];
        if (last !== undefined && r.top - last.top < 10) last.right = Math.max(last.right, r.right);
        else rows.push({ top: r.top, right: r.right });
      }
      return rows.map((r) => +(r.right - contentRight).toFixed(2));
    };
    const out = {
      skips,
      enhanced: acronym.hasAttribute("data-justif"),
      literalEnhanced: literal.hasAttribute("data-justif"),
      edges: edges(acronym),
      literalEdges: edges(literal),
      // The clone must still carry the class, or the acronym stops rendering
      // as small caps the moment justif takes the paragraph over.
      styledSpans: acronym.querySelectorAll(".sc").length,
      caps: getComputedStyle(acronym.querySelector<HTMLElement>(".sc")!).fontVariantCaps,
      text: acronym.textContent,
    };
    controller.destroy();
    const restored = acronym.innerHTML;
    host.remove();
    sheet.remove();
    return { ...out, restored, before };
  });

  expect(result.skips).toEqual({});
  expect(result.enhanced).toBe(true);
  expect(result.literalEnhanced).toBe(true);
  // The point of the report: reaching small caps through a transform sets the
  // paragraph exactly as writing the lowercase text outright would. Compared
  // line for line rather than against the measure, because this text's first
  // line is legitimately a little short in BOTH paragraphs.
  expect(result.edges.length).toBe(result.literalEdges.length);
  for (const [i, edge] of result.edges.entries()) {
    expect(Math.abs(edge - result.literalEdges[i]!), `line ${i}: ${edge}`).toBeLessThan(0.5);
  }
  // Still small caps, and the DOM still holds the acronym as it was written.
  expect(result.styledSpans).toBeGreaterThan(0);
  expect(result.caps).toBe("small-caps");
  expect(result.text).toContain("LLM");
  expect(result.restored).toBe(result.before);
});

/**
 * Atomic object boxes: inline-level things the model places whole rather than
 * sets — a rendered formula, an inline-block chip, native MathML. The
 * fixture's math paragraphs carry KaTeX's own DOM shape (see fixture.html).
 *
 * Every assertion here is ultimately the same one the rest of the suite makes
 * — the lines reach the measure — because that is what an object gets wrong
 * when its width is modeled wrongly, and what an unwelded junction gets wrong
 * when the engine breaks a line the model did not.
 */
interface ObjectGeometry {
  paragraph: string;
  skipped: string | undefined;
  contentRight: number;
  lines: Array<{
    left: number;
    right: number;
    objects: number;
    segments: number;
    fragmented: boolean;
  }>;
  objects: Array<{ width: number; line: number }>;
}

async function readObjectGeometry(page: Page): Promise<ObjectGeometry[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("#obj-host p")].map((p) => {
      const g = window.__justifObjectLines(p);
      return {
        paragraph: p.id,
        skipped: (window as unknown as { __skips: Record<string, string> }).__skips[p.id],
        contentRight: g.contentRight,
        lines: g.lines,
        objects: g.objects,
      };
    }),
  );
}

async function enhanceObjects(page: Page, options: object = {}): Promise<void> {
  await page.evaluate(async (opts) => {
    const j = window.__justif;
    j.controller?.destroy();
    // These assertions are about CORRECTED geometry, and corrections are
    // parked for a paragraph sitting past the fold until the reveal observer
    // promotes them.
    document.getElementById("obj-host")!.scrollIntoView({ block: "center" });
    const skips: Record<string, string> = {};
    (window as unknown as { __skips: Record<string, string> }).__skips = skips;
    j.controller = j.justify(document.querySelectorAll("#obj-host p"), {
      ...(opts as object),
      onSkip: (p: HTMLElement, reason: string) => {
        skips[p.id] = reason;
      },
    } as object);
    await j.controller.ready;
  }, options);
}

/** Microtypography off, so a line's painted edge IS its measure: what is
 * being tested here is where the objects put the line, not how far a comma
 * hangs past it. The defaults get their own test below. */
const PLAIN = {
  protrusion: false,
  hangingPunctuation: "none",
  expansion: false,
  tracking: false,
};

test("paragraphs with inline objects set flush, objects and all", async ({ page }) => {
  await openFixture(page);
  await enhanceObjects(page, PLAIN);
  const paragraphs = await readObjectGeometry(page);
  expect(paragraphs.map((p) => p.paragraph)).toEqual([
    "p-math",
    "p-mathml",
    "p-split",
    "p-chip",
    "p-wrap",
  ]);
  for (const p of paragraphs) {
    expect(p.skipped, `${p.paragraph} was left native: ${p.skipped}`).toBeUndefined();
    expect(p.lines.length, p.paragraph).toBeGreaterThan(2);
    expect(p.objects.length, p.paragraph).toBeGreaterThan(0);
    for (const [index, line] of p.lines.entries()) {
      // No line justif wrote may be broken again by the engine — the object
      // junctions are the only places inside a line where it could.
      expect
        .soft(line.fragmented, `${p.paragraph} line ${index} was re-broken`)
        .toBe(false);
      if (index === p.lines.length - 1) continue;
      // #p-wrap's object is as wide as the measure (that is what makes its
      // width depend on the white-space it inherits), so the line holding it
      // is full by the object alone and reaches the measure like the rest.
      expect
        .soft(Math.abs(line.right - p.contentRight), `${p.paragraph} line ${index}`)
        .toBeLessThan(0.5);
    }
  }
});

test("objects set flush under the default microtypography too", async ({ page }) => {
  await openFixture(page);
  // Expansion is the one that would reach INTO an object: it renders as
  // font-stretch on the segment, which the object's pinned styling stops at
  // its own boundary. Protrusion and hanging punctuation move the painted
  // edge past the measure by design, so the bound below is one-sided.
  await enhanceObjects(page);
  const paragraphs = await readObjectGeometry(page);
  for (const p of paragraphs) {
    expect(p.skipped, p.paragraph).toBeUndefined();
    for (const [index, line] of p.lines.entries()) {
      if (index === p.lines.length - 1) continue;
      const overhang = line.right - p.contentRight;
      expect.soft(overhang, `${p.paragraph} line ${index} falls short`).toBeGreaterThan(-0.5);
      expect.soft(overhang, `${p.paragraph} line ${index} overhangs`).toBeLessThan(8);
    }
  }
});

test("an object renders at the width the author's own layout gave it", async ({ page }) => {
  await openFixture(page);
  // Native widths first: the model measures these, and the enhancement must
  // not change them. #p-wrap's object is the sharp case — its used width is
  // shrink-to-fit, so the nowrap a segment carries would widen it.
  const before = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("#obj-host .base, #obj-host .chip, #obj-host .wrapbox, #obj-host math")].map(
      (el) => el.getBoundingClientRect().width,
    ),
  );
  await enhanceObjects(page);
  const after = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("#obj-host .base, #obj-host .chip, #obj-host .wrapbox, #obj-host math")].map(
      (el) => el.getBoundingClientRect().width,
    ),
  );
  expect(after.length).toBe(before.length);
  for (const [index, width] of after.entries()) {
    expect(width, `object ${index} changed width under enhancement`).toBeCloseTo(
      before[index]!,
      1,
    );
  }

  // And the pinning that keeps it that way, asserted directly rather than
  // through whatever styling this paragraph's lines happened to need: put
  // every declaration a segment can carry on the segments themselves, and
  // the objects inside them must not move. (Measured without the pinning, a
  // segment's letter-spacing widens a KaTeX formula by ~1.8px.)
  const shielded = await page.evaluate(() => {
    const objects = [...document.querySelectorAll<HTMLElement>("#obj-host .justif-seg")]
      .map((seg) => ({ seg, object: seg.firstElementChild as HTMLElement | null }))
      .filter((entry) => entry.object !== null);
    const widths = objects.map(({ object }) => object!.getBoundingClientRect().width);
    for (const { seg } of objects) {
      seg.style.letterSpacing = "2px";
      seg.style.wordSpacing = "8px";
      seg.style.fontStretch = "125%";
    }
    const after = objects.map(({ object }) => object!.getBoundingClientRect().width);
    for (const { seg } of objects) seg.removeAttribute("style");
    return { widths, after };
  });
  expect(shielded.widths.length).toBeGreaterThan(3);
  for (const [index, width] of shielded.after.entries()) {
    expect(width, `object ${index} moved with its segment's styling`).toBeCloseTo(
      shielded.widths[index]!,
      1,
    );
  }
});

test("an object's late inner font refreshes its rigid width", async ({ page }) => {
  let releaseUnrelated!: () => void;
  const unrelatedGate = new Promise<void>((resolve) => {
    releaseUnrelated = resolve;
  });
  await page.route(/Junicode-Roman\.ttf\?atomic-late$/, async (route) => {
    // Keep the face behind the initial synchronous commit. This reproduces
    // formula renderers whose own stylesheet discovers a font after justif
    // has already measured the inline object in its fallback.
    await new Promise((resolve) => setTimeout(resolve, 600));
    await route.continue();
  });
  await page.route(/Junicode-Roman\.ttf\?atomic-unrelated$/, async (route) => {
    await unrelatedGate;
    await route.continue();
  });
  await openFixture(page);
  let result: {
    readySettled: boolean;
    beforeWidth: number;
    afterWidth: number;
    relayoutsAtCommit: number;
    finalRelayouts: number;
    maxDeviation: number;
    fragmented: boolean;
    lines: number;
    minWordSpacing: number;
  };
  try {
    result = await page.evaluate(async (plain) => {
      const style = document.createElement("style");
      style.textContent = `@font-face {
        font-family: "AtomicLate";
        src: url("/demo/fonts/Junicode-Roman.ttf?atomic-late") format("truetype");
        font-display: swap;
      }`;
      document.head.append(style);
      // This face is loading in the same document but is unrelated to the
      // paragraph. A targeted controller.ready must not widen into the global
      // document.fonts.ready and wait for it.
      const unrelated = new FontFace(
        "UnrelatedAtomicWait",
        'url("/demo/fonts/Junicode-Roman.ttf?atomic-unrelated")',
      );
      document.fonts.add(unrelated);
      void unrelated.load().catch(() => {});

      const p = document.createElement("p");
      p.id = "atomic-late-font";
      p.style.cssText =
        "width:360px;text-align:justify;font:17px/1.45 Georgia,serif;margin:0";
      p.append(
        document.createTextNode(
          "Measured prose before the rendered expression gives the breaker enough material " +
            "to form several complete lines around ",
        ),
      );
      const object = document.createElement("span");
      object.className = "late-font-object";
      object.style.cssText = "display:inline-block;white-space:nowrap";
      const glyphs = document.createElement("span");
      glyphs.style.fontFamily = '"AtomicLate", monospace';
      glyphs.textContent = "mmmmmmmmmmmm";
      object.append(glyphs);
      p.append(
        object,
        document.createTextNode(
          " while more measured prose follows it and fills several additional lines " +
            "so the object's line is not mistaken for a ragged final line.",
        ),
      );
      document.getElementById("host")!.replaceChildren(p);
      p.scrollIntoView({ block: "center" });

      let relayouts = 0;
      const controller = window.__justif.justify(p, {
        ...(plain as object),
        hyphenate: undefined,
        onRelayout: () => relayouts++,
      });
      const initialObject = p.querySelector<HTMLElement>(
        ".justif-seg > .late-font-object",
      )!;
      const beforeWidth = initialObject.getBoundingClientRect().width;
      const relayoutsAtCommit = relayouts;

      const readySettled = await Promise.race([
        controller.ready.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 1_800)),
      ]);
      const renderedObject = p.querySelector<HTMLElement>(
        ".justif-seg > .late-font-object",
      )!;
      const afterWidth = renderedObject.getBoundingClientRect().width;
      const geometry = window.__justifObjectLines(p);
      const wordSpacings = [...p.querySelectorAll<HTMLElement>(".justif-seg")]
        .filter((seg) => seg.firstElementChild === null && /\s/.test(seg.textContent ?? ""))
        .map((seg) => parseFloat(getComputedStyle(seg).wordSpacing))
        .filter(Number.isFinite);
      const maxDeviation = Math.max(
        ...geometry.lines
          .slice(0, -1)
          .map((line) => Math.abs(line.right - geometry.contentRight)),
      );
      const fragmented = geometry.lines.some((line) => line.fragmented);
      const lines = geometry.lines.length;
      const finalRelayouts = relayouts;
      controller.destroy();
      p.remove();
      style.remove();
      return {
        beforeWidth,
        afterWidth,
        readySettled,
        relayoutsAtCommit,
        finalRelayouts,
        maxDeviation,
        fragmented,
        lines,
        minWordSpacing: Math.min(...wordSpacings),
      };
    }, PLAIN);
  } finally {
    releaseUnrelated();
    await page.evaluate(async () => {
      await document.fonts.ready;
      for (const face of document.fonts) {
        if (face.family.replace(/["']/g, "") === "UnrelatedAtomicWait") {
          document.fonts.delete(face);
        }
      }
    });
  }

  expect(result.readySettled).toBe(true);
  expect(Math.abs(result.afterWidth - result.beforeWidth)).toBeGreaterThan(5);
  expect(result.finalRelayouts).toBeGreaterThan(result.relayoutsAtCommit);
  expect(result.lines).toBeGreaterThan(3);
  expect(result.fragmented).toBe(false);
  expect(result.maxDeviation).toBeLessThan(1);
  // The stale-width bug hid the object's growth by forcing roughly -6px of
  // word spacing into nearby prose.
  expect(result.minWordSpacing).toBeGreaterThan(-2);
});

test("rescan() re-reads an atomic object whose descendant CSS resized it", async ({
  page,
}) => {
  await openFixture(page);
  const result = await page.evaluate((plain) => {
    const style = document.createElement("style");
    style.textContent = `
      #atomic-rescan .rescan-object { width: 64px; }
      #atomic-rescan.object-wide .rescan-object { width: 148px; }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "atomic-rescan";
    p.style.cssText =
      "width:360px;text-align:justify;font:17px/1.45 Georgia,serif;margin:0";
    p.innerHTML =
      "The first part of this paragraph supplies measured words before " +
      '<span class="rescan-object" style="display:inline-block">object</span>' +
      " and the remainder supplies enough measured words after it to form several full lines.";
    document.getElementById("host")!.replaceChildren(p);
    p.scrollIntoView({ block: "center" });
    const controller = window.__justif.justify(p, {
      ...(plain as object),
      hyphenate: undefined,
    });
    const width = () =>
      p.querySelector<HTMLElement>(".justif-seg > .rescan-object")!.getBoundingClientRect()
        .width;
    const beforeWidth = width();

    // The class changes only descendant CSS, so the paragraph-level style key
    // remains identical. The live object's new advance is the rescan signal.
    p.classList.add("object-wide");
    const changed = controller.rescan([p]).map((element) => element.id);
    const afterWidth = width();
    const unchanged = controller.rescan([p]).map((element) => element.id);
    const geometry = window.__justifObjectLines(p);
    const maxDeviation = Math.max(
      ...geometry.lines
        .slice(0, -1)
        .map((line) => Math.abs(line.right - geometry.contentRight)),
    );
    controller.destroy();
    p.remove();
    style.remove();
    return {
      beforeWidth,
      afterWidth,
      changed,
      unchanged,
      maxDeviation,
      fragmented: geometry.lines.some((line) => line.fragmented),
    };
  }, PLAIN);

  expect(result.beforeWidth).toBeCloseTo(64, 0);
  expect(result.afterWidth).toBeCloseTo(148, 0);
  expect(result.changed).toEqual(["atomic-rescan"]);
  expect(result.unchanged).toEqual([]);
  expect(result.fragmented).toBe(false);
  expect(result.maxDeviation).toBeLessThan(1);
});

test("an object's line survives every measure it is set at", async ({ page }) => {
  // The junctions on either side of an object are the only break opportunities
  // inside a set line, and no word joiner is strong enough for all of them:
  // Firefox breaks at a native <math> as soon as the cumulative advance
  // reaches the measure, which a hanging mark right after the formula makes
  // exact. Protrusion stays ON here — that is the configuration that puts the
  // junction on the measure — and the sweep is what finds the measures where
  // it lands there.
  await openFixture(page);
  const result = await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "math-junction";
    p.style.cssText = "width:420px;text-align:justify;font:17px/1.5 Georgia,serif;margin:0";
    p.innerHTML =
      "The energy of a body at rest is " +
      '<math xmlns="http://www.w3.org/1998/Math/MathML"><mrow><mi>E</mi><mo>=</mo>' +
      "<mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></mrow></math>" +
      ", a relation that follows from the transformation and holds for every " +
      "inertial observer who cares to measure it carefully in the laboratory " +
      "over many long afternoons.";
    document.getElementById("host")!.replaceChildren(p);
    p.scrollIntoView({ block: "center" });
    const controller = window.__justif.justify(p, { hyphenate: undefined });
    await controller.ready;
    const measures: Array<{ width: number; over: number; short: number; objects: number }> = [];
    for (let width = 300; width <= 420; width += 4) {
      p.style.width = `${width}px`;
      controller.refresh();
      const geometry = window.__justifObjectLines(p);
      const interior = geometry.lines.slice(0, -1);
      measures.push({
        width,
        over: Math.max(...interior.map((line) => line.right - geometry.contentRight)),
        short: Math.min(...interior.map((line) => line.right - geometry.contentRight)),
        objects: geometry.objects.length,
      });
    }
    const enhanced = p.hasAttribute("data-justif");
    controller.destroy();
    p.remove();
    return { measures, enhanced };
  });

  expect(result.enhanced).toBe(true);
  for (const measure of result.measures) {
    // The object is one box at every measure, and every set line ends at the
    // measure — within the hanging mark's own protrusion, and never short of
    // it by the width of a formula that dropped to the next line.
    expect(measure.objects, `objects at ${measure.width}px`).toBe(1);
    expect(measure.over, `overflow at ${measure.width}px`).toBeLessThan(8);
    expect(measure.short, `short line at ${measure.width}px`).toBeGreaterThan(-20);
  }
});

test("a line the engine re-breaks is set from its own widths", async ({ page }) => {
  // An author NBSP measures wider in the DOM than on canvas, so this line's
  // modeled advance lands ~1.4px over its measure and Chromium moves the last
  // segment down — an end margin does not enter its fit decision. The line's
  // painted edge then belongs to the line below it, and correcting to that
  // coordinate is what turns 1.4px into a 42px word space (which is what
  // 0.9.0 does here). Summed widths still describe the line, so it is set from
  // those instead, and the engine takes the tail back.
  await openFixture(page);
  const result = await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "rebroken-line";
    p.style.cssText = "width:245px;word-spacing:2px;font:17px/1.5 Georgia,serif;margin:0";
    p.innerHTML =
      "The reference <em>Fig.\u00A07</em> stays intact while the numbered note " +
      "No.\u202F12 remains together in justified prose across several ordinary lines.";
    document.getElementById("host")!.replaceChildren(p);
    p.scrollIntoView({ block: "center" });
    const controller = window.__justif.justify(p, {
      hyphenate: window.__justif.hyphenateEnUS,
    });
    await controller.ready;
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
    const geometry = window.__justifLines(p);
    const spacings = [...p.querySelectorAll<HTMLElement>(".justif-seg")]
      .filter((seg) => /\s/.test(seg.textContent ?? ""))
      .map((seg) => Math.abs(parseFloat(getComputedStyle(seg).wordSpacing) || 0));
    const out = {
      lines: geometry.lines.length,
      worstDeviation: Math.max(
        ...geometry.lines
          .slice(0, -1)
          .map((line) => Math.abs(line.right - geometry.contentRight)),
      ),
      worstWordSpacing: Math.max(...spacings),
      firstLine: (p.querySelector(".justif-seg")?.textContent ?? "").trim(),
    };
    controller.destroy();
    p.remove();
    return out;
  });

  expect(result.lines).toBeGreaterThan(3);
  // Every set line ends at its measure, and none of them paid for it with a
  // word space several times its natural width.
  expect(result.worstDeviation).toBeLessThan(1.5);
  expect(result.worstWordSpacing).toBeLessThan(20);
});

test("an object resized while its paragraph is layout-skipped is re-priced on reveal", async ({
  page,
}) => {
  // The one path that reaches the correction pass's own object check: while the
  // paragraph is skipped its rects read zero, so the font-load refresh finds
  // nothing to update, and the change is discovered later — by the parked
  // correction, once the viewport observers promote it.
  await openFixture(page);
  const result = await page.evaluate(async (plain) => {
    const spacer = document.createElement("div");
    spacer.id = "skipped-spacer";
    spacer.style.height = "300vh";
    const style = document.createElement("style");
    style.textContent = "#skipped-object .chip { display:inline-block; width:40px }";
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "skipped-object";
    p.style.cssText =
      "content-visibility:auto;contain-intrinsic-size:auto 8em;width:380px;" +
      "text-align:justify;font:17px/1.5 Georgia,serif;margin:0";
    p.innerHTML =
      "Prose before the chip gives the breaker material to work with, then the " +
      '<span class="chip">chip</span> sits in the middle of the paragraph while ' +
      "further prose after it fills out several more complete justified lines.";
    const host = document.getElementById("host")!;
    host.replaceChildren(spacer, p);
    const controller = window.__justif.justify(p, {
      ...(plain as object),
      hyphenate: undefined,
    });
    await controller.ready;
    // Widen the object while the paragraph is (or may be) skipped, then reveal
    // it. Nothing here tells justif; the correction pass has to notice.
    style.textContent = "#skipped-object .chip { display:inline-block; width:120px }";
    p.scrollIntoView({ block: "center" });
    return { controllerHeld: controller.managed.length };
  }, PLAIN);
  await waitForQuiescence(page, "#skipped-object");

  const geometry = await page.evaluate(() => {
    const p = document.getElementById("skipped-object")!;
    const g = window.__justifObjectLines(p);
    const out = {
      objectWidth: g.objects[0]?.width ?? 0,
      worstDeviation: Math.max(
        ...g.lines.slice(0, -1).map((line) => Math.abs(line.right - g.contentRight)),
      ),
      fragmented: g.lines.some((line) => line.fragmented),
    };
    window.__justif.controller?.destroy();
    document.getElementById("skipped-spacer")?.remove();
    p.remove();
    window.scrollTo(0, 0);
    return out;
  });

  expect(result.controllerHeld).toBe(1);
  // The object is rendered at its new width, and the paragraph was re-priced
  // around it rather than having the difference squeezed out of its prose.
  expect(geometry.objectWidth).toBeCloseTo(120, 0);
  expect(geometry.fragmented).toBe(false);
  expect(geometry.worstDeviation).toBeLessThan(1.5);
});

test("unsupported individual transforms do not reject atomic objects", async ({ page }) => {
  await openFixture(page);
  const result = await page.evaluate(() => {
    const p = document.createElement("p");
    p.style.cssText =
      "width:360px;text-align:justify;font:17px/1.5 Georgia,serif;margin:0";
    p.innerHTML =
      "Prose before an " +
      '<span style="display:inline-block">inline object</span> and enough prose ' +
      "after it to make several complete justified lines across the measure.";
    document.getElementById("host")!.replaceChildren(p);

    const getPropertyValue = CSSStyleDeclaration.prototype.getPropertyValue;
    CSSStyleDeclaration.prototype.getPropertyValue = function (property: string) {
      if (property === "scale" || property === "rotate") return "";
      return getPropertyValue.call(this, property);
    };
    try {
      const controller = window.__justif.justify(p, { hyphenate: undefined });
      const out = {
        managed: controller.managed.length,
        objects: p.querySelectorAll(".justif-seg > span").length,
      };
      controller.destroy();
      return out;
    } finally {
      CSSStyleDeclaration.prototype.getPropertyValue = getPropertyValue;
      p.remove();
    }
  });

  expect(result.managed).toBe(1);
  expect(result.objects).toBeGreaterThan(0);
});

test("a transform applied after the scan is never read as an object's width", async ({
  page,
}) => {
  await openFixture(page);
  const result = await page.evaluate((plain) => {
    const style = document.createElement("style");
    // A chip that scales on hover, expressed as a class the test can toggle.
    // readAtomicBox rejects a transformed object outright — the rect a
    // transform scales is not the advance the box takes — so a transform that
    // appears after the scan must not be measured either.
    // Both spellings: the individual `scale` property does NOT appear in
    // computed `transform`, so a check that reads `transform` alone lets it
    // through and models the scaled rect as the object's advance.
    style.textContent = `
      #atomic-transform .chip { display: inline-block; }
      #atomic-transform.scaled .chip { transform: scale(1.6); }
      #atomic-transform.scaled-property .chip { scale: 1.6; }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "atomic-transform";
    p.style.cssText =
      "width:400px;text-align:justify;font:17px/1.5 Georgia,serif;margin:0";
    p.innerHTML =
      "Prose before the chip gives the breaker material to work with, then the " +
      '<span class="chip">chip</span> sits in the middle of the paragraph while ' +
      "further prose after it fills out several more complete justified lines.";
    document.getElementById("host")!.replaceChildren(p);
    p.scrollIntoView({ block: "center" });
    const controller = window.__justif.justify(p, {
      ...(plain as object),
      hyphenate: undefined,
    });
    const read = () => {
      const geometry = window.__justifObjectLines(p);
      return {
        lines: geometry.lines.length,
        maxDeviation: Math.max(
          ...geometry.lines
            .slice(0, -1)
            .map((line) => Math.abs(line.right - geometry.contentRight)),
        ),
      };
    };
    const before = read();
    const scaled: Record<string, ReturnType<typeof read>> = {};
    for (const spelling of ["scaled", "scaled-property"]) {
      p.classList.add(spelling);
      controller.refresh();
      scaled[spelling] = read();
      p.classList.remove(spelling);
      controller.refresh();
    }
    const unscaled = read();
    controller.destroy();
    p.remove();
    style.remove();
    return { before, scaled, unscaled };
  }, PLAIN);

  expect(result.before.lines).toBeGreaterThan(2);
  expect(result.before.maxDeviation).toBeLessThan(1);
  // The scaled rect is 60% wider than the advance. Modeling it left the
  // object's line ~19px short of the measure (~22px via `scale`).
  for (const [spelling, scaled] of Object.entries(result.scaled)) {
    expect(scaled.lines, spelling).toBe(result.before.lines);
    expect(scaled.maxDeviation, spelling).toBeLessThan(1);
  }
  expect(result.unscaled.maxDeviation).toBeLessThan(1);
});

test("a paragraph-ending line beside an object keeps its natural spacing", async ({
  page,
}) => {
  // Object lines are set a sliver tight so the engine cannot break at the
  // object's junctions. A ragged ending needs none of that — nothing on it is
  // near the measure — and it is outside the correction window that would give
  // the slack back, so tightening it once is tightening it for good: measured,
  // a closing line whose only space sat beside the object rendered that space
  // 1.5px narrow, against 0 for the same line without an object.
  await openFixture(page);
  const result = await page.evaluate(() => {
    const build = (id: string, tail: string) => {
      const p = document.createElement("p");
      p.id = id;
      p.style.cssText =
        "width:360px;text-align:justify;font:17px/1.5 Georgia,serif;margin:0 0 1em";
      p.innerHTML =
        "This paragraph is written so that its closing line carries a single " +
        "space and one object, which puts every bit of a line-wide tightening " +
        `on that space: the ${tail}.`;
      return p;
    };
    const host = document.getElementById("host")!;
    const object = build("tail-object", '<span style="display:inline-block">chip</span>');
    const plain = build("tail-plain", "chip");
    host.replaceChildren(object, plain);
    object.scrollIntoView({ block: "center" });
    const controller = window.__justif.justify([object, plain], { hyphenate: undefined });
    const tailSpacing = (p: HTMLElement) => {
      const segs = [...p.querySelectorAll<HTMLElement>(".justif-seg")];
      const lastTop = Math.max(...segs.map((seg) => seg.getBoundingClientRect().top));
      return segs
        .filter((seg) => Math.abs(seg.getBoundingClientRect().top - lastTop) < 4)
        .filter((seg) => /\s/.test(seg.textContent ?? ""))
        .map((seg) => parseFloat(getComputedStyle(seg).wordSpacing) || 0);
    };
    const out = { object: tailSpacing(object), plain: tailSpacing(plain) };
    controller.destroy();
    host.replaceChildren();
    return out;
  });

  expect(result.object.length).toBeGreaterThan(0);
  expect(Math.min(...result.object)).toBeGreaterThan(-0.5);
  expect(Math.min(...result.object)).toBeCloseTo(Math.min(...result.plain), 1);
});

test("an out-of-flow subtree keeps its accessible content and takes no advance", async ({
  page,
}) => {
  await openFixture(page);
  await enhanceObjects(page);
  const result = await page.evaluate(() => {
    const p = document.getElementById("p-math")!;
    const mathml = p.querySelector(".katex-mathml math");
    const wrapper = p.querySelector(".katex-mathml");
    return {
      mathml: mathml !== null,
      mathmlText: mathml?.textContent ?? "",
      // The segment carrying it contributes nothing to any line.
      wrapperSegmentWidth:
        wrapper?.closest(".justif-seg")?.getBoundingClientRect().width ?? -1,
      objects: p.querySelectorAll(".justif-seg > .base").length,
    };
  });
  expect(result.mathml).toBe(true);
  expect(result.mathmlText).toContain("x");
  expect(result.wrapperSegmentWidth).toBeCloseTo(0, 1);
  expect(result.objects).toBe(2);
});

test("object junctions copy without the joiners that hold them together", async ({ page }) => {
  await openFixture(page);
  await enhanceObjects(page);
  const result = await page.evaluate(() => {
    const p = document.getElementById("p-chip")!;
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
    selection.removeAllRanges();
    return {
      rendered: p.textContent ?? "",
      copied: event.clipboardData!.getData("text/plain"),
    };
  });
  // The joiners are in the DOM (they are what forbids the engine's own break
  // beside an object) and out of the clipboard.
  expect(result.rendered).toContain("⁠");
  expect(result.copied).not.toContain("⁠");
  expect(result.copied).toContain("Inline chips such as alpha and beta");
});

test("destroy() restores object paragraphs byte-identically", async ({ page }) => {
  await openFixture(page);
  const before = await page.evaluate(() =>
    [...document.querySelectorAll("#obj-host p")].map((p) => p.outerHTML),
  );
  await enhanceObjects(page);
  const after = await page.evaluate(() => {
    window.__justif.controller!.destroy();
    return [...document.querySelectorAll("#obj-host p")].map((p) => p.outerHTML);
  });
  expect(after).toEqual(before);
});

/**
 * Content a clone cannot reproduce keeps the paragraph native, exactly as it
 * did before objects were placeable at all: an inline-block wrapper is not a
 * licence to clone a canvas's bitmap or a control's value away.
 */
test("an object wrapping uncloneable content leaves the paragraph native", async ({ page }) => {
  await openFixture(page);
  const skips = await page.evaluate(async () => {
    const host = document.createElement("div");
    host.id = "uncloneable-host";
    host.innerHTML =
      '<p id="p-canvas" style="width:300px;text-align:justify;font:17px/1.5 Georgia,serif">' +
      "A paragraph whose object holds a canvas " +
      '<span style="display:inline-block"><canvas width="40" height="12"></canvas></span> ' +
      "must stay with the engine, since the clone would carry an empty one, and " +
      "there is enough text here to make several lines of it.</p>";
    document.body.append(host);
    const reasons: Record<string, string> = {};
    const controller = window.__justif.justify(document.querySelectorAll("#uncloneable-host p"), {
      onSkip: (p: HTMLElement, reason: string) => {
        reasons[p.id] = reason;
      },
    } as object);
    await controller.ready;
    const segments = document.querySelectorAll("#uncloneable-host .justif-seg").length;
    controller.destroy();
    return { reasons, segments };
  });
  expect(skips.segments).toBe(0);
  expect(skips.reasons["p-canvas"]).toContain("clone would not reproduce");
});

/**
 * An object at a line's own edge. The word joiners that hold an object to its
 * neighbors mid-line must NOT be written there: the joint outside the segment
 * is the break the next line begins at, and a joiner in front of it forbids
 * exactly that break. The object here is wide enough that it cannot share a
 * line with the text before it, so it both starts a line and ends one.
 */
test("an object at a line edge keeps the break the line needs", async ({ page }) => {
  await openFixture(page);
  const result = await page.evaluate(async () => {
    const host = document.createElement("div");
    host.id = "edge-object-host";
    document.body.append(host);
    const p = document.createElement("p");
    p.id = "p-edge";
    p.setAttribute(
      "style",
      "width: 300px; text-align: justify; font: 17px/1.5 Georgia, serif; margin: 0;",
    );
    p.innerHTML =
      "A paragraph whose object is far too wide to share a line with the words " +
      'before it: <span style="display:inline-block;width:280px;background:#eef">' +
      "wide</span> and then enough words after it to set several more lines of " +
      "ordinary prose against the same measure.";
    host.append(p);
    host.scrollIntoView({ block: "center" });
    const skips: Record<string, string> = {};
    const controller = window.__justif.justify([p], {
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
      tracking: false,
      onSkip: (el: HTMLElement, reason: string) => (skips[el.id] = reason),
    } as object);
    await controller.ready;
    const g = window.__justifObjectLines(p);
    const cs = getComputedStyle(p);
    const contentLeft = p.getBoundingClientRect().left + parseFloat(cs.paddingLeft);
    const object = g.objects[0]!;
    const out = {
      skips,
      lines: g.lines.map((l) => ({
        short: +(g.contentRight - l.right).toFixed(2),
        startsAtMargin: Math.abs(l.left - contentLeft) < 1,
      })),
      objectLine: object.line,
      objectAlone: g.lines[object.line]!.segments === 1,
      fragmented: g.lines.some((l) => l.fragmented),
      // The object's line must still be reachable from both sides: the line
      // before it ends, and the line after it starts, at real breaks.
      lineCount: g.lines.length,
    };
    controller.destroy();
    host.remove();
    return out;
  });
  expect(result.skips).toEqual({});
  expect(result.lineCount).toBeGreaterThan(3);
  expect(result.fragmented).toBe(false);
  // The object could not fit beside the opening words, so it holds a line of
  // its own — one that starts at the margin like any other.
  expect(result.objectAlone).toBe(true);
  expect(result.lines[result.objectLine]!.startsAtMargin).toBe(true);
  // Every line but the object's own (which is as long as the object) and the
  // paragraph's last reaches the measure.
  for (const [index, line] of result.lines.entries()) {
    if (index === result.objectLine || index === result.lines.length - 1) continue;
    expect.soft(Math.abs(line.short), `line ${index}`).toBeLessThan(0.5);
  }
});

/**
 * The welds themselves, put under the load they exist for. Everything else
 * about an object's line keeps it at or under the measure, so squeeze the
 * measure out from under a finished paragraph instead: every line is then
 * overfull, and the engine will take any break it can find. The only ones on
 * offer inside a line are an object's two junctions, and a line that loses
 * its tail to one of them is the whole failure mode — a formula stranded on
 * a line of its own with a half-empty line above it.
 *
 * Read synchronously, before the resize observer re-lays the paragraph out:
 * what is being tested is what the ENGINE does with the DOM justif wrote.
 *
 * Native `<math>` is excluded, and only in the sense that it is not asserted
 * about: measured, Firefox breaks at a MathML boundary as soon as the line
 * does not fit, whatever forbids the break there. That is the engine's own
 * last resort, and what keeps it from firing is the wrap spare a corrected
 * object line retains rather than the joiners. Every renderer that produces
 * inline-blocks — KaTeX's `.base`, MathJax's container — is covered here.
 */
test("an overfull line never breaks at an object's junctions", async ({ page }) => {
  await openFixture(page);
  const result = await page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    document.getElementById("obj-host")!.scrollIntoView({ block: "center" });
    const controller = window.__justif.justify(
      document.querySelectorAll("#obj-host p"),
      { protrusion: false, hangingPunctuation: "none", expansion: false } as object,
    );
    await controller.ready;
    const host = document.getElementById("obj-host")!;
    const paragraphs = [...document.querySelectorAll<HTMLElement>("#obj-host p")].filter(
      (p) => p.id !== "p-mathml",
    );
    const fragmented = (p: HTMLElement) =>
      window.__justifObjectLines(p).lines.filter((l) => l.fragmented).length;
    const before = paragraphs.map(fragmented);
    // Narrower by more than any slack a line carries (the wrap spare is a
    // quarter pixel), and read back in the same task: the observer's
    // re-layout runs on a later frame.
    host.style.width = "438px";
    const squeezed = paragraphs.map(fragmented);
    host.style.width = "";
    controller.destroy();
    return { before, squeezed, ids: paragraphs.map((p) => p.id) };
  });
  expect(result.ids.length).toBe(4);
  // The lines overflow (they have nowhere legal to break) rather than
  // fragmenting at an object.
  expect(result.before).toEqual([0, 0, 0, 0]);
  for (const [index, id] of result.ids.entries()) {
    expect(result.squeezed[index], `${id} fragmented at an object junction`).toBe(0);
  }
});

/**
 * A formula wider than the measure has to WRAP, at the boundaries between the
 * pieces its renderer split it into — which is where TeX breaks a long
 * relation too, and what the engine does with it natively.
 *
 * The joint at such a break is the one place in the enhanced DOM that has to
 * be a real space: measured, Firefox honors no zero-width opportunity between
 * two adjacent objects (not the generated ZWSP every other joint uses, not a
 * real one), so the formula ran 191px past the measure there. The space is
 * written flat, so it costs no advance, and stripped from copies, so the
 * formula's own text is unchanged by having wrapped.
 */
test("a formula too wide for the measure wraps between its own pieces", async ({ page }) => {
  await openFixture(page);
  const result = await page.evaluate(async () => {
    document.getElementById("obj-host")!.scrollIntoView({ block: "center" });
    const controller = window.__justif.justify(document.querySelectorAll("#obj-host p"), {
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
      tracking: false,
    } as object);
    await controller.ready;
    const p = document.getElementById("p-split")!;
    const g = window.__justifObjectLines(p);
    // Which line each piece of the formula landed on.
    const pieceLines = g.objects.map((o) => o.line);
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
    selection.removeAllRanges();
    const out = {
      pieces: g.objects.length,
      distinctLines: new Set(pieceLines).size,
      fragmented: g.lines.some((l) => l.fragmented),
      shortfalls: g.lines
        .slice(0, -1)
        .map((l) => +(g.contentRight - l.right).toFixed(2)),
      copied: event.clipboardData!.getData("text/plain"),
      // The joint is written without an advance of its own.
      jointWidth: [...p.querySelectorAll(".justif-joint-void")].map(
        (j) => j.getBoundingClientRect().width,
      ),
    };
    controller.destroy();
    return out;
  });
  expect(result.pieces).toBe(4);
  // The formula spans more than one line, and no line the model wrote was
  // re-broken by the engine.
  expect(result.distinctLines).toBeGreaterThan(1);
  expect(result.fragmented).toBe(false);
  for (const [index, short] of result.shortfalls.entries()) {
    expect.soft(Math.abs(short), `line ${index}`).toBeLessThan(0.5);
  }
  expect(result.jointWidth.length).toBeGreaterThan(0);
  for (const width of result.jointWidth) expect(width).toBeCloseTo(0, 1);
  // Copied, the formula reads exactly as its author wrote it: the wrap left
  // nothing behind in the text. (The fixture spaces its pieces with author
  // NBSPs, which the cleanup preserves — normalized here so the assertion is
  // about the joint and not about them.)
  expect(result.copied.replace(/\u00A0/g, " ")).toContain("a + b = c + d = e + f = g + h");
});
