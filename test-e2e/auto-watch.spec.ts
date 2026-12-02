import { expect, type Page, test } from "@playwright/test";

/**
 * The drop-in's CSS watcher, judged by what the HOST PAGE can observe.
 *
 * The watcher has to notice style changes under an enhancement, and it must do
 * that without changing anything a page script can see about standard
 * properties: their computed values, the transition events they raise, and the
 * author's own transitions all have to read exactly as they would without the
 * script. Only the `--justif-*` properties are justif's to animate.
 */

/** Serve `body` as a page at /auto-watch.html and open it. */
async function open(page: Page, body: string): Promise<void> {
  await page.route("**/auto-watch.html", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><meta charset="utf-8">${body}`,
    }),
  );
  await page.goto("/auto-watch.html");
}

/** Wait for the boot, and skip where the engine cannot carry live updates. */
async function bootLive(page: Page): Promise<void> {
  await page.waitForFunction(() => window.justif !== undefined);
  await page.evaluate(() => window.justif!.booted);
  const live = await page.evaluate(
    () =>
      typeof CSS.registerProperty === "function" &&
      CSS.supports("transition-behavior", "allow-discrete"),
  );
  test.skip(!live, "engine lacks @property or allow-discrete: no watcher to drive");
}

/** Let `count` frames pass in the page. */
function frames(page: Page, count: number): Promise<void> {
  return page.evaluate(async (n) => {
    for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame);
  }, count);
}

/**
 * Count the re-reads the watcher asks for, by wrapping every controller's
 * `rescan`. The page itself never calls it in these tests, so every call is the
 * watcher's (or `reconfigure()`'s, where a test calls that).
 */
async function countRescans(page: Page): Promise<void> {
  await page.evaluate(() => {
    const global = window as Window & { __rescans?: string[][] };
    global.__rescans = [];
    for (const controller of window.justif!.controllers) {
      const original = controller.rescan.bind(controller);
      controller.rescan = (targets) => {
        global.__rescans!.push(targets === undefined ? ["*"] : [...targets].map((p) => p.id));
        return original(targets);
      };
    }
  });
}

function rescans(page: Page): Promise<string[][]> {
  return page.evaluate(() => (window as Window & { __rescans?: string[][] }).__rescans!);
}

const PROSE =
  "The extraordinarily complicated development of unquestionably international " +
  "typographical conventions demonstrates considerable responsibility throughout " +
  "contemporary civilization.";

const COLUMN_STYLE = `<style>
  .col p { width: 230px; font: 17px/1.45 Georgia, serif; text-align: justify; margin: 0 0 1em }
  .col.big p { font: 24px/1.5 monospace }
  .nohyph { hyphens: none }
</style>`;

/** Font size and family of the first rendered segment, or null if none. */
function segmentFont(page: Page, id: string) {
  return page.evaluate((pid) => {
    const seg = document.querySelector<HTMLElement>(`#${pid} .justif-seg`);
    if (seg === null) return null;
    const cs = getComputedStyle(seg);
    return { size: cs.fontSize, family: cs.fontFamily };
  }, id);
}

function hyphenCount(page: Page, id: string): Promise<number> {
  return page.evaluate((pid) => document.querySelectorAll(`#${pid} .justif-hyphen`).length, id);
}

test("a class change reads back its new font synchronously", async ({ page }) => {
  await open(
    page,
    `${COLUMN_STYLE}
    <div class="col" id="col">
      <p id="enhanced">${PROSE}</p>
      <p id="declined">${PROSE} Press <kbd style="margin: 0 4px">Enter</kbd> now.</p>
    </div>
    <script type="module" src="/dist/auto.js"></script>`,
  );
  await bootLive(page);
  const read = await page.evaluate(() => {
    const before = window.justif!.controllers[0]!.managed.map((p) => p.id);
    document.getElementById("col")!.classList.add("big");
    // The same task: a host script toggling a theme and measuring at once.
    const now = (id: string) => {
      const cs = getComputedStyle(document.getElementById(id)!);
      return { size: cs.fontSize, family: cs.fontFamily, lineHeight: cs.lineHeight };
    };
    return { managed: before, enhanced: now("enhanced"), declined: now("declined") };
  });
  // The premise: one paragraph enhanced, one left native.
  expect(read.managed).toEqual(["enhanced"]);
  const expected = { size: "24px", family: "monospace", lineHeight: "36px" };
  expect(read.enhanced).toEqual(expected);
  expect(read.declined).toEqual(expected);
});

