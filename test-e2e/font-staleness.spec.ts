// `window.__justif` and friends are typed by the global declaration in
// helpers/fixture.ts.
import { expect, type Page, test } from "@playwright/test";
import { openFixture, waitForQuiescence } from "./helpers/fixture.js";

/**
 * Glyph advances that change without the change being announced.
 *
 * Measured widths are cached by font string and text, and a font event is the
 * usual notice that they have gone stale. But what a font string draws can
 * change with no event at all: a `FontFace` descriptor edited in place (its
 * `unicode-range`, its `family`), or an engine picking a different system
 * fallback for a script the first-listed face lacks. Most of these tests make
 * such a change on purpose, with a descriptor edit that Chromium and WebKit
 * honour silently, and then do what a page does next; the last lets a full-page
 * screenshot make one, as it does in Chromium.
 */

// Firefox goes on drawing a FontFace as it was loaded after its descriptors
// are edited in place, so there is no silent change for these tests to make.
test.skip(
  ({ browserName }) => browserName === "firefox",
  "an in-place FontFace descriptor edit changes nothing Firefox draws",
);

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

/**
 * Hold every request for `tag` (a query string on a font file) until the
 * returned function is called.
 */
async function gateFont(page: Page, tag: string): Promise<() => void> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/*?${tag}`, async (route) => {
    await gate;
    await route.continue();
  });
  return release;
}

const PROSE =
  "The committee examined the proposal at length, and the quixotically ambitious plan " +
  "was eventually approved after several further rounds of patient deliberation by " +
  "members who had, until then, opposed nearly every one of its provisions.";

/**
 * Paragraphs in `family` (with a monospace fallback) under `#host`, one
 * controller per paragraph, kept on `window.__stale`. A FontFace from `url`
 * is added to the document and kept on `window.__staleFace`, in one of two
 * ways, which decide what `changeSilently` then does:
 *
 * - "wider": the face is `family` itself, not loaded yet (the controller's
 *   own font load fetches it). The change narrows its `unicode-range` to
 *   Greek, so the Latin text falls back to the far wider monospace.
 * - "narrower": the face is loaded beforehand under another family name, so
 *   the paragraphs start out in monospace. The change renames it to
 *   `family`, so the text draws in it and its lines come up short of the
 *   measure.
 *
 * Neither change is announced by any engine: the face stays in the
 * document's font set with the same load status, and no FontFaceSet event
 * fires.
 *
 * `html`, when given, is the paragraph's markup in place of the plain prose.
 */
async function startControllers(
  page: Page,
  family: string,
  url: string,
  count: number,
  change: "wider" | "narrower" = "wider",
  html?: string,
): Promise<void> {
  await page.evaluate(
    async ([family, url, count, change, prose, html]) => {
      const face = new FontFace(change === "wider" ? family! : `${family}-later`, `url("${url}")`);
      document.fonts.add(face);
      if (change === "narrower") await face.load();
      const host = document.getElementById("host")!;
      host.replaceChildren();
      const w = window as unknown as {
        __stale: ReturnType<typeof window.__justif.justify>[];
        __staleFace: FontFace;
        __staleChange: string;
      };
      w.__staleFace = face;
      w.__staleChange = change!;
      const paragraphs = Array.from({ length: count as number }, (_, i) => {
        const p = document.createElement("p");
        p.style.fontFamily = `"${family}", monospace`;
        if (html) p.innerHTML = html;
        else p.textContent = `${i} ${prose}`;
        host.append(p);
        return p;
      });
      // A paragraph is declined while an image is still sizing one of its
      // objects, and these are meant to be enhanced from the start.
      await Promise.all([...host.querySelectorAll("img")].map((img) => img.decode()));
      w.__stale = paragraphs.map((p) => window.__justif.justify(p, { hyphenate: undefined }));
    },
    [family, url, count, change, PROSE, html] as const,
  );
}

const allReady = (page: Page): Promise<number> =>
  page.evaluate(async () => {
    const w = window as unknown as { __stale: ReturnType<typeof window.__justif.justify>[] };
    await Promise.all(w.__stale.map((c) => c.ready));
    return w.__stale.filter((c) => c.managed.length === 1).length;
  });

/**
 * Change what `family` draws, without telling anyone (see `startControllers`
 * for the two ways). Returns how far a Latin sample's canvas width moved, as a
 * witness that the change really happened.
 */
