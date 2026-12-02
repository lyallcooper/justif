import { expect, test } from "@playwright/test";
import { openFixture } from "./helpers/fixture.js";

/**
 * The drop-in's CSS surface: typography configured through `--justif-*`
 * custom properties, and CSS changes, custom or standard, instant or
 * transitioned, applied without a call.
 */

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

test("auto drop-in: configures typography from CSS custom properties", async ({ page }) => {
  const messages: Array<{ type: string; text: string }> = [];
  page.on("console", (m) => messages.push({ type: m.type(), text: m.text() }));
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });

  const state = await page.evaluate(() => {
    const g = window as Window & {
      justif?: { controllers: Array<{ paragraphs: readonly HTMLElement[] }> };
    };
    // Which paragraphs ended up sharing a controller IS the resolved
    // configuration: the loader groups by (language, effective config).
    const groups = g
      .justif!.controllers.map((c) => c.paragraphs.map((p) => p.id).sort())
      .sort((a, b) => (a[0] ?? "").localeCompare(b[0] ?? ""));
    /** How far the furthest line's ink reaches past the content edge. */
    const overhang = (id: string) => {
      const p = document.getElementById(id)!;
      const cs = getComputedStyle(p);
      const contentRight =
        p.getBoundingClientRect().right -
        parseFloat(cs.paddingRight) -
        parseFloat(cs.borderRightWidth);
      let most = -Infinity;
      for (const seg of p.querySelectorAll<HTMLElement>(".justif-seg")) {
        most = Math.max(most, seg.getBoundingClientRect().right - contentRight);
      }
      return { most: +most.toFixed(2), enhanced: p.hasAttribute("data-justif") };
    };
    return { groups, plain: overhang("plain"), flush: overhang("flush") };
  });

  // Four distinct configurations, and membership shows how each was resolved:
  // inheritance carries the section rule to #inherited; inline style and a
  // higher-specificity class rule both reach all-line-edges; and #as-default
  // (explicitly the library default), #bogus (unparseable), #typo (misspelled
  // property) and #run-scoped (configured on an inline run, which is not a
  // paragraph) all resolve to the default and share ONE controller with #plain.
  expect(state.groups).toEqual([
    ["as-default", "bogus", "plain", "run-scoped", "type-invalid", "typo"],
    ["class-override", "inline-override"],
    ["flush"],
    ["inherited"],
  ]);

  // The options really reach the layout, not just the grouping: #plain and
  // #flush hold identical comma-dense text at the same measure, so the only
  // thing that can differ is the configuration. Compared against each other
  // rather than against an absolute edge, because the wrap guarantee gives every
  // line a sub-pixel pad of its own.
  expect(state.plain.enhanced).toBe(true);
  expect(state.flush.enhanced).toBe(true);
  expect(state.flush.most).toBeLessThan(1);
  expect(state.plain.most).toBeGreaterThan(state.flush.most + 2);

  // An out-of-range value warns once and falls back, rather than failing to
  // enhance; a misspelled property name is reported on the debug channel.
  const warnings = messages.filter((m) => m.type === "warning");
  expect(warnings).toHaveLength(1);
  expect(warnings[0]!.text).toContain("--justif-tracking");
  expect(warnings[0]!.text).toContain("-3%");
  expect(messages.some((m) => m.text.includes("--justif-trakcing"))).toBe(true);

  // Where the properties are registered, a value of the wrong TYPE never reaches
  // the parser: the engine substitutes the initial value first, so there is
  // nothing for us to report — and #type-invalid still lands in the default
  // group above either way.
  const live = await page.evaluate(
    () =>
      typeof CSS.registerProperty === "function" &&
      CSS.supports("transition-behavior", "allow-discrete"),
  );
  if (live) {
    expect(warnings.some((m) => m.text.includes("3px"))).toBe(false);
    // Preflight ran and found nothing to displace, so the watcher is armed.
    expect(
      await page.evaluate(() =>
        document.getElementById("plain")!.hasAttribute("data-justif-watch"),
      ),
    ).toBe(true);
  }
});

/**
 * These two properties are registered `*`, the only syntax admitting the quoted
 * string their value is. Three things here only a browser can check: that such a
 * registration is accepted at all, that the value survives the engine's own
 * serialization on the way back to us, and that a non-interpolable property
 * still carries the live-update signal under `allow-discrete`.
 */
