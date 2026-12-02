import { expect, type Page, test } from "@playwright/test";
import { enhance, openFixture, waitForQuiescence } from "./helpers/fixture.js";
import { readGeometry } from "./helpers/geometry.js";

/**
 * Re-layout after the page around a paragraph changes: the ResizeObserver path,
 * wrap-guarantee corrections parked for later and the drain that runs them,
 * and scroll anchoring through a re-layout.
 */

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

test("content-visibility paragraphs get corrected when scrolled into view", async ({ page }) => {
  // A far-below-viewport content-visibility:auto paragraph MAY be
  // layout-skipped at enhance time (headless engines differ, so this test
  // deliberately does not assert that skipping happens). What it verifies:
  // justif parks the measured wrap-guarantee correction for such a
  // paragraph, and the viewport observers promote and measure it as the
  // paragraph is approached — after scrolling it into view, the correction
  // has run and all non-last lines are flush.
  const enhanced = await page.evaluate(async () => {
    const spacer = document.createElement("div");
    spacer.id = "cv-spacer";
    spacer.style.height = "300vh";
    const p = document.createElement("p");
    p.id = "cv-far";
    p.style.cssText = "content-visibility:auto;contain-intrinsic-size:auto 8em;width:416px";
    p.textContent =
      "In olden times when wishing still helped one, there lived a king whose " +
      "daughters were all beautiful; and the youngest was so beautiful that the " +
      "sun itself, which has seen so much, was astonished whenever it shone in " +
      "her face, and the well was deep, so deep that the bottom could not be seen.";
    const host = document.getElementById("host")!;
    host.append(spacer, p);
    const j = window.__justif;
    j.controller?.destroy();
    j.controller = j.justify(p, { expansion: false });
    await j.controller.ready;
    p.scrollIntoView({ block: "center" });
    return p.hasAttribute("data-justif");
  });
  // Reveal → IntersectionObserver → correction slice: wait until the
  // paragraph's DOM stops mutating instead of sleeping a fixed 400ms.
  await waitForQuiescence(page, "#cv-far");
  const r = await page.evaluate(() => {
    const p = document.getElementById("cv-far")!;
    const g = window.__justifLines(p);
    let worst = 0;
    for (const line of g.lines.slice(0, -1)) {
      worst = Math.max(worst, g.contentRight - line.right);
    }
    window.__justif.controller!.destroy();
    window.__justif.controller = null;
    document.getElementById("cv-spacer")!.remove();
    p.remove();
    window.scrollTo(0, 0);
    return { rows: g.lines.length, worst };
  });
  expect(enhanced).toBe(true);
  expect(r.rows).toBeGreaterThan(2);
  // After reveal, non-last lines are flush (correction ran, pad removed).
  expect(r.worst).toBeLessThan(1.5);
});

