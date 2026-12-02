import { expect, test } from "@playwright/test";
import { openFixture } from "./helpers/fixture.js";

/**
 * The drop-in (dist/auto.js) on the fixture server: which paragraphs it takes,
 * when `booted` settles, deferral to the page's own transforms, and teardown
 * racing a hyphenation pattern module's arrival.
 */

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

test("auto drop-in: enhances justified text only, language-gated hyphenation", async ({ page }) => {
  const leftBefore = "This paragraph is left aligned";
  await page.goto("/test-e2e/fixture-auto.html");
  // Await `booted`: it settles only after every language group — including
  // controllers pushed later by dynamic pattern-module imports — has
  // committed and converged. A snapshot of `controllers` taken when
  // window.justif appears would miss the dynamic groups.
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });
  // Both computed-justify paragraphs enhanced; the left-aligned one untouched.
  expect(await page.locator("#en-just .justif-seg").count()).toBeGreaterThan(0);
  expect(await page.locator("#de-just .justif-seg").count()).toBeGreaterThan(0);
  expect(await page.locator("#en-left .justif-seg").count()).toBe(0);
  expect(await page.evaluate(() => document.getElementById("en-left")!.hasAttribute("data-justif"))).toBe(false);
  expect(await page.evaluate(() => document.getElementById("en-left")!.textContent)).toContain(leftBefore);
  // Language detection: en-US patterns hyphenate the English paragraph;
  // the lang="de" paragraph hyphenates too — via the German pattern module
  // loaded on demand from a sibling file, never via English patterns
  // (verified below with a German-only break). The lang="cs" paragraph
  // (no bundled patterns) enhances with spacing only: wrong-language
  // hyphenation is worse than none.
  expect(await page.locator("#en-just .justif-hyphen").count()).toBeGreaterThan(0);
  expect(await page.locator("#de-just .justif-hyphen").count()).toBeGreaterThan(0);
  expect(await page.locator("#cs-just .justif-seg").count()).toBeGreaterThan(0);
  expect(await page.locator("#cs-just .justif-hyphen").count()).toBe(0);
  // The de hyphenator really is German: its module hyphenates a word the
  // en-US patterns leave whole.
  const isGerman = await page.evaluate(async () => {
    const url = "/dist/hyphenate/de.js";
    const m = (await import(url)) as { hyphenateDe(w: string): string[] };
    return m.hyphenateDe("silbentrennung").join("-");
  });
  expect(isGerman).toBe("sil-ben-tren-nung");
});

test("auto drop-in: booted awaits delayed pattern modules", async ({ page }) => {
  // The German patterns arrive by dynamic import; delay them well past the
  // initial commit. `booted` must not settle before that group's final
  // controller exists and has hyphenated its paragraph.
  await page.route("**/dist/hyphenate/de.js", async (route) => {
    await new Promise((r) => setTimeout(r, 500));
    await route.continue();
  });
  await page.goto("/test-e2e/fixture-auto.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  const controllers = await page.evaluate(async () => {
    const g = window as Window & { justif?: { booted: Promise<void>; controllers: unknown[] } };
    await g.justif!.booted;
    return g.justif!.controllers.length;
  });
  expect(controllers).toBe(3); // en-US, de, and the unbundled-language group
  expect(await page.locator("#de-just .justif-hyphen").count()).toBeGreaterThan(0);
});

test("auto drop-in: data-justif-defer waits for the page's own transform", async ({
  page,
}) => {
  // A page whose script rewrites the text — a math renderer, a highlighter —
  // has to finish before justif reads a paragraph, and this fixture registers
  // that work in a DOMContentLoaded listener AFTER the drop-in's own tag: the
  // arrangement that the default boot, and a listener of justif's own, would
  // both beat. With the attribute the read happens one task after the whole
  // DOMContentLoaded dispatch, so the page's order is the one that holds.
  await page.goto("/test-e2e/fixture-auto-late.html");
  const result = await page.evaluate(async () => {
    const g = window as Window & {
      justif?: { booted: Promise<void>; controllers: unknown[] };
      __page?: { segsBeforeTransform: number | null; transformed: number };
    };
    await g.justif!.booted;
    const p = document.getElementById("manual-math")!;
    const contentRight = p.getBoundingClientRect().right;
    const lines: Array<{ top: number; right: number }> = [];
    for (const seg of p.querySelectorAll<HTMLElement>(".justif-seg")) {
      const rect = seg.getBoundingClientRect();
      const line = lines.find((l) => Math.abs(l.top - rect.top) < 4);
      if (line === undefined) lines.push({ top: rect.top, right: rect.right });
      else line.right = Math.max(line.right, rect.right);
    }
    lines.sort((a, b) => a.top - b.top);
    return {
      segsBeforeTransform: g.__page!.segsBeforeTransform,
      transformed: g.__page!.transformed,
      controllers: g.justif!.controllers.length,
      objectsInSegments: p.querySelectorAll(".justif-seg > .formula").length,
      rawSourceLeft: /\$/.test(p.textContent ?? ""),
      lines: lines.length,
      maxDeviation: Math.max(
        ...lines.slice(0, -1).map((l) => Math.abs(l.right - contentRight)),
      ),
    };
  });

  // Nothing had been read when the page's own listener ran.
  expect(result.segsBeforeTransform).toBe(0);
  expect(result.transformed).toBe(1);
  expect(result.controllers).toBe(1);
  // The object the transform inserted is modeled, not stranded in prose.
  expect(result.objectsInSegments).toBe(1);
  expect(result.rawSourceLeft).toBe(false);
  expect(result.lines).toBeGreaterThan(2);
  expect(result.maxDeviation).toBeLessThan(1);
});