test("no transition event reaches the page from the watcher", async ({ page }) => {
  await open(
    page,
    `${COLUMN_STYLE}
    <div class="col" id="col">
      <p id="p1">${PROSE}</p>
      <p id="p2">${PROSE}</p>
    </div>
    <script type="module" src="/dist/auto.js"></script>`,
  );
  await bootLive(page);
  await page.evaluate(() => {
    const global = window as Window & { __bubbled?: string[]; __captured?: string[] };
    global.__bubbled = [];
    global.__captured = [];
    for (const type of ["transitionrun", "transitionstart", "transitionend", "transitioncancel"]) {
      document.addEventListener(type, (event) => {
        global.__bubbled!.push(`${type} ${(event as TransitionEvent).propertyName}`);
      });
      document.addEventListener(
        type,
        (event) => {
          global.__captured!.push(`${type} ${(event as TransitionEvent).propertyName}`);
        },
        { capture: true },
      );
    }
  });

  // A standard-property change through a class, then a configuration change
  // through the cascade, each given time to be answered.
  await countRescans(page);
  await page.evaluate(() => document.getElementById("col")!.classList.add("big"));
  await expect.poll(() => segmentFont(page, "p1")).toEqual({ size: "24px", family: "monospace" });
  // The segments inherit the new font the moment the class applies, so the poll
  // above does not wait for the re-read that answers it. That re-read runs with
  // transitions fenced off, and in Chromium a `--justif-*` change made before it
  // lands inside the fence. The watcher still applies it, from its comparison,
  // but its transition never runs, which leaves this test no events to check.
  // Waiting for the re-read keeps the two changes apart, as this test means them to be.
  await expect.poll(async () => (await rescans(page)).flat()).toContain("p2");
  await page.evaluate(() =>
    document.getElementById("p2")!.style.setProperty("--justif-tracking", "none"),
  );
  await expect.poll(() => page.evaluate(() => window.justif!.controllers.length)).toBe(2);
  await frames(page, 4);

  const seen = await page.evaluate(() => {
    const global = window as Window & { __bubbled?: string[]; __captured?: string[] };
    return { bubbled: global.__bubbled!, captured: global.__captured! };
  });
  // Nothing at all bubbles out: there are no standard-property transitions any
  // more, and the `--justif-*` ones stop at the paragraph they ran on.
  expect(seen.bubbled).toEqual([]);
  // A capture listener above the paragraph runs before that, so it does see the
  // configuration signal, and only that.
  expect(seen.captured.length).toBeGreaterThan(0);
  for (const entry of seen.captured) expect(entry).toMatch(/^transition\w+ --justif-tracking$/);
});

test("an author transition on a watched paragraph keeps its timing and its events", async ({
  page,
}) => {
  await open(
    page,
    `${COLUMN_STYLE}
    <style>#p { transition: color 300ms linear } #p.red { color: rgb(255, 0, 0) }</style>
    <div class="col" id="col"><p id="p">${PROSE}</p></div>
    <script type="module" src="/dist/auto.js"></script>`,
  );
  await bootLive(page);
  const result = await page.evaluate(async () => {
    const p = document.getElementById("p")!;
    const events: string[] = [];
    let elapsed = -1;
    let resolveEnded!: () => void;
    const ended = new Promise<void>((resolve) => {
      resolveEnded = resolve;
    });
    for (const type of ["transitionrun", "transitionstart", "transitionend", "transitioncancel"]) {
      document.addEventListener(type, (event) => {
        const e = event as TransitionEvent;
        events.push(`${type} ${e.propertyName}`);
        if (type === "transitionend") {
          elapsed = e.elapsedTime;
          resolveEnded();
        }
      });
    }
    const cs = getComputedStyle(p);
    const declared = { property: cs.transitionProperty, duration: cs.transitionDuration };
    const start = performance.now();
    p.classList.add("red");
    await new Promise((resolve) => setTimeout(resolve, 120));
    const midway = cs.color;
    await ended;
    return { declared, events, elapsed, midway, took: performance.now() - start };
  });
  expect(result.declared).toEqual({ property: "color", duration: "0.3s" });
  expect(result.events).toEqual([
    "transitionrun color",
    "transitionstart color",
    "transitionend color",
  ]);
  expect(result.elapsed).toBeCloseTo(0.3, 5);
  // Still interpolating part of the way through: the author's 300ms, not ours.
  expect(result.midway).not.toBe("rgb(255, 0, 0)");
  expect(result.midway).not.toBe("rgb(0, 0, 0)");
  expect(result.took).toBeGreaterThan(250);
});

