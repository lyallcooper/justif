import { expect, type Page, test } from "@playwright/test";

/**
 * Measurement fidelity: properties that change what the browser renders for a
 * run, and so must change what justif measures for it. A width the model gets
 * wrong surfaces as a correction pass squeezing word spaces until the line
 * fits, so the checks here read the word-spacing the enhancement emitted as
 * well as the lines it produced.
 */

// `window.__justif` and the fixture's line readers are typed by the global
// declaration in justif.spec.ts.

async function openFixture(page: Page): Promise<void> {
  await page.goto("/test-e2e/fixture.html");
  await page.waitForFunction(() => window.__ready === true);
}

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
    await spacingOf(page, `${KERNED_FACE};text-rendering:auto;font-variant-numeric:oldstyle-nums`, KERNED),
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
