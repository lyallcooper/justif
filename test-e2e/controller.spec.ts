// `window.__justif` and friends are typed by the global declaration in
// justif.spec.ts.
import { expect, type Page, test } from "@playwright/test";

/**
 * What one controller does that others can see: the measurement caches every
 * controller shares, the listeners a controller installs on the document, and
 * the late arrivals (fonts, images) a controller reacts to.
 */

async function openFixture(page: Page): Promise<void> {
  await page.goto("/test-e2e/fixture.html");
  await page.waitForFunction(() => window.__ready === true);
}

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

/** Resolve once `selector`'s subtree has stopped mutating. */
async function waitForQuiescence(page: Page, selector = "#host"): Promise<void> {
  await page.evaluate(async (sel) => {
    const el = document.querySelector(sel);
    if (el === null) return;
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

// ---------------------------------------------------------------------------
// Shared measurement caches across font loads
// ---------------------------------------------------------------------------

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

const PROSE =
  "The committee examined the proposal at length and the quixotically ambitious plan " +
  "was eventually approved after several further rounds of patient deliberation.";

/**
 * Five controllers over paragraphs that share one font spec, each waiting on
 * the same gated face (`family`, added to the document's font set but not yet
 * loaded): the shape the drop-in produces, one controller per language.
 */
async function startControllers(page: Page, family: string, url: string, stack: string) {
  await page.evaluate(
    ([family, url, stack, prose]) => {
      document.fonts.add(new FontFace(family!, `url("${url}")`));
      const host = document.getElementById("host")!;
      host.replaceChildren();
      const j = window.__justif as typeof window.__justif & {
        controllers?: ReturnType<typeof window.__justif.justify>[];
      };
      j.controllers = Array.from({ length: 5 }, (_, i) => {
        const p = document.createElement("p");
        p.style.fontFamily = stack!;
        p.textContent = `${i} ${prose}`;
        host.append(p);
        return j.justify(p, { hyphenate: undefined });
      });
    },
    [family, url, stack, PROSE] as const,
  );
}

const allReady = (page: Page): Promise<number> =>
  page.evaluate(async () => {
    const j = window.__justif as typeof window.__justif & {
      controllers: ReturnType<typeof window.__justif.justify>[];
    };
    await Promise.all(j.controllers.map((c) => c.ready));
    return j.controllers.filter((c) => c.managed.length === 1).length;
  });

test("one font load re-measures a word once, however many controllers handle it", async ({
  page,
}) => {
  // Every controller handles the load itself. The measurement caches are
  // shared, though, so if each one drops them, each throws away what the
  // controllers before it re-measured against the very same face: the word is
  // measured once per controller instead of once.
  const release = await gateFont(page, "controller-clear-once");
  await startControllers(
    page,
    "ClearOnce",
    "/demo/fonts/Junicode-Roman.ttf?controller-clear-once",
    '"ClearOnce", monospace',
  );
  await countMeasurements(page, "quixotically");
  release();
  expect(await allReady(page)).toBe(5);
  await waitForQuiescence(page);
  expect(
    await page.evaluate(() => document.fonts.check('17px "ClearOnce"')),
    "the face never loaded",
  ).toBe(true);
  expect(await measured(page)).toBe(1);
});

test("a later font load still drops what the first one measured", async ({ page }) => {
  // The paragraphs ask for a face that does not exist yet, so the first load
  // converges on the second family in the stack. The missing face arriving
  // afterwards changes every advance again, and the caches must not answer
  // with what the first load measured.
  const first = await gateFont(page, "controller-clear-first");
  await startControllers(
    page,
    "ClearFirst",
    "/demo/fonts/Junicode-Roman.ttf?controller-clear-first",
    '"ClearSecond", "ClearFirst", monospace',
  );
  first();
  expect(await allReady(page)).toBe(5);
  await waitForQuiescence(page);

  const second = await gateFont(page, "controller-clear-second");
  await countMeasurements(page, "quixotically");
  const loading = page.evaluate(async () => {
    const face = new FontFace(
      "ClearSecond",
      'url("/demo/fonts/Inter-Roman-4.1.woff2?controller-clear-second")',
    );
    document.fonts.add(face);
    await face.load();
  });
  second();
  await loading;
  await waitForQuiescence(page);
  const r = await page.evaluate(() => {
    const p = document.querySelector<HTMLElement>("#host p")!;
    const lines = window.__justifLines(p);
    return {
      loaded: document.fonts.check('17px "ClearSecond"'),
      contentRight: lines.contentRight,
      rights: lines.lines.slice(0, -1).map((line) => line.right),
    };
  });
  expect(r.loaded, "the second face never loaded").toBe(true);
  expect(await measured(page), "the word was not re-measured against the second face").toBe(1);
  // And the paragraph is set with the second face's widths: its lines are
  // flush with the measure rather than sized for the first face.
  for (const right of r.rights) expect(Math.abs(right - r.contentRight)).toBeLessThan(0.5);
});

test("a face that loads between two controllers' handlers still invalidates", async ({
  page,
}) => {
  // The first controller's handler drops the caches as its face arrives. The
  // second controller is still waiting on another face, and in the meantime
  // re-lays out against its fallback, which caches fallback widths. Its own
  // handler, once that face loads, must drop them, though another controller
  // has dropped the caches since the last font event.
  const releaseA = await gateFont(page, "controller-between-a");
  const releaseB = await gateFont(page, "controller-between-b");
  await page.evaluate(() => {
    document.fonts.add(new FontFace("BetweenA", 'url("/demo/fonts/Junicode-Roman.ttf?controller-between-a")'));
    document.fonts.add(
      new FontFace("BetweenB", 'url("/demo/fonts/Inter-Roman-4.1.woff2?controller-between-b")'),
    );
    const host = document.getElementById("host")!;
    host.replaceChildren();
    const make = (family: string, text: string): HTMLParagraphElement => {
      const p = document.createElement("p");
      p.style.fontFamily = `"${family}", monospace`;
      p.textContent = text;
      host.append(p);
      return p;
    };
    const j = window.__justif as typeof window.__justif & {
      between?: ReturnType<typeof window.__justif.justify>[];
    };
    j.between = [
      j.justify(make("BetweenA", "The first controller's paragraph, set in its own face, long enough to break across several lines here."), { hyphenate: undefined }),
      j.justify(make("BetweenB", "The second controller's paragraph holds the zephyrous word, and is long enough to break across lines."), { hyphenate: undefined }),
    ];
  });
  releaseA();
  await page.evaluate(async () => {
    const j = window.__justif as typeof window.__justif & {
      between: ReturnType<typeof window.__justif.justify>[];
    };
    await j.between[0]!.ready;
    // A re-layout that keeps the caches, at the fallback the second paragraph
    // still renders in.
    j.between[1]!.applyLayoutOptions({});
  });
  await countMeasurements(page, "zephyrous");
  releaseB();
  await page.evaluate(async () => {
    const j = window.__justif as typeof window.__justif & {
      between: ReturnType<typeof window.__justif.justify>[];
    };
    await j.between[1]!.ready;
  });
  await waitForQuiescence(page);
  expect(await page.evaluate(() => document.fonts.check('17px "BetweenB"'))).toBe(true);
  expect(await measured(page), "the fallback's width was reused for the loaded face").toBe(1);
});