test("auto drop-in: reconfigure() does not re-adopt a torn-down paragraph", async ({ page }) => {
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });

  const after = await page.evaluate(async () => {
    const g = window as Window & {
      justif?: { unjustify: (t: Iterable<Element>) => void; reconfigure: () => Promise<void> };
    };
    const p = document.getElementById("plain")!;
    g.justif!.unjustify([p]);
    const textAfterTeardown = p.textContent;
    // A configuration change now must not bring it back: the consumer's
    // teardown is a decision, not a transient state.
    document.documentElement.style.setProperty("--justif-tracking", "none");
    await g.justif!.reconfigure();
    return {
      segments: p.querySelectorAll(".justif-seg").length,
      enhanced: p.hasAttribute("data-justif"),
      textUnchanged: p.textContent === textAfterTeardown,
    };
  });

  expect(after.segments).toBe(0);
  expect(after.enhanced).toBe(false);
  expect(after.textUnchanged).toBe(true);
});

test("auto drop-in: a one-line group still receives its hyphenator", async ({ page }) => {
  // Regression: the loader decided whether a group had been torn down while its
  // patterns were in flight by looking for `data-justif` on the elements. A
  // paragraph that fits on one line is managed but carries no such attribute,
  // so a group where every paragraph fits read as torn down and the final
  // hyphenated controller was never created. Nothing looked wrong until the
  // measure narrowed and the text wrapped — unhyphenated, forever.
  await page.route("**/dist/hyphenate/de.js", async (route) => {
    // Land the patterns well after the interim controller commits, so this
    // exercises the interim path rather than depending on paint timing.
    await new Promise((r) => setTimeout(r, 300));
    await route.continue();
  });
  await page.goto("/test-e2e/fixture-auto-oneline.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });

  // Boot state: one line, native markup, no attribute — but managed.
  expect(await page.locator("#de-oneline .justif-seg").count()).toBe(0);
  expect(
    await page.evaluate(() => document.getElementById("de-oneline")!.hasAttribute("data-justif")),
  ).toBe(false);
  expect(
    await page.evaluate(
      () =>
        (window as Window & { justif?: { controllers: Array<{ managed: readonly Element[] }> } })
          .justif!.controllers.some((c) => c.managed.length > 0),
    ),
  ).toBe(true);

  // Narrow the measure until the compound cannot fit: the paragraph promotes
  // out of native layout, and the German patterns must be there to break it.
  await page.evaluate(() => {
    document.querySelector<HTMLElement>(".col")!.style.width = "200px";
  });
  await expect(page.locator("#de-oneline .justif-hyphen")).not.toHaveCount(0);
});

test("auto drop-in: an outside restore before pattern arrival is respected", async ({ page }) => {
  // The other side of `managed`: a consumer who takes the DOM back by hand
  // leaves the controller's record saying "enhanced" while the enhancement is
  // gone from the page. That must still read as torn down, or the arriving
  // patterns would re-enhance over the consumer's own markup.
  await page.route("**/dist/hyphenate/de.js", async (route) => {
    await new Promise((r) => setTimeout(r, 400));
    await route.continue();
  });
  await page.goto("/test-e2e/fixture-auto.html");
  await page.waitForFunction(
    () =>
      document.getElementById("de-just")?.hasAttribute("data-justif") === true,
  );
  const restored = "Diese Fassung gehört dem Aufrufer.";
  await page.evaluate((text) => {
    const p = document.getElementById("de-just")!;
    p.replaceChildren(document.createTextNode(text));
    p.removeAttribute("data-justif");
  }, restored);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });
  expect(await page.locator("#de-just .justif-seg").count()).toBe(0);
  expect(await page.evaluate(() => document.getElementById("de-just")!.textContent)).toBe(
    restored,
  );
});

test("auto drop-in: teardown before pattern arrival stays torn down", async ({ page }) => {
  await page.route("**/dist/hyphenate/de.js", async (route) => {
    await new Promise((r) => setTimeout(r, 400));
    await route.continue();
  });
  // Keep the page contentless-unpainted (test-owned CSS, no library
  // contract): with no paint entries at boot, the de group
  // deterministically commits an interim controller that teardown can
  // reach before its pattern module lands.
  await page.addInitScript(() => {
    const arm = (): void => {
      const style = document.createElement("style");
      style.textContent = "body { visibility: hidden; }";
      document.documentElement.append(style);
    };
    if (document.documentElement !== null) arm();
    else {
      new MutationObserver((_, obs) => {
        if (document.documentElement !== null) {
          obs.disconnect();
          arm();
        }
      }).observe(document, { childList: true });
    }
  });
  await page.goto("/test-e2e/fixture-auto.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  // Tear down through unjustify() — the public route that bypasses any
  // controller-level hook, so cancellation must key off element state.
  await page.evaluate(() => {
    const g = window as Window & { justif?: { unjustify: (t: Iterable<Element>) => void } };
    g.justif!.unjustify(document.querySelectorAll("p"));
  });
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });
  expect(await page.locator("#de-just .justif-seg").count()).toBe(0);
  expect(
    await page.evaluate(() => document.getElementById("de-just")!.hasAttribute("data-justif")),
  ).toBe(false);
});