const changeSilently = (page: Page, family: string): Promise<number> =>
  page.evaluate((family) => {
    const w = window as unknown as { __staleFace: FontFace; __staleChange: string };
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = `17px "${family}", monospace`;
    const before = ctx.measureText("quixotically ambitious").width;
    if (w.__staleChange === "wider") w.__staleFace.unicodeRange = "U+0370-03FF";
    else w.__staleFace.family = family;
    ctx.font = `17px "${family}", monospace`;
    return Math.abs(ctx.measureText("quixotically ambitious").width - before);
  }, family);

/** Every paragraph's lines under `#host`, how far each non-final one ends from
 * the measure, and the worst of those distances. */
const report = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("#host p")].map((p) => {
      const g = window.__justifLines(p);
      const gaps = g.lines.slice(0, -1).map((l) => l.right - g.contentRight);
      return {
        enhanced: p.hasAttribute("data-justif"),
        lines: g.lines.map((l) => l.texts.join(" ")),
        gaps,
        worst: Math.max(0, ...gaps.map(Math.abs)),
      };
    }),
  );

/** What the paragraphs look like after `refresh()`, which re-measures
 * everything unconditionally: the layout the fonts on screen call for. */
const refreshed = async (page: Page) => {
  await page.evaluate(() => {
    for (const c of (window as unknown as { __stale: { refresh(): void }[] }).__stale) {
      c.refresh();
    }
  });
  await waitForQuiescence(page);
  return report(page);
};

/** A `loadingdone` that changes no face in the document's font set. Every
 * controller after the first on one load sees exactly this (the first one's
 * handler has already dropped the caches for that face), and so does a
 * handler reached through `fonts.ready` or a controller's own `fonts.load()`
 * promise after the event's handlers ran. Dispatched directly here, so that
 * nothing about the faces changes. */
const announceNothing = (page: Page): Promise<void> =>
  page.evaluate(() => {
    document.fonts.dispatchEvent(new Event("loadingdone"));
  });

/**
 * Count canvas measurements of exactly `word` from here on, in
 * `window.__measured`. The prototype is patched, so the library's own contexts
 * are counted whenever they were created.
 */
async function countMeasurements(page: Page, word: string): Promise<void> {
  await page.evaluate((w) => {
    const state = window as unknown as { __measured: number; __measureWord: string };
    state.__measured = 0;
    state.__measureWord = w;
    const proto = CanvasRenderingContext2D.prototype as CanvasRenderingContext2D & {
      __counted?: boolean;
    };
    if (proto.__counted === true) return;
    proto.__counted = true;
    const measure = proto.measureText;
    proto.measureText = function (this: CanvasRenderingContext2D, text: string) {
      if (text === state.__measureWord) state.__measured++;
      return measure.call(this, text);
    };
  }, word);
}

const measured = (page: Page): Promise<number> =>
  page.evaluate(() => (window as unknown as { __measured: number }).__measured);

// ---------------------------------------------------------------------------
// A font event whose face set is unchanged
// ---------------------------------------------------------------------------

test("a font event after a silent width change re-measures, though no face changed", async ({
  page,
}) => {
  // The first layout is set in the fallback while the face is held back, so
  // its arrival goes through the font-load path, which drops the shared
  // measurement caches and notes the font set they were dropped against.
  // The face is then narrowed in place: same set, same status, new widths.
  // The next font-load handler sees the widths move, and must not keep the
  // caches on the grounds that the font set is the one they were dropped
  // against, or it re-lays out from stale widths and then adopts the new
  // ones as its baseline, after which nothing would ever correct it.
  const release = await gateFont(page, "stale-after-event");
  await startControllers(
    page,
    "StaleAfterEvent",
    "/demo/fonts/Junicode-Roman.ttf?stale-after-event",
    1,
  );
  release();
  expect(await allReady(page)).toBe(1);
  await waitForQuiescence(page);
  const loaded = await report(page);
  expect(loaded[0]!.worst, "the face's arrival did not converge").toBeLessThan(1);

  expect(await changeSilently(page, "StaleAfterEvent")).toBeGreaterThan(10);
  await announceNothing(page);
  await waitForQuiescence(page);
  const after = await report(page);
  const expected = await refreshed(page);

  expect(
    expected[0]!.lines.length,
    "fixture did not produce a multi-line paragraph",
  ).toBeGreaterThan(2);
  expect(after[0]!.enhanced).toBe(true);
  expect(after[0]!.lines, "re-laid out from widths measured before the change").toEqual(
    expected[0]!.lines,
  );
  expect(after[0]!.worst).toBeLessThan(1);
});

