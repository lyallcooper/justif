import { expect, test } from "@playwright/test";
import { enhance, openFixture } from "./helpers/fixture.js";
import { readGeometry } from "./helpers/geometry.js";

/**
 * Protrusion and hanging punctuation: the protrusion measured from each font,
 * the hanging policies and character sets, and how a hang meets one-line
 * paragraphs and the author's own text-indent.
 */

test.beforeEach(async ({ page }) => {
  await openFixture(page);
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
