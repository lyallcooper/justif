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

// ---------------------------------------------------------------------------
// Images arriving in atomic boxes
// ---------------------------------------------------------------------------

/**
 * Serve a 60×20 SVG at every `**\/late-<tag>.svg` once the returned function is
 * called. Until then an `<img>` with no declared dimensions is 0px wide.
 */
async function gateImage(page: Page, tag: string): Promise<() => void> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/late-${tag}.svg*`, async (route) => {
    await gate;
    await route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="20"></svg>',
    });
  });
  return release;
}

const IMAGE_PROSE =
  "In olden times when wishing still helped one, there lived a king whose " +
  "daughters were all beautiful; and the youngest was so beautiful that the sun " +
  "itself, which has seen so much, was astonished whenever it shone in her face.";

/**
 * One paragraph in #host holding an inline-block around `img`, under a
 * controller that records what it reports, in `window.__imageReports`.
 * `loadFirst` lets the image settle before the controller starts.
 */
async function justifyImageParagraph(page: Page, img: string, loadFirst = false): Promise<void> {
  await page.evaluate(
    async ([img, prose, loadFirst]) => {
      const host = document.getElementById("host")!;
      host.innerHTML =
        `<p id="img-p" style="margin:0">${prose} An object ` +
        `<span class="chip" style="display:inline-block">${img}</span> sits in the text, ` +
        `and the prose goes on after it for a little while longer.</p>`;
      if (loadFirst) {
        await Promise.all([...host.querySelectorAll("img")].map((el) => el.decode()));
        await new Promise((r) => setTimeout(r, 50));
      }
      const reports: string[] = [];
      (window as unknown as { __imageReports: string[] }).__imageReports = reports;
      const p = document.getElementById("img-p")!;
      window.__justif.controller = window.__justif.justify(p, {
        hyphenate: undefined,
        protrusion: false,
        hangingPunctuation: "none",
        expansion: false,
        tracking: false,
        onSkip: (_: HTMLElement, reason: string) => reports.push(`skip: ${reason}`),
        onRelayout: () => reports.push("relayout"),
      });
    },
    [img, IMAGE_PROSE, loadFirst] as const,
  );
}

const imageReports = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as { __imageReports: string[] }).__imageReports);

/** Let every image in the paragraph settle, then the layout after it. */
async function settleImages(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const p = document.getElementById("img-p")!;
    await Promise.all(
      [...p.querySelectorAll("img")].map((img) => img.decode().catch(() => undefined)),
    );
  });
  await waitForQuiescence(page);
}

/** The paragraph's model lines, as the fixture reads them. */
const imageLines = (page: Page) =>
  page.evaluate(() => {
    const p = document.getElementById("img-p")!;
    return {
      enhanced: p.hasAttribute("data-justif"),
      managed: window.__justif.controller!.managed.includes(p),
      ...window.__justifObjectLines(p),
    };
  });

function expectSetAroundObject(lines: Awaited<ReturnType<typeof imageLines>>): void {
  expect(lines.enhanced).toBe(true);
  expect(lines.managed).toBe(true);
  expect(lines.lines.length).toBeGreaterThan(1);
  for (const [i, line] of lines.lines.entries()) {
    expect.soft(line.fragmented, `line ${i} was broken by the engine`).toBe(false);
    if (i < lines.lines.length - 1) {
      expect.soft(Math.abs(line.right - lines.contentRight), `line ${i}`).toBeLessThan(0.5);
    }
  }
  expect(lines.objects.map((o) => Math.round(o.width))).toEqual([60]);
}

test("a paragraph declined for a loading image is enhanced once the image arrives", async ({
  page,
}) => {
  // The object is 0px wide until its image loads, so the paragraph is left
  // native rather than set around a width it is about to lose. That has to
  // be a wait, not a verdict.
  const release = await gateImage(page, "declined");
  await justifyImageParagraph(page, '<img src="/late-declined.svg" alt="">');
  const before = await imageLines(page);
  expect(before.enhanced).toBe(false);
  expect(await imageReports(page)).toEqual([expect.stringContaining("image")]);

  release();
  await settleImages(page);
  expectSetAroundObject(await imageLines(page));
  expect((await imageReports(page)).slice(1)).toEqual(["relayout"]);
});

test("an image loading in an enhanced paragraph's atomic box keeps its line set around it", async ({
  page,
}) => {
  // The enhancement renders a copy of the object, and Chromium starts a
  // copied image's load over, even from the memory cache: the copy is 0px
  // wide until a later task, then the image's own width. Every write does
  // this, the first and each re-layout. Measured while the copy is empty, the
  // object read as having shrunk to nothing, the line was re-broken without
  // it, and the image then overflowed it on arriving.
  (await gateImage(page, "loaded"))();
  await justifyImageParagraph(page, '<img src="/late-loaded.svg" alt="">', true);
  expect(await imageReports(page), "test precondition: enhanced from the start").toEqual([
    "relayout",
  ]);
  await settleImages(page);
  expectSetAroundObject(await imageLines(page));
  await page.evaluate(() => {
    document.getElementById("host")!.style.width = "400px";
  });
  await settleImages(page);
  expectSetAroundObject(await imageLines(page));
});

test("a destroyed controller leaves image loads alone", async ({ page }) => {
  const release = await gateImage(page, "destroyed");
  await justifyImageParagraph(page, '<img src="/late-destroyed.svg" alt="">');
  const html = await page.evaluate(() => {
    window.__justif.controller!.destroy();
    return document.getElementById("img-p")!.innerHTML;
  });
  release();
  await settleImages(page);
  const after = await page.evaluate(() => ({
    enhanced: document.getElementById("img-p")!.hasAttribute("data-justif"),
    html: document.getElementById("img-p")!.innerHTML,
  }));
  expect(after).toEqual({ enhanced: false, html });
  expect(await imageReports(page)).toEqual([expect.stringContaining("image")]);
});

test("a released paragraph is not re-laid out when its image loads", async ({ page }) => {
  (await gateImage(page, "released"))();
  await justifyImageParagraph(page, '<img src="/late-released.svg" alt="">', true);
  await settleImages(page);
  expect((await imageLines(page)).enhanced).toBe(true);
  const release = await gateImage(page, "released-again");
  await page.evaluate(() => {
    const p = document.getElementById("img-p")!;
    window.__justif.unjustify([p]);
    // The author's own image, back in the page, loads something else.
    p.querySelector("img")!.src = "/late-released-again.svg";
  });
  const reports = (await imageReports(page)).length;
  release();
  await settleImages(page);
  expect(
    await page.evaluate(() => ({
      enhanced: document.getElementById("img-p")!.hasAttribute("data-justif"),
      managed: window.__justif.controller!.managed.length,
    })),
  ).toEqual({ enhanced: false, managed: 0 });
  expect((await imageReports(page)).length).toBe(reports);
});

// ---------------------------------------------------------------------------
// Document listeners
// ---------------------------------------------------------------------------

test("the selectionchange listener lives only as long as a controller does", async ({
  page,
}) => {
  // Every selectionchange listener on a document, and how often each has run,
  // recorded from before the library loads.
  await page.addInitScript(() => {
    const listening = new Map<EventListenerOrEventListenerObject, EventListener>();
    const state = window as unknown as { __selectionListeners: number; __selectionCalls: number };
    state.__selectionListeners = 0;
    state.__selectionCalls = 0;
    const add = EventTarget.prototype.addEventListener;
    const remove = EventTarget.prototype.removeEventListener;
    EventTarget.prototype.addEventListener = function (type, listener, options) {
      if (type !== "selectionchange" || !(this instanceof Document) || listener === null) {
        return add.call(this, type, listener, options);
      }
      if (!listening.has(listener)) {
        listening.set(listener, (event) => {
          state.__selectionCalls++;
          if (typeof listener === "function") listener.call(this, event);
          else listener.handleEvent(event);
        });
        state.__selectionListeners++;
      }
      return add.call(this, type, listening.get(listener)!, options);
    };
    EventTarget.prototype.removeEventListener = function (type, listener, options) {
      const wrapped = listener === null ? undefined : listening.get(listener);
      if (type !== "selectionchange" || wrapped === undefined) {
        return remove.call(this, type, listener, options);
      }
      listening.delete(listener!);
      state.__selectionListeners--;
      return remove.call(this, type, wrapped, options);
    };
  });
  await openFixture(page);
  const listeners = () =>
    page.evaluate(() => (window as unknown as { __selectionListeners: number }).__selectionListeners);
  /** Move the selection and let the asynchronous selectionchange arrive. */
  const selectionCallsAfterMoving = () =>
    page.evaluate(async () => {
      const state = window as unknown as { __selectionCalls: number };
      state.__selectionCalls = 0;
      const sel = getSelection()!;
      sel.selectAllChildren(document.getElementById("p1")!);
      await new Promise((r) => setTimeout(r, 50));
      sel.removeAllRanges();
      await new Promise((r) => setTimeout(r, 50));
      return state.__selectionCalls;
    });
  expect(await listeners(), "listening before any controller started").toBe(0);

  await page.evaluate(async () => {
    const j = window.__justif as typeof window.__justif & {
      pair?: ReturnType<typeof window.__justif.justify>[];
    };
    j.pair = [
      j.justify(document.getElementById("p1")!, { hyphenate: undefined }),
      j.justify(document.getElementById("p2")!, { hyphenate: undefined }),
    ];
    await Promise.all(j.pair.map((c) => c.ready));
  });
  expect(await listeners(), "one listener per document, not per controller").toBe(1);
  await page.evaluate(() =>
    (window.__justif as unknown as { pair: { destroy(): void }[] }).pair[0]!.destroy(),
  );
  expect(await listeners(), "released while another controller still writes").toBe(1);
  await page.evaluate(() =>
    (window.__justif as unknown as { pair: { destroy(): void }[] }).pair[1]!.destroy(),
  );
  expect(await listeners()).toBe(0);
  expect(await selectionCallsAfterMoving(), "library code ran on selectionchange").toBe(0);

  // A controller started afterwards listens again, and keeps a selection
  // through a re-render.
  await page.evaluate(async () => {
    const j = window.__justif;
    j.controller = j.justify(document.querySelectorAll("#host p"), { hyphenate: undefined });
    await j.controller.ready;
  });
  expect(await listeners()).toBe(1);
  expect(await selectionCallsAfterMoving()).toBeGreaterThan(0);
  const read = () =>
    page.evaluate(() => {
      const sel = getSelection()!;
      return {
        text: sel.toString().replace(/⁠/g, "").replace(/\s+/g, " "),
        inside: document.getElementById("p2")!.contains(sel.anchorNode),
      };
    });
  await page.evaluate(async () => {
    const segs = document.querySelectorAll("#p2 .justif-seg");
    getSelection()!.setBaseAndExtent(segs[0]!.firstChild!, 2, segs[2]!.firstChild!, 5);
    // The change event is asynchronous: let it drop whatever ends were cached
    // before this selection, as a user's selection would.
    await new Promise((r) => setTimeout(r, 50));
  });
  const before = await read();
  expect(before.text.length).toBeGreaterThan(10);
  const replaced = await page.evaluate(() => {
    const anchor = getSelection()!.anchorNode!;
    window.__justif.controller!.refresh();
    return !anchor.isConnected;
  });
  expect(replaced, "test precondition: refresh replaced the text").toBe(true);
  expect(await read()).toEqual({ ...before, inside: true });
  await page.evaluate(() => window.__justif.controller!.destroy());
  expect(await listeners()).toBe(0);
});

/**
 * Open a page whose paragraphs carry style attributes in their markup, served
 * with or without a policy that forbids inline styles. Under the policy those
 * attributes are kept as text but never applied.
 */
async function openMarkupStylePage(page: Page, strict: boolean): Promise<void> {
  await page.route("**/test-e2e/markup-style.html", (route) =>
    route.fulfill({
      contentType: "text/html",
      headers: strict
        ? { "Content-Security-Policy": "style-src 'self'; script-src 'self' 'unsafe-inline'" }
        : {},
      body:
        `<!doctype html><html lang="en"><body><div id="host">` +
        ["released", "reread", "edited"]
          .map(
            (id) =>
              `<p id="${id}" style="color:  rgb(200, 0, 0) ;font-style:normal">${PROSE}</p>`,
          )
          .join("") +
        `</div><script type="module">` +
        `import { justify, unjustify } from "../dist/index.js";` +
        `const host = document.getElementById("host");` +
        `host.style.width = "440px"; host.style.font = "17px/1.45 Georgia, serif";` +
        `host.style.textAlign = "justify";` +
        `window.__justif = { justify, unjustify }; window.__ready = true;` +
        `</script></body></html>`,
    }),
  );
  await page.goto("/test-e2e/markup-style.html");
  await page.waitForFunction(() => window.__ready === true);
}

for (const strict of [true, false]) {
  test(`a paragraph's markup style attribute comes back byte for byte (${
    strict ? "strict style-src" : "no policy"
  })`, async ({ page }) => {
    await openMarkupStylePage(page, strict);
    const r = await page.evaluate(async () => {
      const byId = (id: string) => document.getElementById(id)!;
      const [released, reread, edited] = [byId("released"), byId("reread"), byId("edited")];
      const read = (p: HTMLElement) => ({
        attr: p.getAttribute("style"),
        color: getComputedStyle(p).color,
      });
      const markup = read(released);
      const c = window.__justif.justify([released, reread, edited], { hyphenate: undefined });
      await c.ready;
      const enhanced = [released, reread, edited].every((p) => p.hasAttribute("data-justif"));
      window.__justif.unjustify([released]);
      // A style change the re-read has to answer, carrying the saved text
      // across the state it replaces.
      document.getElementById("host")!.style.fontSize = "18px";
      const reread1 = c.rescan([reread]).includes(reread);
      // An author edit while enhanced, through the CSSOM a strict policy allows.
      edited.style.color = "rgb(0, 0, 200)";
      c.destroy();
      return {
        markup,
        enhanced,
        reread: reread1,
        released: read(released),
        rereadAfter: read(reread),
        edited: read(edited),
      };
    });
    expect(r.enhanced, "test precondition: every paragraph enhanced").toBe(true);
    expect(r.reread, "test precondition: the style change re-read the paragraph").toBe(true);
    expect(r.markup.attr).toBe("color:  rgb(200, 0, 0) ;font-style:normal");
    expect(r.markup.color).toBe(strict ? "rgb(0, 0, 0)" : "rgb(200, 0, 0)");
    // Untouched paragraphs get their own text back, and the policy still
    // decides whether it applies.
    expect(r.released).toEqual(r.markup);
    expect(r.rereadAfter).toEqual(r.markup);
    // An edited one keeps the author's edit rather than reverting it.
    expect(r.edited.color).toBe("rgb(0, 0, 200)");
    expect(r.edited.attr).toContain("rgb(0, 0, 200)");
  });
}

/** Turkish prose dense in `fi`, which EB Garamond's Turkish `locl` keeps
 * from forming a ligature, so the language visibly widens every line. */
const FI_PROSE =
  "Fikir filizlenince firma fiyatı fiilen fizik fişi ile fidanlık fincanı fitili fırlattı; " +
  "filozof fikri film fiyaskosu figüran fiil fihrist fiyort filiz fiske fistan fişek " +
  "fikirleri fiyatlar filmler firmalar fizikçi fidanlar fincanlar filozoflar finali fiziği.";

test("each language is measured as it is shaped", async ({ page }) => {
  const r = await page.evaluate(async (text) => {
    const face = new FontFace("LangGaramond", "url(/demo/fonts/EBGaramond-Roman-1.003.woff2)");
    document.fonts.add(face);
    await face.load();
    const host = document.getElementById("host")!;
    host.innerHTML = "";
    host.style.width = "420px";
    const out: Record<string, { enhanced: boolean; worstCorrectionPx: number; lines: number }> =
      {};
    // English first, so that a cache shared across languages would hand its
    // widths to the Turkish paragraph.
    for (const lang of ["en", "tr"]) {
      const p = document.createElement("p");
      p.lang = lang;
      p.style.cssText = "font: 20px/1.4 LangGaramond; text-align: justify; margin: 0";
      p.textContent = text;
      host.append(p);
      // The correction pass rewrites a line's word spacing by whatever its
      // measured edge misses the modelled one by, so the spacing each
      // segment was first written with, against the one it ends with, is how
      // far the model was off.
      const firstStyle = new Map<Element, string>();
      const watch = new MutationObserver((records) => {
        for (const record of records) {
          if (record.type !== "attributes") continue;
          const el = record.target as Element;
          if (!el.classList.contains("justif-seg") || firstStyle.has(el)) continue;
          firstStyle.set(el, record.oldValue ?? "");
        }
      });
      watch.observe(p, { subtree: true, attributes: true, attributeFilter: ["style"], attributeOldValue: true });
      const c = window.__justif.justify(p, { hyphenate: undefined });
      await c.ready;
      await new Promise((res) => setTimeout(res, 500));
      watch.disconnect();
      const wordSpacing = (style: string) =>
        parseFloat(/word-spacing:\s*(-?[\d.]+)px/.exec(style)?.[1] ?? "0");
      const segs = [...p.querySelectorAll<HTMLElement>(".justif-seg")];
      let worst = 0;
      for (const seg of segs) {
        const first = firstStyle.get(seg);
        if (first === undefined) continue;
        const spaces = (seg.textContent!.trim().match(/ /g) ?? []).length;
        worst = Math.max(worst, Math.abs(wordSpacing(seg.style.cssText) - wordSpacing(first)) * spaces);
      }
      out[lang] = { enhanced: p.hasAttribute("data-justif"), worstCorrectionPx: worst, lines: segs.length };
      c.destroy();
      p.remove();
    }
    return out;
  }, FI_PROSE);
  expect(r.en!.enhanced && r.tr!.enhanced, "test precondition: both enhanced").toBe(true);
  expect(r.en!.lines, "test precondition: several lines").toBeGreaterThan(2);
  // Without the paragraph's language the model misses a Turkish line by about
  // 20px here, the width of the ligatures the language forbids. What is left
  // either way (about 1px on an English line) is the ordinary residual the
  // correction pass exists for.
  expect(r.tr!.worstCorrectionPx).toBeLessThan(2);
  expect(r.en!.worstCorrectionPx).toBeLessThan(2);
});