test("several controllers handling one such event re-measure a word once between them", async ({
  page,
}) => {
  // The other half of the same rule: the caches are shared, so dropping them
  // once per controller would throw away what the controllers before it had
  // just re-measured against the very same widths.
  const release = await gateFont(page, "stale-shared");
  await startControllers(page, "StaleShared", "/demo/fonts/Junicode-Roman.ttf?stale-shared", 5);
  release();
  expect(await allReady(page)).toBe(5);
  await waitForQuiescence(page);

  expect(await changeSilently(page, "StaleShared")).toBeGreaterThan(10);
  await countMeasurements(page, "quixotically");
  await announceNothing(page);
  await waitForQuiescence(page);
  expect(await measured(page), "not re-measured once, by the first controller alone").toBe(1);
  const after = await report(page);
  const expected = await refreshed(page);
  for (const [i, para] of after.entries()) {
    expect(para.lines, `paragraph ${i}`).toEqual(expected[i]!.lines);
    expect(para.worst, `paragraph ${i}`).toBeLessThan(1);
  }
});

// ---------------------------------------------------------------------------
// Layout work after a silent width change
// ---------------------------------------------------------------------------

/** Wait for the layout to settle, then check every paragraph against what
 * `refresh()` makes of it: the same lines, ending where its lines end. (Not
 * necessarily flush: at some widths the best breaks leave a line a few pixels
 * short even in a fresh layout.) */
async function expectCurrent(page: Page, what: string): Promise<void> {
  await waitForQuiescence(page);
  const after = await report(page);
  const expected = await refreshed(page);
  for (const [i, para] of after.entries()) {
    expect(
      expected[i]!.lines.length,
      "fixture did not produce a multi-line paragraph",
    ).toBeGreaterThan(2);
    expect(para.enhanced, `paragraph ${i} was given back to the engine`).toBe(true);
    expect(para.lines, `paragraph ${i}: ${what} used widths measured before the change`).toEqual(
      expected[i]!.lines,
    );
    for (const [li, gap] of para.gaps.entries()) {
      expect(Math.abs(gap - expected[i]!.gaps[li]!), `paragraph ${i}, line ${li}`).toBeLessThan(
        0.5,
      );
    }
  }
}

for (const change of ["narrower", "wider"] as const) {
  test(`a resize after a silent change to ${change} glyphs re-measures before it re-breaks`, async ({
    page,
  }) => {
    // A width change re-breaks from the measurements on record. When those
    // describe letterforms no longer on screen, re-breaking them sets every
    // line to the old widths: short of the measure when the glyphs got
    // narrower (and the correction pass leaves a short line alone, as it
    // would a ragged one), past it when they got wider.
    const family = `StaleResize-${change}`;
    await startControllers(page, family, "/demo/fonts/Junicode-Roman.ttf", 1, change);
    expect(await allReady(page)).toBe(1);
    await waitForQuiescence(page);
    expect(await changeSilently(page, family)).toBeGreaterThan(10);
    await page.evaluate(() => {
      document.getElementById("host")!.style.width = "400px";
    });
    await expectCurrent(page, "the re-break");
  });
}

test("a resize that finds a silent change re-measures what it did not reach, quietly", async ({
  page,
}) => {
  // Two controllers in the same fonts, and the resize reaches only the first
  // one's paragraph: the second has a fixed width, so nothing about it is
  // laid out again. The first finds the change, and the second's widths are
  // just as stale. And the first finds it inside the width observer's own
  // delivery, where re-laying out a paragraph the observer is still watching
  // makes the engine report a ResizeObserver loop error.
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await page.evaluate(() => {
    const w = window as unknown as { __errors: string[] };
    w.__errors = [];
    window.addEventListener("error", (event) => w.__errors.push(event.message));
  });
  await startControllers(page, "StaleBystander", "/demo/fonts/Junicode-Roman.ttf", 2, "narrower");
  expect(await allReady(page)).toBe(2);
  await page.evaluate(() => {
    document.querySelectorAll<HTMLElement>("#host p")[1]!.style.width = "420px";
  });
  await waitForQuiescence(page);
  expect(await changeSilently(page, "StaleBystander")).toBeGreaterThan(10);
  await page.evaluate(() => {
    document.getElementById("host")!.style.width = "400px";
  });
  await expectCurrent(page, "the resize");
  errors.push(
    ...(await page.evaluate(() => (window as unknown as { __errors: string[] }).__errors)),
  );
  expect(errors).toEqual([]);
});

