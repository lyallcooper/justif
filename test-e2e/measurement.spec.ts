import { expect, type Page, test } from "@playwright/test";
import { openFixture } from "./helpers/fixture.js";

/**
 * Measurement fidelity: properties that change what the browser renders for a
 * run, and so must change what justif measures for it. A width the model gets
 * wrong surfaces as a correction pass squeezing word spaces until the line
 * fits, so the checks here read the word-spacing the enhancement emitted as
 * well as the lines it produced.
 */

// `window.__justif` and the fixture's line readers are typed by the global
// declaration in helpers/fixture.ts.

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

const PROSE =
  "In olden times when wishing still helped one, there lived a king whose " +
  "daughters were all beautiful; and the youngest was so beautiful that the sun " +
  "itself, which has seen so much, was astonished whenever it shone in her face. " +
  "Close by the king's castle lay a great dark forest, and under an old lime-tree " +
  "in the forest was a well, and when the day was very warm, the king's child " +
  "went out into the forest and sat down by the side of the cool fountain.";

interface SpacingReport {
  enhanced: boolean;
  nativeLines: number;
  lines: number;
  /** Rendered advance of one word space in the paragraph's own styling. */
  space: number;
  /** Most negative word-spacing any emitted segment carries. */
  minWordSpacing: number;
  /** Worst distance of a non-final line's right edge from the measure. */
  worstFlush: number;
}

/**
 * Enhance one paragraph styled by `css` (and with `html` as its content) and
 * report the spacing it came out with. Protrusion and hanging are off so that
 * every non-final line should end exactly at the measure.
 */
async function spacingOf(
  page: Page,
  css: string,
  html = PROSE,
  options: { hyphenate?: boolean; expansion?: boolean; protrusion?: boolean } = {},
): Promise<SpacingReport> {
  return page.evaluate(
    async ([css, html, options]) => {
      await document.fonts.load('16px "Junicode"');
      const host = document.getElementById("host")!;
      const p = document.createElement("p");
      p.setAttribute("style", `width:340px;${css}`);
      p.innerHTML = html;
      host.replaceChildren(p);
      const nativeLines = window.__justifLines(p).lines.length;
      const probe = document.createElement("span");
      probe.style.whiteSpace = "pre";
      probe.textContent = "n n";
      p.append(probe);
      const spaced = probe.getBoundingClientRect().width;
      probe.textContent = "nn";
      const space = spaced - probe.getBoundingClientRect().width;
      probe.remove();
      const ctl = window.__justif.justify(p, {
        hyphenate: options.hyphenate === true ? window.__justif.hyphenateEnUS : undefined,
        protrusion: options.protrusion === true,
        hangingPunctuation: "none",
        expansion: options.expansion === true ? undefined : false,
        tracking: false,
      });
      await ctl.ready;
      const g = window.__justifLines(p);
      const spacings = [...p.querySelectorAll<HTMLElement>(".justif-seg")]
        .filter((seg) => /\s/.test(seg.textContent ?? ""))
        .map((seg) => parseFloat(getComputedStyle(seg).wordSpacing))
        .filter(Number.isFinite);
      const report = {
        enhanced: p.hasAttribute("data-justif"),
        nativeLines,
        lines: g.lines.length,
        space,
        minWordSpacing: Math.min(0, ...spacings),
        worstFlush: Math.max(
          0,
          ...g.lines.slice(0, -1).map((line) => Math.abs(g.contentRight - line.right)),
        ),
      };
      ctl.destroy();
      p.remove();
      return report;
    },
    [css, html, options] as const,
  );
}

/** Spaces may shrink by a third of their width under the default spacing. */
const SHRINK = 1 / 3;

function expectHonestSpacing(report: SpacingReport, label: string, flush = true): void {
  expect(report.enhanced, `${label}: enhanced`).toBe(true);
  if (flush) expect(report.worstFlush, `${label}: lines reach the measure`).toBeLessThan(1);
  expect(
    report.minWordSpacing,
    `${label}: word spaces shrink no further than the configured shrink`,
  ).toBeGreaterThanOrEqual(-SHRINK * report.space - 0.25);
  expect(report.lines, `${label}: line count close to native`).toBeGreaterThanOrEqual(
    report.nativeLines - 1,
  );
}