test("resize re-layouts through the ResizeObserver fast path", async ({ page }) => {
  await enhance(page, {
    hyphenate: true,
    protrusion: false,
    hangingPunctuation: "none",
    expansion: false,
  });
  const before = await readGeometry(page);
  await page.evaluate(() => {
    document.getElementById("host")!.style.width = "340px";
  });
  await page.waitForFunction(() => {
    // First visual line flush again = re-layout landed for the new width.
    const g = window.__justifLines(document.querySelector("#host p")!);
    const first = g.lines[0];
    return first !== undefined && Math.abs(first.right - g.contentRight) < 0.5;
  });
  const after = await readGeometry(page);
  expect(after).not.toEqual(before);
  for (const para of after) {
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

test("transformed resize measurements stay in one coordinate space", async ({ page }) => {
  await openFixture(page);
  const r = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    host.replaceChildren();
    const wrapper = document.createElement("div");
    wrapper.style.cssText = "transform:scale(1.5);transform-origin:top left";
    const p = document.createElement("p");
    p.style.cssText = "box-sizing:border-box;width:400px;padding:10px;font:17px/1.4 Georgia,serif";
    p.textContent =
      "A transformed paragraph must keep ResizeObserver and correction geometry in the same " +
      "coordinate space without acquiring an unrelated intrinsic-size guard after every resize.";
    wrapper.append(p);
    host.append(wrapper);
    let relayouts = 0;
    let resolveResize!: () => void;
    const resized = new Promise<void>((resolve) => {
      resolveResize = resolve;
    });
    const controller = window.__justif.justify(p, {
      protrusion: false,
      expansion: false,
      tracking: false,
      onRelayout() {
        relayouts++;
        if (relayouts === 2) resolveResize();
      },
    });
    await controller.ready;
    const styleHistory: Array<string | null> = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) styleHistory.push(record.oldValue);
    });
    observer.observe(p, { attributes: true, attributeFilter: ["style"], attributeOldValue: true });
    const before = p.getBoundingClientRect().width;
    p.style.width = "360px";
    await resized;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    observer.disconnect();
    // Let the correction pass settle before reading where lines end.
    for (let previous = p.innerHTML, i = 0; i < 16; i++) {
      await new Promise((resolve) => setTimeout(resolve, 120));
      if (p.innerHTML === previous) break;
      previous = p.innerHTML;
    }
    // Line ends in the paragraph's own CSS pixels, relative to its content
    // edge: client rects are 1.5x those.
    const rect = p.getBoundingClientRect();
    const scale = rect.width / p.offsetWidth;
    const style = getComputedStyle(p);
    const contentRight =
      rect.right - (parseFloat(style.paddingRight) + parseFloat(style.borderRightWidth)) * scale;
    const lines = window.__justifLines(p).lines;
    const context = document.createElement("canvas").getContext("2d")!;
    context.font = style.font;
    return {
      before,
      after: rect.width,
      minWidth: getComputedStyle(p).minWidth,
      inlineMinWidth: p.style.minWidth,
      enhanced: p.hasAttribute("data-justif"),
      probed: styleHistory.some((style) => style?.includes("min-width") === true),
      lineCount: lines.length,
      setLineOffsets: lines.slice(0, -1).map((line) => (line.right - contentRight) / scale),
      minWordSpacing: Math.min(
        ...[...p.querySelectorAll<HTMLElement>(".justif-seg")].map((seg) =>
          parseFloat(getComputedStyle(seg).wordSpacing),
        ),
      ),
      spacePx: context.measureText(" ").width,
    };
  });

  expect(r.before).toBeCloseTo(600, 1);
  expect(r.after).toBeCloseTo(540, 1);
  expect(r.enhanced).toBe(true);
  expect(r.minWidth).toBe("0px");
  expect(r.inlineMinWidth).toBe("");
  expect(r.probed).toBe(false);
  // Set to the 340px measure it has in its own pixels, not to the 510px its
  // client rect shows: flush, without squeezing spaces to get there.
  expect(r.lineCount).toBeGreaterThan(2);
  for (const offset of r.setLineOffsets) expect.soft(Math.abs(offset)).toBeLessThan(0.5);
  expect(r.minWordSpacing).toBeGreaterThanOrEqual(-r.spacePx / 3 - 0.05);
});