test("auto drop-in: --justif-hanging-characters-* selects which marks hang", async ({
  page,
}) => {
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });

  const overhang = () =>
    page.evaluate(async () => {
      const g = window as Window & { justif?: { reconfigure: () => Promise<void> } };
      await g.justif!.reconfigure();
      const p = document.getElementById("plain")!;
      const cs = getComputedStyle(p);
      const contentRight =
        p.getBoundingClientRect().right -
        parseFloat(cs.paddingRight) -
        parseFloat(cs.borderRightWidth);
      let most = -Infinity;
      for (const seg of p.querySelectorAll<HTMLElement>(".justif-seg")) {
        most = Math.max(most, seg.getBoundingClientRect().right - contentRight);
      }
      return +most.toFixed(2);
    });

  const before = await overhang();
  expect(before).toBeGreaterThan(2);

  // Empty the line-end set: the marks stop being marginal, so they keep only
  // the optical protrusion the model gives them.
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--justif-hanging-characters-end", "none");
  });
  await expect.poll(overhang, { timeout: 4000 }).toBeLessThan(before - 1);

  // An arbitrary set as a quoted string: the escape hatch for anything the
  // groups do not spell. Registered `*`, so this is the one value shape whose
  // round trip through the engine's own serialization only a browser can check.
  await page.evaluate(() => {
    document.documentElement.style.setProperty(
      "--justif-hanging-characters-end",
      '".,\u201D\u2019"',
    );
  });
  await expect.poll(overhang, { timeout: 4000 }).toBeGreaterThan(before - 0.5);

  // The same set written with CSS escapes is the same configuration.
  await page.evaluate(() => {
    document.documentElement.style.setProperty(
      "--justif-hanging-characters-end",
      '"\\2E\\2C\u201D\u2019"',
    );
  });
  await expect.poll(overhang, { timeout: 4000 }).toBeGreaterThan(before - 0.5);

  // And back: the change is not one-way, and reverting rejoins the original
  // configuration rather than accumulating controllers.
  await page.evaluate(() => {
    document.documentElement.style.removeProperty("--justif-hanging-characters-end");
  });
  await expect.poll(overhang, { timeout: 4000 }).toBeGreaterThan(before - 0.5);
});

test("auto drop-in: a CSS configuration change applies by itself", async ({ page }) => {
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });
  const live = await page.evaluate(
    () =>
      typeof CSS.registerProperty === "function" &&
      CSS.supports("transition-behavior", "allow-discrete"),
  );
  test.skip(!live, "engine lacks @property or allow-discrete: liveness is opt-out here");

  const read = () =>
    page.evaluate(() => {
      const p = document.getElementById("plain")!;
      const cs = getComputedStyle(p);
      const contentRight =
        p.getBoundingClientRect().right -
        parseFloat(cs.paddingRight) -
        parseFloat(cs.borderRightWidth);
      const segments = [...p.querySelectorAll<HTMLElement>(".justif-seg")];
      let most = -Infinity;
      for (const seg of segments) {
        most = Math.max(most, seg.getBoundingClientRect().right - contentRight);
      }
      return { most: +most.toFixed(2), segments: segments.length };
    });
  const overhang = async () => (await read()).most;

  const before = await read();
  expect(before.segments).toBeGreaterThan(0);
  expect(before.most).toBeGreaterThan(2);

  // Switch hanging off through the cascade, with no library call of any kind.
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--justif-hanging-punctuation", "none");
  });
  // Measured against the previous value, not against the content edge: with
  // hanging off, optical protrusion still moves the edge, just far less.
  await expect.poll(overhang, { timeout: 4000 }).toBeLessThan(before.most - 1);
  const off = await read();
  // Still enhanced. Without this, a teardown would satisfy the poll above by
  // leaving nothing to measure.
  expect(off.segments).toBe(before.segments);

  // And back: the change is not one-way, and reverting rejoins the original
  // configuration rather than accumulating controllers.
  await page.evaluate(() => {
    document.documentElement.style.removeProperty("--justif-hanging-punctuation");
  });
  await expect.poll(overhang, { timeout: 4000 }).toBeGreaterThan(before.most - 0.5);
  expect((await read()).segments).toBe(before.segments);
  expect(
    await page.evaluate(
      () => (window as Window & { justif?: { controllers: unknown[] } }).justif!.controllers.length,
    ),
  ).toBe(4);
});