/** Prose dense in pairs a Garalde kerns hard. */
const KERNED =
  "AVATAR WAVES. To Ty Yo Va We Wa Ta Te LT AT AY AV Ay Av Aw. Yet Vivian " +
  "watched the Toyota vans wave away; Tawny Yaks, Woven Tapestry, Average " +
  "Values, Every Year. P.A. Taylor, V.A. Wyatt, F.W. Yeats, L.T. Ayers, and " +
  "T.Y. Waverly wrote of AWAY TEAMS, YAWNING VALLEYS and WAYWARD TRAVELLERS.";

const KERNED_FACE = 'font:17px/1.45 "Junicode", Georgia, serif;margin:0';

for (const kerning of ["none", "normal"]) {
  test(`font-kerning: ${kerning} is measured as the browser renders it`, async ({ page }) => {
    expectHonestSpacing(
      await spacingOf(page, `${KERNED_FACE};font-kerning:${kerning}`, KERNED),
      `font-kerning: ${kerning}`,
    );
  });
}

test("an unkerned run inside kerned prose is measured unkerned", async ({ page }) => {
  const face = KERNED_FACE;
  expectHonestSpacing(
    await spacingOf(
      page,
      face,
      `Kerned words come first. <em style="font-kerning:none">${KERNED}</em> Then kerned again.`,
    ),
    "unkerned run",
  );
});

test("DOM probes take a run's kerning, not the page's", async ({ page }) => {
  const face = KERNED_FACE;
  await page.evaluate(() => {
    document.body.style.fontKerning = "none";
  });
  expectHonestSpacing(
    await spacingOf(page, `${face};font-kerning:normal;font-variant-numeric:oldstyle-nums`, KERNED),
    "probed paragraph under an unkerned page",
  );
});

test("DOM probes ignore page styles that do not reach a run's width", async ({ page }) => {
  // A page-level indent (and hanging punctuation, where the engine has it)
  // applies to the first line of every block, which a probe is; neither
  // touches the advance of a run inside a paragraph that resets them.
  await page.evaluate(() => {
    document.body.style.textIndent = "40px";
    document.body.style.setProperty("hanging-punctuation", "first allow-end last");
  });
  expectHonestSpacing(
    await spacingOf(
      page,
      "font:17px/1.45 Georgia, serif;margin:0;text-indent:0;hanging-punctuation:none;" +
        "font-variant-numeric:oldstyle-nums",
      `“${PROSE}”`,
    ),
    "probed paragraph under an indented page",
  );
});

test("text-rendering: optimizeSpeed is measured as the browser renders it", async ({ page }) => {
  // Both engines drop kerning (and WebKit ligatures) under optimizeSpeed.
  expectHonestSpacing(
    await spacingOf(page, `${KERNED_FACE};text-rendering:optimizeSpeed`, KERNED),
    "text-rendering: optimizeSpeed",
  );
});

test("DOM probes take a run's text-rendering, not the page's", async ({ page }) => {
  await page.evaluate(() => {
    document.body.style.textRendering = "optimizeSpeed";
  });
  expectHonestSpacing(
    await spacingOf(
      page,
      `${KERNED_FACE};text-rendering:auto;font-variant-numeric:oldstyle-nums`,
      KERNED,
    ),
    "probed paragraph under an optimizeSpeed page",
  );
});

test("font-size-adjust is measured at the size the browser renders", async ({ page }) => {
  for (const adjust of ["0.55", "0.7"]) {
    const report = await spacingOf(
      page,
      `font:17px/1.45 Georgia, serif;font-size-adjust:${adjust};margin:0`,
    );
    expectHonestSpacing(report, `font-size-adjust: ${adjust}`);
  }
});