test("observeResize:false applies wrap-guarantee corrections before returning", async ({
  page,
}) => {
  // Regression: the viewport IntersectionObservers were registered only when
  // resize observation was on, so with observeResize: false every correction
  // parked forever. The synchronous viewport seed now corrects visible lines
  // before justify() returns; later observer delivery must leave them alone.
  const atReturn = await page.evaluate(() => {
    const j = window.__justif;
    j.controller?.destroy();
    j.controller = j.justify(document.querySelectorAll("#host p"), {
      hyphenate: j.hyphenateEnUS,
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
      observeResize: false,
    });
    return document.getElementById("host")!.innerHTML;
  });
  // "They ran" is a DOM fact: every body line's provisional −1.5px wrap-safety
  // pad was replaced by a measured margin. The two that remain are the
  // paragraph endings, ragged by design and outside the correction window.
  expect(atReturn.match(/-1\.5px/g)?.length ?? 0).toBe(2);
  await page.evaluate(() => window.__justif.controller!.ready);
  await waitForQuiescence(page);
  const settled = await page.evaluate(() => document.getElementById("host")!.innerHTML);
  expect(settled).toBe(atReturn);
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

test("refresh() during queued corrections does not strand stale entries", async ({ page }) => {
  // Regression: a resize queues sliced patches whose corrections drain in
  // trailing rAF slices; refresh() re-patches every paragraph, detaching the
  // queued entries' segment DOM. Stale detached pendings used to survive the
  // re-patch, clobber the fresh entries, and re-park forever (detached nodes
  // measure all-zero rects, classifying as "hidden") — poisoning the
  // correction queue for every later resize.
  await enhance(page, {
    hyphenate: true,
    protrusion: false,
    hangingPunctuation: "none",
    expansion: false,
  });
  await waitForQuiescence(page);
  await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const before = host.innerHTML;
    host.style.width = "340px";
    // Interpose refresh() in the rAF phase of the frame right AFTER the
    // resize patches land: their corrections are queued for that frame's
    // trailing slice, which runs after this callback (rAF callbacks fire in
    // registration order) — exactly the window the regression needed.
    await new Promise<void>((resolve) => {
      let frames = 0;
      const tick = (): void => {
        if (host.innerHTML !== before || ++frames > 60) {
          window.__justif.controller!.refresh();
          resolve();
        } else {
          requestAnimationFrame(tick);
        }
      };
      requestAnimationFrame(tick);
    });
  });
  await waitForQuiescence(page);
  const expectFlush = async (): Promise<void> => {
    for (const para of await readGeometry(page)) {
      expect(para.lines.length).toBeGreaterThan(3);
      for (const line of para.lines) {
        if (line.last) continue;
        expect
          .soft(
            Math.abs(line.right - para.contentRight),
            `${para.paragraph}: "${line.text.slice(0, 40)}"`,
          )
          .toBeLessThan(1.5);
      }
    }
  };
  await expectFlush();
  // A second resize must also settle flush: the queue was not poisoned by
  // detached-node entries left over from the interposed refresh.
  await page.evaluate(() => {
    document.getElementById("host")!.style.width = "300px";
  });
  await waitForQuiescence(page);
  await expectFlush();
});

test("resize keeps visible text scroll-anchored (no bounce)", async ({ page }) => {
  // Regression: viewport-first slicing lands off-screen patches frames
  // later, changing heights ABOVE the viewport — without per-slice scroll
  // anchoring the visible text bounced by 100+px moments after each width
  // change. (Native browser anchoring can't help: patches replace the
  // anchor node's contents.)
  await page.evaluate(() => {
    // ~40 paragraphs = several viewports tall.
    const host = document.getElementById("host")!;
    const originals = [...host.querySelectorAll("p")];
    for (let i = 0; i < 19; i++) {
      for (const p of originals) {
        const clone = p.cloneNode(true) as HTMLElement;
        clone.removeAttribute("id");
        for (const el of clone.querySelectorAll("[id]")) el.removeAttribute("id");
        host.append(clone);
      }
    }
  });
  await enhance(page, { hyphenate: true });
  await page.evaluate(() =>
    window.scrollTo(0, (document.documentElement.scrollHeight - window.innerHeight) / 2),
  );
  // Scrolling promotes parked far-paragraph corrections; let them settle.
  await waitForQuiescence(page);
  const r = await page.evaluate(async () => {
    // The user-tracked element: first paragraph whose TOP is inside the
    // viewport (the same rule the library's slice anchoring uses).
    const anchor = [...document.querySelectorAll<HTMLElement>("#host p")].find((p) => {
      const top = p.getBoundingClientRect().top;
      return top >= 0 && top < window.innerHeight;
    });
    if (anchor === undefined) throw new Error("no paragraph top inside the viewport");
    const initialTop = anchor.getBoundingClientRect().top;
    const scrolled = window.scrollY;
    document.getElementById("host")!.style.width = "340px";
    let worst = 0;
    const t0 = performance.now();
    while (performance.now() - t0 < 800) {
      await new Promise((res) => setTimeout(res, 50));
      worst = Math.max(worst, Math.abs(anchor.getBoundingClientRect().top - initialTop));
    }
    return { scrolled, worst };
  });
  expect(r.scrolled, "test precondition: mid-document scroll position").toBeGreaterThan(1000);
  // A line-height-ish bound: the uncompensated bug produced 100+px jumps.
  expect(r.worst).toBeLessThan(30);
  // Fresh page per test, but leave the fixture as found anyway.
  await page.evaluate(() => {
    document.getElementById("host")!.style.width = "";
    window.scrollTo(0, 0);
  });
});

// ---------------------------------------------------------------------------
// Resize drain
// ---------------------------------------------------------------------------