/**
 * `true`/`false` alias `auto`/`none` on the CSS surface, for authors arriving from
 * the JavaScript API where these switches are booleans. Registration is the half
 * only a browser can check: a keyword missing from the `@property` syntax is
 * substituted away before the parser sees it.
 *
 * Line STARTS are the probe. The default hanging policy touches line ends only,
 * so with protrusion on, starts sit a fraction of a pixel outside the content
 * edge, and with it off they must be exactly flush — a difference no overhang
 * measurement at the right edge can see, because the fully hanging stops there
 * dominate it whatever protrusion does.
 */
test("auto drop-in: --justif-protrusion accepts false for none", async ({ page }) => {
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });

  const lineStarts = () =>
    page.evaluate(async () => {
      const g = window as Window & { justif?: { reconfigure: () => Promise<void> } };
      await g.justif!.reconfigure();
      const p = document.getElementById("plain")!;
      const style = getComputedStyle(p);
      const contentLeft =
        p.getBoundingClientRect().left +
        parseFloat(style.paddingLeft) +
        parseFloat(style.borderLeftWidth);
      // One entry per rendered line: its leftmost segment's offset from the
      // content edge. Rows are keyed on a coarse top so sub-pixel noise within a
      // line cannot split it in two.
      const rows = new Map<number, number>();
      for (const seg of p.querySelectorAll<HTMLElement>(".justif-seg")) {
        const rect = seg.getBoundingClientRect();
        const row = Math.round(rect.top / 4);
        rows.set(row, Math.min(rows.get(row) ?? Infinity, +(rect.left - contentLeft).toFixed(2)));
      }
      return { starts: [...rows.values()], segments: p.querySelectorAll(".justif-seg").length };
    });

  const before = await lineStarts();
  expect(before.starts.length).toBeGreaterThan(2);
  // Something must protrude, or the assertion below proves nothing.
  expect(Math.min(...before.starts)).toBeLessThan(-0.05);

  await page.evaluate(() => {
    document.documentElement.style.setProperty("--justif-protrusion", "false");
  });
  // Polled: the watcher's own transition lands the new computed value a frame
  // later, so the first read can still see the old one.
  await expect
    .poll(async () => Math.min(...(await lineStarts()).starts), { timeout: 4000 })
    .toBeGreaterThan(-0.05);
  const off = await lineStarts();
  // Every line, not just the minimum — and still enhanced, so the poll cannot
  // have been satisfied by a teardown leaving nothing to measure.
  for (const start of off.starts) expect(Math.abs(start)).toBeLessThan(0.05);
  expect(off.segments).toBe(before.segments);

  // `false` and `none` are one configuration, so switching between them must not
  // re-lay anything out or split the group.
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--justif-protrusion", "none");
  });
  const asNone = await lineStarts();
  expect(asNone.starts).toEqual(off.starts);
});

test('auto drop-in: "first-line-and-line-ends" is part of the CSS surface', async ({
  page,
}) => {
  // Registration is the thing only a browser can check: a keyword missing from
  // the `@property` syntax is substituted away before our parser ever sees it,
  // so the declaration would silently do nothing.
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });

  // Set at the root, like the liveness test: the paragraph's own style attribute
  // is the layout's working surface, so a declaration parked there does not
  // survive the next patch.
  await page.evaluate(() => {
    document.documentElement.style.setProperty(
      "--justif-hanging-punctuation",
      "first-line-and-line-ends",
    );
  });
  // #plain now resolves to the new policy while #as-default keeps the library
  // default explicitly, so the group they shared must split. A keyword the
  // `@property` syntax rejected would compute as `auto` and leave them together.
  // Polled: the watcher's own transition lands the new computed value a frame
  // later, so a single synchronous read still sees the old one.
  const split = () =>
    page.evaluate(async () => {
      const g = window as Window & {
        justif?: {
          reconfigure: () => Promise<void>;
          controllers: Array<{ paragraphs: readonly HTMLElement[] }>;
        };
      };
      await g.justif!.reconfigure();
      return g.justif!.controllers.some((c) => {
        const ids = c.paragraphs.map((p) => p.id);
        return ids.includes("plain") && !ids.includes("as-default");
      });
    });
  await expect.poll(split, { timeout: 4000 }).toBe(true);
  expect(
    await page.evaluate(() => document.getElementById("plain")!.hasAttribute("data-justif")),
  ).toBe(true);
});

/**
 * The drop-in notices standard CSS as well as `--justif-*`: a `hyphens` change
 * from a stylesheet applies on its own, with no library call.
 *
 * The hazard this also pins down is a feedback loop. The enhancement writes
 * inline declarations on properties the watcher compares (`hyphens` among them),
 * and each write is a style mutation, the same signal an author's edit gives. A
 * comparison that did not set the enhancement's own declarations aside would read
 * every re-scan as an AUTHOR change and trigger the next one for as long as the
 * page is open.
 */