test("a paragraph with its own transition still follows a font change", async ({ page }) => {
  await open(
    page,
    `${COLUMN_STYLE}
    <style>#p { transition: color 300ms linear }</style>
    <div class="col" id="col"><p id="p">${PROSE}</p></div>
    <script type="module" src="/dist/auto.js"></script>`,
  );
  await bootLive(page);
  expect(await segmentFont(page, "p")).toEqual({ size: "17px", family: "Georgia, serif" });
  await page.evaluate(() => document.getElementById("col")!.classList.add("big"));
  await expect.poll(() => segmentFont(page, "p")).toEqual({ size: "24px", family: "monospace" });
});

test("a class toggle that moves the font re-justifies, and the page goes quiet", async ({
  page,
}) => {
  await open(
    page,
    `${COLUMN_STYLE}
    <div class="col" id="col"><p id="p1">${PROSE}</p><p id="p2">${PROSE}</p></div>
    <script type="module" src="/dist/auto.js"></script>`,
  );
  await bootLive(page);
  await countRescans(page);
  await page.evaluate(() => document.getElementById("col")!.classList.add("big"));
  await expect.poll(() => segmentFont(page, "p1")).toEqual({ size: "24px", family: "monospace" });
  expect(await segmentFont(page, "p2")).toEqual({ size: "24px", family: "monospace" });
  await page.waitForTimeout(400);
  // Answered by one pass over both paragraphs, and nothing after it.
  expect(await rescans(page)).toEqual([["p1", "p2"]]);
  // And back.
  await page.evaluate(() => document.getElementById("col")!.classList.remove("big"));
  await expect
    .poll(() => segmentFont(page, "p1"))
    .toEqual({ size: "17px", family: "Georgia, serif" });
});

test("a --justif-* change through the cascade regroups by itself", async ({ page }) => {
  await open(
    page,
    `${COLUMN_STYLE}
    <style>.loose { --justif-tracking: none }</style>
    <div class="col" id="col"><p id="p1">${PROSE}</p><p id="p2">${PROSE}</p></div>
    <script type="module" src="/dist/auto.js"></script>`,
  );
  await bootLive(page);
  const groups = () =>
    page.evaluate(() =>
      window.justif!.controllers.map((c) => c.managed.map((p) => p.id).join(",")).sort(),
    );
  expect(await groups()).toEqual(["p1,p2"]);
  await page.evaluate(() => document.getElementById("p2")!.classList.add("loose"));
  await expect.poll(groups).toEqual(["p1", "p2"]);
  await page.evaluate(() => document.getElementById("p2")!.classList.remove("loose"));
  await expect.poll(groups).toEqual(["p1,p2"]);
});

/** The paragraphs each controller manages, one comma-joined entry per controller. */
function groupsOf(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    window.justif!.controllers.map((c) => c.managed.map((p) => p.id).join(",")).sort(),
  );
}

/**
 * A `--justif-*` change is heard through the transition it starts. A re-read
 * turns transitions off on the paragraphs it reads, and an element with no box
 * runs none, so a change can land where its transition never runs: it is
 * cancelled before its first event, or the value moves while nothing may
 * transition it. Each case below changes one paragraph's configuration at such
 * a moment, in the same task as whatever opens it, and the paragraphs must
 * still regroup by themselves, then go quiet.
 */
