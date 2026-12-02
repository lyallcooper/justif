import { expect, test } from "@playwright/test";
import { enhance, openFixture } from "./helpers/fixture.js";

/**
 * Hyphens and dash breaks: where a rendered hyphen sits, which breaks an author
 * licenses or forbids, and how hyphens stay out of the text that find-in-page
 * and assistive technology read.
 */

test.beforeEach(async ({ page }) => {
  await openFixture(page);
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
    expect(applied, `${label}: licence live before enhancement`).toBe(Object.values(licence)[0]);
    await enhance(page, { hyphenate: true });
    const lines = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("#host p")].flatMap((p) =>
        window.__justifLines(p).lines.map((l) => l.texts),
      ),
    );
    expect(
      lines.some((texts) => texts.includes("-")),
      `${label}: hyphenated`,
    ).toBe(true);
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
      throw new Error(
        `failed to reconstruct hyphenated word from fragment "${head}" (got "${word}")`,
      );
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
      .soft(
        texts.some((t) => /\p{L}—$/u.test(t.trimEnd())),
        `${width}px: ${JSON.stringify(texts)}`,
      )
      .toBe(true);
    for (const [i, line] of lines.entries()) {
      const text = texts[i]!;
      expect
        .soft(text.trimStart().startsWith("—"), `${width}px opened with a dash: "${text}"`)
        .toBe(false);
      // The fixture's line reader reports a materialized hyphen as its own
      // "-" entry; a dash break must never add one.
      expect.soft(line.includes("-"), `${width}px added a hyphen: "${text}"`).toBe(false);
    }
    // The numeric range never splits.
    expect.soft(texts.some((t) => t.includes("1914–1918"))).toBe(true);
  }
});