test("auto drop-in: a standard CSS change applies by itself", async ({ page }) => {
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });
  const live = await page.evaluate(
    () =>
      typeof CSS.registerProperty === "function" &&
      CSS.supports("transition-behavior", "allow-discrete"),
  );
  test.skip(!live, "engine lacks @property or allow-discrete: liveness is opt-out here");

  // #as-default holds prose that hyphenates readily; a narrow measure is all it
  // needs. Width changes travel by ResizeObserver, so this needs no rescan.
  await page.evaluate(() => {
    const style = document.createElement("style");
    style.id = "probe";
    style.textContent = ".col { width: 190px }";
    document.head.append(style);
  });
  const hyphens = () =>
    page.evaluate(() => document.querySelectorAll("#as-default .justif-hyphen").length);
  await expect.poll(hyphens, { timeout: 4000 }).toBeGreaterThan(0);

  // From here on, count DOM churn inside the paragraph: a feedback loop between
  // the enhancement's own inline writes and the watcher would never stop.
  await page.evaluate(() => {
    const global = window as Window & { __churn?: number };
    global.__churn = 0;
    new MutationObserver((records) => {
      global.__churn! += records.length;
    }).observe(document.getElementById("as-default")!, { childList: true, subtree: true });
  });

  // The change under test: one stylesheet edit, no library call of any kind.
  await page.evaluate(() => {
    document.getElementById("probe")!.textContent =
      ".col { width: 190px } .col p { hyphens: none }";
  });
  await expect.poll(hyphens, { timeout: 4000 }).toBe(0);

  const settled = await page.evaluate(async () => {
    const global = window as Window & { __churn?: number };
    const before = global.__churn!;
    await new Promise((r) => setTimeout(r, 700));
    return {
      quiet: global.__churn === before,
      segments: document.querySelectorAll("#as-default .justif-seg").length,
      enhanced: document.getElementById("as-default")!.hasAttribute("data-justif"),
    };
  });
  // Still enhanced, and the DOM stops changing once it has caught up.
  expect(settled.enhanced).toBe(true);
  expect(settled.segments).toBeGreaterThan(0);
  expect(settled.quiet).toBe(true);
});

/**
 * A check must not schedule the next one.
 *
 * To read a paragraph's `hyphens` as the author styled it, a re-scan lifts the
 * enhancement's own declaration and puts it back: two style mutations on a
 * paragraph the watcher observes, so the check echoes back as the signal it
 * answers. Acting on that echo is a loop with nothing to show for itself: an
 * unguarded watcher was measured at 240 rescan passes over two IDLE seconds on a
 * page nobody was touching, with no DOM change from any of them.
 */
test("auto drop-in: re-reading does not feed itself", async ({ page }) => {
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });
  const live = await page.evaluate(
    () =>
      typeof CSS.registerProperty === "function" &&
      CSS.supports("transition-behavior", "allow-discrete"),
  );
  test.skip(!live, "engine lacks @property or allow-discrete: liveness is opt-out here");

  const result = await page.evaluate(async () => {
    // `hyphens: auto` is what makes the enhancement write its own `hyphens`
    // declaration — without one there is nothing to lift and nothing to prove.
    const style = document.createElement("style");
    style.id = "hyphenation";
    style.textContent = ".col p { hyphens: auto }";
    document.head.append(style);
    await new Promise((resolve) => setTimeout(resolve, 900));

    // Count the passes the WATCHER schedules, by counting calls the page did not
    // make itself.
    let passes = 0;
    const global = window as Window & {
      justif?: { controllers: Array<{ rescan: (t?: unknown) => readonly unknown[] }> };
    };
    for (const controller of global.justif!.controllers) {
      const original = controller.rescan.bind(controller);
      controller.rescan = (targets?: unknown) => {
        passes++;
        return original(targets as never);
      };
    }

    await new Promise((resolve) => setTimeout(resolve, 1200));
    const idle = passes;

    // One real change: it must be answered, and then it must stop. Not `hyphens`
    // itself — the enhancement's own declaration for it means an author change
    // there no longer computes differently, so there is nothing to notice (see
    // beginEnhancement, and the README's note about it).
    passes = 0;
    document.getElementById("hyphenation")!.textContent =
      ".col p { hyphens: auto; letter-spacing: 0.2px }";
    await new Promise((resolve) => setTimeout(resolve, 900));
    const answered = passes;
    passes = 0;
    await new Promise((resolve) => setTimeout(resolve, 1200));

    return {
      idle,
      answered,
      afterwards: passes,
      hyphens: document.getElementById("plain")!.style.getPropertyValue("hyphens"),
      letterSpacing: getComputedStyle(
        document.querySelector("#as-default .justif-seg")!,
      ).letterSpacing,
    };
  });

  // The premise: the enhancement really is masking an author `hyphens: auto`, so
  // the check below does lift something.
  expect(result.hyphens).toBe("manual");
  // Nothing was touching the page, so nothing should have run.
  expect(result.idle).toBe(0);
  // The change was answered — and by a handful of passes, not a stream.
  expect(result.answered).toBeGreaterThan(0);
  expect(result.answered).toBeLessThan(6);
  // And the page went quiet again afterwards.
  expect(result.afterwards).toBe(0);
  // The change really landed, so this is not quiet through inaction: the segments
  // were rebuilt under the new letter-spacing.
  expect(parseFloat(result.letterSpacing)).toBeGreaterThan(0.1);
});

