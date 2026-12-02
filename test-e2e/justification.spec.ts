import { expect, test } from "@playwright/test";
import { enhance, openFixture, waitForQuiescence } from "./helpers/fixture.js";
import { readGeometry } from "./helpers/geometry.js";

/**
 * What justification itself produces: segments the browser cannot re-wrap,
 * lines that end at the measure, an indented first line, and how a paragraph's
 * last line, or its only line, is set.
 */

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

test("enhances paragraphs into inline nowrap segments", async ({ page }) => {
  await enhance(page, { hyphenate: true });
  const segs = await page.locator(".justif-seg").count();
  expect(segs).toBeGreaterThan(10);
  // Inline flow: no block-level wrappers inside the paragraphs.
  const blocks = await page.evaluate(
    () =>
      [...document.querySelectorAll("#host p .justif-seg")].filter(
        (el) => getComputedStyle(el).display !== "inline",
      ).length,
  );
  expect(blocks).toBe(0);
});

test("justified lines end flush within 0.5px (no protrusion/expansion)", async ({ page }) => {
  await enhance(page, {
    hyphenate: true,
    protrusion: false,
    hangingPunctuation: "none",
    expansion: false,
  });
  const paragraphs = await readGeometry(page);
  expect(paragraphs.length).toBe(2);
  for (const para of paragraphs) {
    expect(para.lines.length).toBeGreaterThan(3);
    for (const line of para.lines) {
      if (line.last) continue;
      expect
        .soft(
          Math.abs(line.right - para.contentRight),
          `${para.paragraph}: "${line.text.slice(0, 40)}"`,
        )
        .toBeLessThan(0.5);
    }
  }
});

test("lastLineMinWidth: 1 justifies paragraph endings flush (rectangular paragraphs)", async ({
  page,
}) => {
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
        .soft(
          Math.abs(line.right - para.contentRight),
          `${para.paragraph}: "${line.text.slice(0, 40)}"`,
        )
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
    Object.assign(window, {
      __singleLineCase: { wrapper, p, controller, before, relayouts: () => relayouts },
    });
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
    const c = (window as unknown as { __singleLineCase: { wrapper: HTMLElement } })
      .__singleLineCase;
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
    const c = (window as unknown as { __singleLineCase: { wrapper: HTMLElement } })
      .__singleLineCase;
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

test("lastLineMinWidth never renders a shorter ending than OFF (real-text sweep)", async ({
  page,
}) => {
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
    {
      name: "positive indent",
      style: "width:416px; text-indent: 2em; font-family: Georgia, serif",
      delta: 32,
    },
    // The classic hanging-indent idiom — padding-left gives the negative
    // indent room to start left of the other lines' edge.
    {
      name: "hanging indent",
      style: "width:416px; text-indent: -24px; padding-left: 24px; font-family: Georgia, serif",
      delta: -24,
    },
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
        .soft(
          Math.abs(line.right - g.contentRight),
          `${c.name}: line ${i} "${line.texts.slice(0, 5).join(" ")}"`,
        )
        .toBeLessThan(1.5);
    }
  }
});