/** A paragraph opening with a floated element, appended to #host. */
const FLOAT_PARAGRAPH_CSS = `
  #drain-float { width: 356px; margin: 0; font: 17.6px/24px Georgia, serif; text-align: justify; }
  #drain-float > .marker {
    float: left; box-sizing: border-box; width: 25%; height: var(--float-height, 76px);
    margin-right: 8px; background: #ddd;
  }
  #drain-float .pct { display: inline-block; width: 12%; height: 10px; background: #f99; }
`;

const FLOAT_PARAGRAPH_PROSE =
  "Among the numerous advantages promised by a well constructed Union, none " +
  "deserves to be more accurately developed than its tendency to break and " +
  "control the violence of faction. The careful setting of every line makes " +
  "the relationship visible.";

test("a paragraph removed while its float re-layout is queued is not re-laid out", async ({
  page,
}) => {
  const r = await page.evaluate(
    async ([css, prose]) => {
      // Viewport reports are delivered by hand, and animation frames run only
      // when flushed, so the removal lands between queueing and draining.
      const observers: Array<{
        options: IntersectionObserverInit | undefined;
        callback: IntersectionObserverCallback;
      }> = [];
      const RealIO = window.IntersectionObserver;
      window.IntersectionObserver = class {
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          observers.push({ options, callback });
        }
        observe() {}
        unobserve() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      } as unknown as typeof IntersectionObserver;

      const style = document.createElement("style");
      style.textContent = css;
      document.head.append(style);
      const p = document.createElement("p");
      p.id = "drain-float";
      p.innerHTML = `<span class="marker"></span>${prose}`;
      document.getElementById("host")!.replaceChildren(p);
      const relayouts: boolean[] = [];
      const c = window.__justif.justify([p], {
        onRelayout: (el: HTMLElement) => relayouts.push(el.isConnected),
      });
      window.IntersectionObserver = RealIO;
      await c.ready;
      await new Promise((r) => setTimeout(r, 300));
      const enhanced = p.hasAttribute("data-justif");

      const frames: FrameRequestCallback[] = [];
      const realRaf = window.requestAnimationFrame;
      window.requestAnimationFrame = (cb) => {
        frames.push(cb);
        return frames.length;
      };
      try {
        relayouts.length = 0;
        // Only the float changes: its resize observer queues a float re-layout.
        p.style.setProperty("--float-height", "124px");
        const deadline = performance.now() + 2000;
        while (frames.length === 0 && performance.now() < deadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        const queued = frames.length > 0;
        p.remove();
        const view = observers.find((o) => o.options?.rootMargin !== undefined)!;
        view.callback(
          [{ target: p, isIntersecting: false } as unknown as IntersectionObserverEntry],
          view as unknown as IntersectionObserver,
        );
        for (let i = 0; i < 10 && frames.length > 0; i++) {
          for (const cb of frames.splice(0)) cb(performance.now());
        }
        return { enhanced, queued, relayouts: [...relayouts] };
      } finally {
        window.requestAnimationFrame = realRaf;
        c.destroy();
      }
    },
    [FLOAT_PARAGRAPH_CSS, FLOAT_PARAGRAPH_PROSE] as const,
  );
  expect(r.enhanced).toBe(true);
  expect(r.queued, "test precondition: the float resize queued a drain slice").toBe(true);
  expect(r.relayouts).toEqual([]);
});