test("rescan() after a silent width change re-measures", async ({ page }) => {
  // rescan() re-reads only paragraphs whose styling moved, and none has here.
  // It is still the call a page makes when something about the text may have
  // changed, so it checks the faces too.
  await startControllers(page, "StaleRescan", "/demo/fonts/Junicode-Roman.ttf", 1, "narrower");
  expect(await allReady(page)).toBe(1);
  await waitForQuiescence(page);
  expect(await changeSilently(page, "StaleRescan")).toBeGreaterThan(10);
  await page.evaluate(() => {
    for (const c of (window as unknown as { __stale: { rescan(): unknown }[] }).__stale) {
      c.rescan();
    }
  });
  await expectCurrent(page, "rescan()");
});

test("applyLayoutOptions() after a silent width change re-measures", async ({ page }) => {
  // A reconfiguration keeps the measurements on record, since options do not
  // change glyph advances. The faces can have, though.
  await startControllers(page, "StaleReconfigure", "/demo/fonts/Junicode-Roman.ttf", 1, "narrower");
  expect(await allReady(page)).toBe(1);
  await waitForQuiescence(page);
  expect(await changeSilently(page, "StaleReconfigure")).toBeGreaterThan(10);
  await page.evaluate(() => {
    const w = window as unknown as { __stale: { applyLayoutOptions(o: object): void }[] };
    for (const c of w.__stale) c.applyLayoutOptions({ lastLineMinWidth: 0.5 });
  });
  await expectCurrent(page, "applyLayoutOptions()");
});

