import { expect, test } from "@playwright/test";
import { openFixture, waitForQuiescence } from "./helpers/fixture.js";

/**
 * Paragraphs with hard line breaks: the native structure a `<br>` keeps, how
 * each segment between breaks is set, and re-layout that must not lose a
 * break.
 */

test.beforeEach(async ({ page }) => {
  await openFixture(page);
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