const UNHEARD_CHANGES: Array<{ when: string; style?: string; change: () => Promise<void> | void }> =
  [
    {
      // Both changes reach the watcher's next pass together: the font change is
      // re-read with transitions fenced off, which in Chromium cancels the
      // `--justif-*` transition before it has raised anything.
      when: "in the same task as a font change",
      change: () => {
        document.getElementById("col")!.classList.add("big");
        document.getElementById("p2")!.style.setProperty("--justif-tracking", "none");
      },
    },
    {
      // The page's own re-read, synchronous: its fence comes down in this task.
      when: "just before the page's own rescan()",
      change: () => {
        document.getElementById("col")!.classList.add("big");
        document.getElementById("p2")!.style.setProperty("--justif-tracking", "none");
        window.justif!.controllers[0]!.rescan();
      },
    },
    {
      // No standard change at all: the fence here is the one a re-read puts up
      // to lift the engine's own `hyphens` declaration and read the author's.
      // And a CSSOM edit, which no observer hears, so the fence is the only
      // signal the change comes with.
      when: "just before a re-read lifts the engine's declarations",
      style: '<style>.col p { hyphens: auto }</style><style id="config">#p2 {}</style>',
      change: () => {
        if (document.getElementById("p2")!.style.getPropertyValue("hyphens") !== "manual") {
          throw new Error("premise: the engine's own hyphens declaration is in place");
        }
        const sheet = (document.getElementById("config") as HTMLStyleElement).sheet!;
        (sheet.cssRules[0] as CSSStyleRule).style.setProperty("--justif-tracking", "none");
        window.justif!.controllers[0]!.rescan();
      },
    },
    {
      // reconfigure() reads the configuration while the change's own transition
      // has not run yet, then re-reads the font change behind a fence.
      when: "just before reconfigure()",
      change: () => {
        document.getElementById("p2")!.style.setProperty("--justif-tracking", "none");
        document.getElementById("col")!.classList.add("big");
        void window.justif!.reconfigure();
      },
    },
    {
      // Nothing transitions on an element that is not rendered, and showing it
      // again compares no before-change value with the new one.
      when: "while the paragraph is not rendered",
      change: async () => {
        const col = document.getElementById("col")!;
        const frame = () => new Promise(requestAnimationFrame);
        col.style.display = "none";
        await frame();
        await frame();
        document.getElementById("p2")!.style.setProperty("--justif-tracking", "none");
        await frame();
        await frame();
        col.style.display = "";
      },
    },
  ];

for (const { when, style, change } of UNHEARD_CHANGES) {
  test(`a --justif-* change ${when} still regroups`, async ({ page }) => {
    await open(
      page,
      `${COLUMN_STYLE}${style ?? ""}
      <div class="col" id="col"><p id="p1">${PROSE}</p><p id="p2">${PROSE}</p></div>
      <script type="module" src="/dist/auto.js"></script>`,
    );
    await bootLive(page);
    expect(await groupsOf(page)).toEqual(["p1,p2"]);
    await page.evaluate(change);
    await expect.poll(() => groupsOf(page)).toEqual(["p1", "p2"]);
    // Applied once, and then nothing: no re-read and no reconciliation.
    await frames(page, 10);
    await countRescans(page);
    await page.waitForTimeout(1000);
    expect(await rescans(page)).toEqual([]);
  });
}

test("a media query that moves the font follows a viewport change", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 700 });
  await open(
    page,
    `${COLUMN_STYLE}
    <style>@media (max-width: 800px) { .col p { font-size: 20px } }</style>
    <div class="col" id="col"><p id="p">${PROSE}</p></div>
    <script type="module" src="/dist/auto.js"></script>`,
  );
  await bootLive(page);
  expect((await segmentFont(page, "p"))?.size).toBe("17px");
  await page.setViewportSize({ width: 700, height: 700 });
  await expect.poll(async () => (await segmentFont(page, "p"))?.size).toBe("20px");
});

test("a change transitioned on an ancestor is read once, at its settled value", async ({
  page,
}) => {
  await open(
    page,
    `${COLUMN_STYLE}
    <style>.col { transition: font-size 250ms linear; font-size: 16px }
      .col p { font-size: 1em } .col.grown { font-size: 22px }</style>
    <div class="col" id="col"><p id="p">${PROSE}</p></div>
    <script type="module" src="/dist/auto.js"></script>`,
  );
  await bootLive(page);
  await countRescans(page);
  await page.evaluate(() => document.getElementById("col")!.classList.add("grown"));
  await expect.poll(async () => (await segmentFont(page, "p"))?.size).toBe("22px");
  await page.waitForTimeout(300);
  // One re-read, after the transition ended: none of its intermediate sizes.
  expect(await rescans(page)).toEqual([["p"]]);
});

