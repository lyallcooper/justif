import { expect, type Page, test } from "@playwright/test";
import { kinsokuNotAtLineEnd, kinsokuNotAtLineStart } from "../src/core/cjk.js";
import { enhance, openFixture, waitForQuiescence } from "./helpers/fixture.js";

/**
 * Scripts other than left-to-right Latin: Japanese, broken with kinsoku rules,
 * and pure right-to-left paragraphs. Mixed-direction paragraphs stay native.
 */

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

test("Japanese: multiple flush lines, bare zero-width joints, space-free copies", async ({
  page,
}) => {
  const r = await page.evaluate(async () => {
    const p = document.getElementById("pja")!;
    const original = p.textContent!;
    const ctl = window.__justif.justify(p, {
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
    });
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
    const ctl = window.__justif.justify(p, {
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
    });
    await ctl.ready;
    return window.__justifLines(p).lines.map((l) => l.texts.join(""));
  });
  expect(lines.length).toBeGreaterThan(3);
  const notStart = new Set(kinsokuNotAtLineStart);
  const notEnd = new Set(kinsokuNotAtLineEnd);
  for (const line of lines) {
    const chars = [...line];
    expect(notStart.has(chars[0]!), `line starts with "${chars[0]}": "${line.slice(0, 14)}"`).toBe(
      false,
    );
    expect(
      notEnd.has(chars[chars.length - 1]!),
      `line ends with "${chars[chars.length - 1]}"`,
    ).toBe(false);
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
      p.getBoundingClientRect().left + parseFloat(cs.paddingLeft) + parseFloat(cs.borderLeftWidth);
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
    p.style.cssText = "width:280px;text-align:justify;text-align-last:justify";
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

test("expansion self-disables on RTL fallback glyphs (script-aware calibration)", async ({
  page,
}) => {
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

test("canvas measureText advances are direction-independent (cache-key guard)", async ({
  page,
}) => {
  // measure.ts deliberately keeps `direction` OUT of the width-cache key:
  // words are measured whole, so joining/reordering stay internal to the
  // string. This guards that assumption in every engine — if it ever
  // fails, direction must join FontSpec.key.
  const diffs = await page.evaluate(() => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = "17px Georgia, serif";
    const words = [
      "בראשית",
      "וּבְרָכָה",
      "העולם.",
      "السلام",
      "العربية،",
      "مرحبا",
      "ב12",
      "١٢٣",
      "(שלום)",
    ];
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