test("onRelayout fires once per paragraph when a float flush re-breaks it", async ({ page }) => {
  const r = await page.evaluate(
    async ([css, prose]) => {
      const style = document.createElement("style");
      // A fixed-width float, so only the object below changes with the width.
      style.textContent = `${css} #drain-float > .marker { width: 89px; }`;
      document.head.append(style);
      const p = document.createElement("p");
      p.id = "drain-float";
      // The percentage-width object changes size with the paragraph, so the
      // correction read after each re-break finds it resized and re-breaks
      // again inside the same flush.
      const words = prose.split(" ");
      words.splice(30, 0, '<span class="pct"></span>');
      p.innerHTML = `<span class="marker"></span>${words.join(" ")}`;
      document.getElementById("host")!.replaceChildren(p);
      /** Calls made in one synchronous turn share a turn number. */
      let turn = 0;
      let turnOpen = false;
      const turns: number[] = [];
      let skipped = "";
      const c = window.__justif.justify([p], {
        onRelayout: () => {
          if (!turnOpen) {
            turnOpen = true;
            queueMicrotask(() => {
              turn++;
              turnOpen = false;
            });
          }
          turns.push(turn);
        },
        onSkip: (_p: HTMLElement, why: string) => {
          skipped = why;
        },
      });
      await c.ready;
      await new Promise((r) => setTimeout(r, 300));
      turns.length = 0;
      for (const width of [340, 320, 350]) {
        p.style.width = `${width}px`;
        await new Promise((r) => setTimeout(r, 200));
      }
      const enhanced = p.hasAttribute("data-justif");
      c.destroy();
      const perTurn = new Map<number, number>();
      for (const t of turns) perTurn.set(t, (perTurn.get(t) ?? 0) + 1);
      return { enhanced, skipped, calls: turns.length, worst: Math.max(0, ...perTurn.values()) };
    },
    [FLOAT_PARAGRAPH_CSS, FLOAT_PARAGRAPH_PROSE] as const,
  );
  expect(r.skipped).toBe("");
  expect(r.enhanced).toBe(true);
  expect(r.calls).toBeGreaterThanOrEqual(3);
  expect(r.worst).toBe(1);
});

/** ~40 paragraphs in #host: several screens of text. */
async function lengthenHost(page: Page): Promise<void> {
  await page.evaluate(() => {
    const host = document.getElementById("host")!;
    const originals = [...host.querySelectorAll("p")];
    for (let i = 0; i < 19; i++) {
      for (const p of originals) {
        const clone = p.cloneNode(true) as HTMLElement;
        clone.removeAttribute("id");
        for (const el of clone.querySelectorAll("[id]")) el.removeAttribute("id");
        host.append(clone);
      }
    }
  });
}

test("resize keeps text in a scrolling pane anchored, and leaves the window alone", async ({
  page,
}) => {
  // The window test's app-shell counterpart: the article scrolls inside an
  // overflow:auto pane, and the window scrolls too (a header and a footer
  // outside the pane), so compensating the wrong scroller shows up in both.
  await page.evaluate(() => {
    const host = document.getElementById("host")!;
    const pane = document.createElement("div");
    pane.id = "pane";
    pane.style.cssText = "height: 500px; overflow: auto; margin-top: 300px;";
    host.before(pane);
    pane.append(host);
    const footer = document.createElement("div");
    footer.style.height = "3000px";
    pane.after(footer);
  });
  await lengthenHost(page);
  await enhance(page, { hyphenate: true });
  await page.evaluate(() => {
    window.scrollTo(0, 200);
    const pane = document.getElementById("pane")!;
    pane.scrollTop = (pane.scrollHeight - pane.clientHeight) / 2;
  });
  await waitForQuiescence(page);
  const r = await page.evaluate(async () => {
    const pane = document.getElementById("pane")!;
    const paneTop = () => pane.getBoundingClientRect().top + pane.clientTop;
    const anchor = [...document.querySelectorAll<HTMLElement>("#host p")].find((p) => {
      const top = p.getBoundingClientRect().top - paneTop();
      return top >= 0 && top < pane.clientHeight;
    });
    if (anchor === undefined) throw new Error("no paragraph top inside the pane");
    const offset = () => anchor.getBoundingClientRect().top - paneTop();
    const initial = offset();
    const scrolled = pane.scrollTop;
    const windowBefore = window.scrollY;
    document.getElementById("host")!.style.width = "340px";
    let worst = 0;
    let windowMoved = 0;
    const t0 = performance.now();
    while (performance.now() - t0 < 800) {
      await new Promise((res) => setTimeout(res, 50));
      worst = Math.max(worst, Math.abs(offset() - initial));
      windowMoved = Math.max(windowMoved, Math.abs(window.scrollY - windowBefore));
    }
    return { scrolled, windowBefore, worst, windowMoved };
  });
  expect(r.scrolled, "test precondition: mid-pane scroll position").toBeGreaterThan(1000);
  expect(r.windowBefore, "test precondition: the window is scrolled too").toBe(200);
  expect(r.worst).toBeLessThan(30);
  expect(r.windowMoved).toBe(0);
});