test("an object resized by its image after a silent width change re-measures", async ({ page }) => {
  // An image settling inside an atomic box re-lays out its paragraph from the
  // measurements on record, with only the object's width refreshed.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/stale-object-*.svg", async (route) => {
    const wide = route.request().url().includes("wide");
    if (wide) await gate;
    await route.fulfill({
      contentType: "image/svg+xml",
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="${wide ? 90 : 40}" height="16"></svg>`,
    });
  });
  await startControllers(
    page,
    "StaleObject",
    "/demo/fonts/Junicode-Roman.ttf",
    1,
    "narrower",
    `${PROSE} An object <span style="display:inline-block"><img src="/stale-object-narrow.svg" alt=""></span> ` +
      "sits in the text, and the prose goes on after it for a little while longer.",
  );
  expect(await allReady(page)).toBe(1);
  await waitForQuiescence(page);
  expect(await changeSilently(page, "StaleObject")).toBeGreaterThan(10);
  // Every rendered copy of the image, the enhancement's included, starts
  // loading the wider one, and keeps showing the narrow one until it lands.
  await page.evaluate(() => {
    for (const img of document.querySelectorAll<HTMLImageElement>("#host img")) {
      img.src = "/stale-object-wide.svg";
    }
  });
  release();
  await page.evaluate(() =>
    Promise.all(
      [...document.querySelectorAll<HTMLImageElement>("#host img")].map((img) =>
        img.decode().catch(() => undefined),
      ),
    ),
  );
  await expectCurrent(page, "the object's re-layout");
});

// ---------------------------------------------------------------------------
// A fallback switch no page script asked for
// ---------------------------------------------------------------------------

/**
 * A Hebrew paragraph whose first-listed face (Junicode) has no Hebrew glyphs,
 * so the engine draws it in a system fallback. The `@font-face` rule sits
 * alone in a linked sheet: Chromium re-registers the faces of a sheet that
 * also holds viewport `@media` rules when a capture resizes the viewport, and
 * the font events that follow would hide what this is about.
 */
const HEBREW_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<link rel="stylesheet" href="/test-e2e/font-staleness-faces.css">
<style>
  /* Taller than the viewport, so a full-page capture has to reach beyond it.
     A flex item, so the paragraph shrinks with the viewport when the capture
     resizes it: a paragraph whose width does not follow the viewport sees no
     resize at all, and nothing in it is laid out again. */
  body { margin: 2rem; display: flex; min-height: 2000px; }
  p { width: 232px; margin: 0; font: 16px/1.45 "Junicode", Georgia, serif; text-align: justify; }
</style></head><body>
<p id="he" dir="rtl" lang="he">בראשית ברא אלהים את השמים ואת הארץ. והארץ היתה תהו ובהו וחשך על
פני תהום, ורוח אלהים מרחפת על פני המים. ויאמר אלהים: יהי אור, ויהי אור. וירא אלהים את
האור כי טוב, ויבדל אלהים בין האור ובין החשך. ויקרא אלהים לאור יום ולחשך קרא לילה, ויהי
ערב ויהי בקר, יום אחד.</p>
<script type="module">
  import { justify } from "/dist/index.js";
  const p = document.getElementById("he");
  await document.fonts.load('16px "Junicode"', p.textContent).catch(() => {});
  const controller = justify(p);
  await controller.ready;
  const canvas = document.createElement("canvas").getContext("2d");
  window.__hebrew = {
    controller,
    advance() {
      canvas.font = getComputedStyle(p).font;
      return canvas.measureText("בראשית ברא אלהים את השמים ואת הארץ").width;
    },
    // Words grouped into rendered lines, and the widest gap between a
    // non-final line's ink and either edge of the paragraph.
    report() {
      const box = p.getBoundingClientRect();
      const rows = [];
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        for (const m of node.data.matchAll(/\\S+/g)) {
          const range = document.createRange();
          range.setStart(node, m.index);
          range.setEnd(node, m.index + m[0].length);
          const r = range.getClientRects()[0];
          if (!r) continue;
          let row = rows.at(-1);
          if (row === undefined || r.top > row.top + 4) {
            row = { top: r.top, words: [], left: Infinity, right: -Infinity };
            rows.push(row);
          }
          row.words.push(m[0]);
          row.left = Math.min(row.left, r.left);
          row.right = Math.max(row.right, r.right);
        }
      }
      return {
        enhanced: p.hasAttribute("data-justif"),
        lines: rows.map((row) => row.words.join(" ")),
        worst: Math.max(0, ...rows.slice(0, -1).map((row) =>
          Math.max(row.left - box.left, box.right - row.right))),
      };
    },
  };
</script>
</body></html>`;

declare global {
  interface Window {
    /** What HEBREW_PAGE exposes once its paragraph is justified. */
    __hebrew?: {
      controller: { refresh(): void };
      /** The canvas advance of a Hebrew sample in the paragraph's font. */
      advance(): number;
      report(): { enhanced: boolean; lines: string[]; worst: number };
    };
  }
}

const HEBREW_FACES = `@font-face {
  font-family: "Junicode";
  src: url("/demo/fonts/Junicode-Roman-2.230.woff2") format("woff2");
  font-weight: 300 700;
  font-stretch: 75% 125%;
  font-style: normal;
  font-display: block;
}`;

test("a full-page screenshot's fallback switch is followed by the resize it comes with", async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== "chromium",
    "only Chromium is known to switch fallback fonts while capturing beyond the viewport",
  );
  // Capturing beyond the viewport, which is what a full-page screenshot of a
  // page taller than the viewport does, makes Chromium switch the system
  // fallback it draws this Hebrew with, in the DOM and on canvas, and it fires
  // no font event for it. The same capture resizes the window to 1x1 and
  // back, so the paragraph is re-broken twice, and both re-breaks have to see
  // the new widths.
  await page.route("**/test-e2e/font-staleness-hebrew.html", (route) =>
    route.fulfill({ contentType: "text/html; charset=utf-8", body: HEBREW_PAGE }),
  );
  await page.route("**/test-e2e/font-staleness-faces.css", (route) =>
    route.fulfill({ contentType: "text/css", body: HEBREW_FACES }),
  );
  await page.setViewportSize({ width: 1280, height: 400 });
  await page.goto("/test-e2e/font-staleness-hebrew.html");
  await page.waitForFunction(() => window.__hebrew !== undefined);
  await waitForQuiescence(page, "#he");
  const before = await page.evaluate(() => window.__hebrew!.advance());

  await page.screenshot({ fullPage: true });
  await waitForQuiescence(page, "#he");
  const moved = await page.evaluate(
    (before) => Math.abs(window.__hebrew!.advance() - before),
    before,
  );
  // The switch is between system fonts, so it depends on which ones the
  // machine has: macOS goes from Lucida Grande to Times New Roman.
  test.skip(moved < 1, "this machine's Hebrew fallback did not switch during the capture");
  const after = await page.evaluate(() => window.__hebrew!.report());
  await page.evaluate(() => window.__hebrew!.controller.refresh());
  await waitForQuiescence(page, "#he");
  const expected = await page.evaluate(() => window.__hebrew!.report());
  expect(expected.lines.length).toBeGreaterThan(2);
  expect(after.enhanced).toBe(true);
  expect(after.lines, "re-broken from widths measured before the switch").toEqual(expected.lines);
  expect(after.worst).toBeLessThan(expected.worst + 0.5);
});
