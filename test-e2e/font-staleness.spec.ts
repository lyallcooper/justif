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
 * fallback for a script the first-listed face lacks. These tests make such a
 * change on purpose, with a descriptor edit that both engines honour silently,
 * and then do what a page does next.
 */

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
 * controller per paragraph, kept on `window.__stale`. `family` is a FontFace
 * added to the document from `url` and not loaded yet; it is kept on
 * `window.__staleFace`.
 */
async function startControllers(
  page: Page,
  family: string,
  url: string,
  count: number,
): Promise<void> {
  await page.evaluate(
    ([family, url, count, prose]) => {
      const face = new FontFace(family!, `url("${url}")`);
      document.fonts.add(face);
      const host = document.getElementById("host")!;
      host.replaceChildren();
      const w = window as unknown as {
        __stale: ReturnType<typeof window.__justif.justify>[];
        __staleFace: FontFace;
      };
      w.__staleFace = face;
      w.__stale = Array.from({ length: count as number }, (_, i) => {
        const p = document.createElement("p");
        p.style.fontFamily = `"${family}", monospace`;
        p.textContent = `${i} ${prose}`;
        host.append(p);
        return window.__justif.justify(p, { hyphenate: undefined });
      });
    },
    [family, url, count, PROSE] as const,
  );
}

const allReady = (page: Page): Promise<number> =>
  page.evaluate(async () => {
    const w = window as unknown as { __stale: ReturnType<typeof window.__justif.justify>[] };
    await Promise.all(w.__stale.map((c) => c.ready));
    return w.__stale.filter((c) => c.managed.length === 1).length;
  });

/**
 * Narrow the face to Greek, in place. Latin text in its family then draws in
 * the monospace fallback, which is far wider. No engine announces this: the
 * face stays in the document's font set with the same load status, and no
 * FontFaceSet event fires. Returns how far a Latin sample's canvas width moved,
 * as a witness that the change really happened.
 */
const narrowFaceSilently = (page: Page, family: string): Promise<number> =>
  page.evaluate((family) => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = `17px "${family}", monospace`;
    const before = ctx.measureText("quixotically ambitious").width;
    (window as unknown as { __staleFace: FontFace }).__staleFace.unicodeRange = "U+0370-03FF";
    ctx.font = `17px "${family}", monospace`;
    return Math.abs(ctx.measureText("quixotically ambitious").width - before);
  }, family);

/** Every paragraph's lines under `#host`, and the worst distance between a
 * non-final line's right edge and the measure. */
const report = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("#host p")].map((p) => {
      const g = window.__justifLines(p);
      return {
        enhanced: p.hasAttribute("data-justif"),
        lines: g.lines.map((l) => l.texts.join(" ")),
        worst: Math.max(0, ...g.lines.slice(0, -1).map((l) => Math.abs(l.right - g.contentRight))),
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
  await startControllers(page, "StaleAfterEvent", "/demo/fonts/Junicode-Roman.ttf?stale-after-event", 1);
  release();
  expect(await allReady(page)).toBe(1);
  await waitForQuiescence(page);
  const loaded = await report(page);
  expect(loaded[0]!.worst, "the face's arrival did not converge").toBeLessThan(1);

  expect(await narrowFaceSilently(page, "StaleAfterEvent")).toBeGreaterThan(10);
  await announceNothing(page);
  await waitForQuiescence(page);
  const after = await report(page);
  const expected = await refreshed(page);

  expect(expected[0]!.lines.length, "fixture did not produce a multi-line paragraph").toBeGreaterThan(2);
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

  expect(await narrowFaceSilently(page, "StaleShared")).toBeGreaterThan(10);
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