test("the engine's own masking never reads as an author change", async ({ page }) => {
  // `hyphens: auto` makes every enhanced paragraph carry justif's own `hyphens`
  // declaration, and the short paragraph's opening quote gets a native one-line
  // hang written as `text-indent`. Narrowing the column then promotes it to a full
  // enhancement, which takes the hang off and puts the `hyphens` mask on.
  await open(
    page,
    `${COLUMN_STYLE}
    <style>.col p { hyphens: auto } .col.narrow p { width: 120px }</style>
    <div class="col" id="col">
      <p id="long">${PROSE}</p>
      <p id="short">“Quoted words, briefly.”</p>
    </div>
    <script type="module" src="/dist/auto.js"></script>`,
  );
  await bootLive(page);
  const masks = () =>
    page.evaluate(() => {
      const style = (id: string) => document.getElementById(id)!.style;
      return {
        longHyphens: style("long").getPropertyValue("hyphens"),
        shortIndent: style("short").getPropertyValue("text-indent") !== "",
        shortEnhanced: document.getElementById("short")!.hasAttribute("data-justif"),
      };
    });
  // The premise: both kinds of mask are in place.
  expect(await masks()).toEqual({ longHyphens: "manual", shortIndent: true, shortEnhanced: false });
  await countRescans(page);
  await page.evaluate(() => document.getElementById("col")!.classList.add("narrow"));
  await expect.poll(async () => (await masks()).shortEnhanced).toBe(true);
  await page.waitForTimeout(400);
  expect(await masks()).toEqual({ longHyphens: "manual", shortIndent: false, shortEnhanced: true });
  // A width change is the ResizeObserver's to answer; nothing the engine wrote
  // along the way may come back as a re-read.
  expect(await rescans(page)).toEqual([]);
});

test("an author hyphens change right after a re-read is not swallowed", async ({ page }) => {
  await open(
    page,
    `${COLUMN_STYLE}
    <div class="col" id="col"><p id="a">${PROSE}</p><p id="b">${PROSE}</p></div>
    <script type="module" src="/dist/auto.js"></script>`,
  );
  await bootLive(page);
  expect(await hyphenCount(page, "b")).toBeGreaterThan(0);
  await page.evaluate(() => {
    // The moment the watcher's re-read of #a returns, the author turns
    // hyphenation off on #b. A `hyphens` change landing just after a re-read
    // has to be answered like any other: its timing does not make it justif's.
    const controller = window.justif!.controllers[0]!;
    const original = controller.rescan.bind(controller);
    let armed = true;
    controller.rescan = (targets) => {
      const result = original(targets);
      if (armed) {
        armed = false;
        document.getElementById("b")!.classList.add("nohyph");
      }
      return result;
    };
    document.getElementById("a")!.style.letterSpacing = "0.4px";
  });
  await expect.poll(() => hyphenCount(page, "b")).toBe(0);
  expect(await page.evaluate(() => document.getElementById("b")!.hasAttribute("data-justif"))).toBe(
    true,
  );
});

test("an author's inline write over a masked property is honoured", async ({ page }) => {
  await open(
    page,
    `${COLUMN_STYLE}
    <style>.col p { hyphens: auto }</style>
    <div class="col" id="col"><p id="p">${PROSE}</p></div>
    <script type="module" src="/dist/auto.js"></script>`,
  );
  await bootLive(page);
  // The premise: justif's own declaration covers the author's `auto`.
  expect(
    await page.evaluate(() => document.getElementById("p")!.style.getPropertyValue("hyphens")),
  ).toBe("manual");
  expect(await hyphenCount(page, "p")).toBeGreaterThan(0);
  await page.evaluate(() => {
    document.getElementById("p")!.style.hyphens = "none";
  });
  await expect.poll(() => hyphenCount(page, "p")).toBe(0);
});