test("font-size-adjust agrees across hyphens, expansion and protrusion", async ({ page }) => {
  // Junicode has a wdth axis, so expansion is calibrated (through a probe that
  // must carry the adjustment too), and hyphenation brings in the hyphen's
  // own measured width.
  const css = 'font:17px/1.45 "Junicode", Georgia, serif;font-size-adjust:0.6;margin:0';
  expectHonestSpacing(
    await spacingOf(page, css, PROSE, { hyphenate: true, expansion: true }),
    "hyphenated and expanded",
  );
  // With protrusion the line edges deliberately leave the measure, so only
  // the spacing is checked.
  expectHonestSpacing(
    await spacingOf(page, css, PROSE, { hyphenate: true, protrusion: true }),
    "protruded",
    false,
  );
  // An adjusted run inside an unadjusted paragraph.
  const mixed = PROSE.replace(
    "the youngest was so beautiful that the sun itself",
    '<em style="font-size-adjust:0.7">the youngest was so beautiful that the sun itself</em>',
  );
  expectHonestSpacing(
    await spacingOf(page, "font:17px/1.45 Georgia, serif;margin:0", mixed),
    "adjusted run",
  );
  // `from-font` computes to the primary face's own aspect.
  expectHonestSpacing(
    await spacingOf(page, "font:17px/1.45 Georgia, serif;font-size-adjust:from-font;margin:0"),
    "from-font",
  );
});

test("spacing a computed length cannot express is declined, not misread", async ({ page }) => {
  // Percentages survive into the computed value (CSS Text 4), so they cannot
  // be read as pixels, and engines have not always agreed on their basis.
  const results = await page.evaluate(async (prose) => {
    const host = document.getElementById("host")!;
    const cases = [
      ["word-spacing: 50%", "word-spacing:50%", ""],
      ["letter-spacing: 5%", "letter-spacing:5%", ""],
      ["letter-spacing: calc()", "letter-spacing:calc(2% + 0.5px)", ""],
      ["a run's word-spacing: 50%", "", "word-spacing:50%"],
      ["em lengths", "word-spacing:0.2em;letter-spacing:0.01em", "letter-spacing:0.02em"],
    ] as const;
    const out: Array<{ label: string; enhanced: boolean; reason: string | null }> = [];
    for (const [label, css, runCss] of cases) {
      const p = document.createElement("p");
      p.setAttribute("style", `width:340px;font:17px/1.45 Georgia, serif;margin:0;${css}`);
      p.innerHTML = prose.replace(
        "the youngest was so beautiful",
        `<em style="${runCss}">the youngest was so beautiful</em>`,
      );
      host.replaceChildren(p);
      let reason: string | null = null;
      const ctl = window.__justif.justify(p, {
        onSkip: (_p: HTMLElement, why: string) => {
          reason = why;
        },
      });
      await ctl.ready;
      out.push({ label, enhanced: p.hasAttribute("data-justif"), reason });
      ctl.destroy();
      p.remove();
    }
    return out;
  }, PROSE);
  for (const { label, enhanced, reason } of results) {
    if (label === "em lengths") {
      expect(enhanced, `${label}: still enhanced`).toBe(true);
      continue;
    }
    expect(enhanced, `${label}: declined`).toBe(false);
    expect(reason, `${label}: reason`).toMatch(/(word|letter)-spacing: .*%/);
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
  expect(r.measured, "measured a font-variant the canvas does not shape").toBe(r.canvasShapesCaps);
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
test("text-transform runs set identically to the same text written literally", async ({ page }) => {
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

    const controller = window.__justif.justify([upper, upperLiteral, lower, lowerLiteral], {
      hyphenate: window.__justif.hyphenateEnUS,
    } as object);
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
        breaks: rows.map((r) =>
          r.text
            .trim()
            .toLowerCase()
            .replace(/\u00df/g, "ss"),
        ),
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
    const literal = make("sc-literal", body.replace("class=sc>LLM<", "class=scl>llm<"));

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