/**
 * An author transition on a property the scan reads has a real duration. A
 * comparison woken by the change that started it would sample a value still
 * interpolating; unless the watcher waits for the transition to end, the
 * paragraph stays laid out for a letter-spacing the text only passed through.
 */
test("auto drop-in: a transitioned CSS change is read at its settled value", async ({
  page,
}) => {
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });
  const live = await page.evaluate(
    () =>
      typeof CSS.registerProperty === "function" &&
      CSS.supports("transition-behavior", "allow-discrete"),
  );
  test.skip(!live, "engine lacks @property or allow-discrete: liveness is opt-out here");

  // The author's own transition, added after the watcher was armed, so a
  // letter-spacing change on the paragraph now takes 150ms to arrive.
  await page.evaluate(() => {
    const style = document.createElement("style");
    style.id = "authored";
    style.textContent =
      ".col { width: 200px } .col p { transition: letter-spacing 150ms linear }";
    document.head.append(style);
  });
  // This fixture is the drop-in's, without the line reader; distinct segment tops
  // are line count enough here.
  const layout = () =>
    page.evaluate(() => {
      const p = document.getElementById("as-default")!;
      const tops = new Set(
        [...p.querySelectorAll<HTMLElement>(".justif-seg")].map((seg) =>
          Math.round(seg.getBoundingClientRect().top),
        ),
      );
      return { lines: tops.size, enhanced: p.hasAttribute("data-justif") };
    });
  await expect.poll(async () => (await layout()).lines, { timeout: 4000 }).toBeGreaterThan(2);

  await page.evaluate(() => {
    document.getElementById("authored")!.textContent =
      ".col { width: 200px } .col p { transition: letter-spacing 150ms linear;" +
      " letter-spacing: 1px }";
  });
  // Well past the transition's end.
  await page.waitForTimeout(900);
  const settled = await layout();

  // The value is final now, so asking for a re-read by hand must find nothing
  // left to do: that equality IS the invariant. Sampling mid-transition leaves a
  // layout only the manual call can correct.
  await page.evaluate(async () => {
    await (window as Window & { justif?: { reconfigure: () => Promise<void> } }).justif!.reconfigure();
  });
  await page.waitForTimeout(300);
  const afterManual = await layout();

  expect(settled.enhanced).toBe(true);
  expect(afterManual.enhanced).toBe(true);
  expect(settled.lines).toBe(afterManual.lines);
});

test("auto drop-in: an author transition is never replaced", async ({ page }) => {
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });

  // Give one paragraph an author transition and re-preflight. Even at zero
  // specificity the watcher would win this by source order, so the loader must
  // stand down instead — the author's animation is the thing that matters.
  const state = await page.evaluate(async () => {
    const p = document.getElementById("as-default")!;
    p.style.transition = "color 200ms";
    const g = window as Window & { justif?: { reconfigure: () => Promise<void> } };
    await g.justif!.reconfigure();
    const cs = getComputedStyle(p);
    return {
      watched: p.hasAttribute("data-justif-watch"),
      property: cs.transitionProperty,
      duration: cs.transitionDuration,
      stillEnhanced: p.hasAttribute("data-justif"),
    };
  });

  expect(state.watched).toBe(false);
  expect(state.property).toBe("color");
  expect(state.duration).toBe("0.2s");
  // Live `--justif-*` updates are what it loses, not enhancement.
  expect(state.stillEnhanced).toBe(true);
});