test("reconfigure() right after an inline change retries a declined paragraph", async ({
  page,
}) => {
  await open(
    page,
    `${COLUMN_STYLE}
    <div class="col">
      <p id="declined">${PROSE} Press <kbd style="margin: 0 4px">Enter</kbd> now.</p>
    </div>
    <script type="module" src="/dist/auto.js"></script>`,
  );
  await bootLive(page);
  const result = await page.evaluate(() => {
    const declined = document.getElementById("declined")!;
    const controller = window.justif!.controllers[0]!;
    const declinedAtBoot = !controller.managed.includes(declined);
    // Make it eligible, change its paragraph-level styling so a re-read has
    // something to find, and ask for that re-read in the same task.
    declined.querySelector("kbd")!.style.margin = "0";
    declined.style.lineHeight = "1.5";
    void window.justif!.reconfigure();
    return { declinedAtBoot, managedNow: controller.managed.includes(declined) };
  });
  expect(result).toEqual({ declinedAtBoot: true, managedNow: true });
});

/**
 * A long column with an unrelated sibling before it, which a host script
 * animates through its inline style, the way a scroll-linked header or a
 * carousel would. The sibling's parent is `<body>`, so every write reaches every
 * paragraph: a `+` or `~` selector from the header could restyle any of them.
 */
const CHURN_PARAGRAPHS = 640;
const CHURN_PAGE = `${COLUMN_STYLE}
  <style>.wide { letter-spacing: 1px }</style>
  <header id="hdr">Header</header>
  <div class="col">${Array.from(
    { length: CHURN_PARAGRAPHS },
    (_, i) => `<p id="p${i}">${PROSE}</p>`,
  ).join("")}</div>
  <script type="module" src="/dist/auto.js"></script>`;

/** Start animating the header every frame, until `stopChurn`. */
function startChurn(page: Page): Promise<void> {
  return page.evaluate(() => {
    const global = window as Window & { __churn?: boolean };
    global.__churn = true;
    const header = document.getElementById("hdr")!;
    let i = 0;
    const step = () => {
      if (!global.__churn) return;
      header.style.transform = `translateY(${i++ % 7}px)`;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

function stopChurn(page: Page): Promise<void> {
  return page.evaluate(() => {
    (window as Window & { __churn?: boolean }).__churn = false;
  });
}

test(
  "an unrelated per-frame style animation costs at most a slice of comparisons a frame",
  { tag: "@timing" },
  async ({ page }) => {
    test.setTimeout(60_000);
    await open(page, CHURN_PAGE);
    await bootLive(page);
    await frames(page, 30);
    await countRescans(page);
    const churnFrames = 60;
    const reads = await page.evaluate(async (count) => {
      // Every comparison starts with one computed-style read of the paragraph.
      let reads = 0;
      const original = window.getComputedStyle;
      window.getComputedStyle = (el, pseudo) => {
        if (el instanceof HTMLParagraphElement) reads++;
        return original.call(window, el, pseudo);
      };
      const header = document.getElementById("hdr")!;
      for (let i = 0; i < count; i++) {
        header.style.transform = `translateY(${i % 7}px)`;
        await new Promise(requestAnimationFrame);
      }
      for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
      window.getComputedStyle = original;
      return reads;
    }, churnFrames);
    // One whole-page pass for the first write, which follows a quiet spell, then
    // at most 64 paragraphs a frame; the second whole pass allowed is for a
    // machine that stalls the page past a quiet spell mid-run. Uncapped, the
    // watcher compared the whole page at every pass: about 19,000 reads here.
    expect(reads).toBeLessThanOrEqual(2 * CHURN_PARAGRAPHS + (churnFrames + 2) * 64);
    expect(await rescans(page)).toEqual([]);
  },
);

test(
  "a real change during that churn is still found within a second",
  { tag: "@timing" },
  async ({ page }) => {
    test.setTimeout(60_000);
    await open(page, CHURN_PAGE);
    await bootLive(page);
    await startChurn(page);
    await frames(page, 20);
    await countRescans(page);
    const elapsed = await page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const controller = window.justif!.controllers[0]!;
          const target = document.getElementById("p600")!;
          const original = controller.rescan.bind(controller);
          let start = 0;
          controller.rescan = (targets) => {
            if (targets !== undefined && [...targets].includes(target)) {
              resolve(performance.now() - start);
            }
            return original(targets);
          };
          start = performance.now();
          target.classList.add("wide");
        }),
    );
    await frames(page, 30);
    await stopChurn(page);
    // 640 paragraphs at 64 a frame: ten frames, well inside a second.
    expect(elapsed).toBeLessThan(1000);
    expect(await rescans(page)).toEqual([["p600"]]);
  },
);
