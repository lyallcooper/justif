import { expect, type Page, test } from "@playwright/test";

/** Serve `body` as a page at /lifecycle.html and open it. */
async function open(page: Page, body: string): Promise<void> {
  await page.route("**/lifecycle.html", (route) =>
    route.fulfill({ contentType: "text/html", body: `<!doctype html>${body}` }),
  );
  await page.goto("/lifecycle.html");
}

/** Resolves true if `booted` settles within `ms`, false if it is still pending. */
function bootedWithin(page: Page, ms: number): Promise<boolean> {
  return page.evaluate(
    (timeout) =>
      Promise.race([
        window.justif!.booted.then(
          () => true,
          () => true,
        ),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeout)),
      ]),
    ms,
  );
}

test("an invalid data-justif-selector settles booted and says why", async ({ page }) => {
  const errors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await open(
    page,
    `<style>p { text-align: justify; width: 200px }</style>
    <p>The extraordinarily complicated development of unquestionably international
    typographical conventions demonstrates considerable responsibility.</p>
    <script type="module" src="/dist/auto.js" data-justif-selector="p:"></script>`,
  );
  await page.waitForFunction(() => window.justif !== undefined);
  expect(await bootedWithin(page, 2000)).toBe(true);
  expect(pageErrors).toEqual([]);
  expect(errors.some((text) => text.includes('data-justif-selector "p:"'))).toBe(true);
  // Nothing was enhanced, and the manual path stays a harmless no-op.
  expect(await page.evaluate(() => window.justif!.controllers.length)).toBe(0);
  await page.evaluate(() => window.justif!.reconfigure());
});

test("a boot that throws settles booted and reports the error", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  // The scan asks each candidate for its nearest `lang`; make that throw.
  await page.addInitScript(() => {
    Element.prototype.closest = () => {
      throw new Error("closest unavailable");
    };
  });
  await open(
    page,
    `<style>p { text-align: justify; width: 200px }</style>
    <p>The extraordinarily complicated development of unquestionably international
    typographical conventions demonstrates considerable responsibility.</p>
    <script type="module" src="/dist/auto.js"></script>`,
  );
  await page.waitForFunction(() => window.justif !== undefined);
  expect(await bootedWithin(page, 2000)).toBe(true);
  expect(errors.some((text) => text.includes("failed to start"))).toBe(true);
});

const PROSE =
  "The extraordinarily complicated development of unquestionably international " +
  "typographical conventions demonstrates considerable responsibility throughout " +
  "contemporary civilization.";

const DE_PROSE =
  "Die Silbentrennungsverantwortlichkeiten der Buchdruckerkunstgeschichte " +
  "demonstrieren außerordentliche Aufmerksamkeitsanforderungen zeitgenössischer " +
  "Universitätsbibliotheken.";

const COLUMN_STYLE = `<style>
  p { width: 230px; font: 17px/1.45 Georgia, serif; text-align: justify; }
</style>`;

test("reconfigure() keeps a declined paragraph eligible and its controller intact", async ({
  page,
}) => {
  await open(
    page,
    `${COLUMN_STYLE}
    <p id="plain">${PROSE}</p>
    <p id="declined">${PROSE} Press <kbd style="margin: 0 4px">Enter</kbd> now.</p>
    <script type="module" src="/dist/auto.js"></script>`,
  );
  await page.waitForFunction(() => window.justif !== undefined);
  const result = await page.evaluate(async () => {
    await window.justif!.booted;
    const declined = document.getElementById("declined")!;
    const before = window.justif!.controllers[0]!;
    const declinedAtBoot = !before.managed.includes(declined);
    await window.justif!.reconfigure();
    const after = window.justif!.controllers[0]!;
    // Make it eligible: no inline margin, and a paragraph-level style change so
    // the re-read pass retries it.
    declined.querySelector("kbd")!.style.margin = "0";
    declined.style.lineHeight = "1.5";
    // Past the watcher's own 1ms transition, which would otherwise still
    // report the old line height to an immediate read.
    await new Promise((resolve) => setTimeout(resolve, 100));
    await window.justif!.reconfigure();
    return {
      declinedAtBoot,
      count: window.justif!.controllers.length,
      sameController: before === after,
      stillOffered: after.paragraphs.includes(declined),
      enhancedLater: declined.hasAttribute("data-justif"),
    };
  });
  expect(result.declinedAtBoot).toBe(true);
  expect(result.count).toBe(1);
  expect(result.sameController).toBe(true);
  expect(result.stillOffered).toBe(true);
  expect(result.enhancedLater).toBe(true);
});

test("reconfigure() while a pattern module loads does not drop that language", async ({
  page,
}) => {
  await page.route("**/dist/hyphenate/de.js", async (route) => {
    await new Promise((r) => setTimeout(r, 800));
    await route.continue();
  });
  await open(
    page,
    `<html lang="en">${COLUMN_STYLE}
    <p id="en">${PROSE}</p>
    <p id="de" lang="de">${DE_PROSE}</p>`,
  );
  // Injected after first paint, so the German group commits no interim layout
  // and has no controller until its patterns land.
  await page.waitForFunction(() => performance.getEntriesByType("paint").length > 0);
  const languages = await page.evaluate(async () => {
    const script = document.createElement("script");
    script.type = "module";
    script.src = "/dist/auto.js";
    const loaded = new Promise((resolve) => script.addEventListener("load", resolve));
    document.head.append(script);
    await loaded;
    await window.justif!.reconfigure();
    await window.justif!.booted;
    return window.justif!.controllers
      .map((c) => c.managed.map((p) => p.closest("[lang]")!.getAttribute("lang")))
      .sort();
  });
  expect(languages).toEqual([["de"], ["en"]]);
  await expect(page.locator("#de .justif-hyphen")).not.toHaveCount(0);
});

const TWO_PARAGRAPHS = `${COLUMN_STYLE}
  <p id="p1">${PROSE}</p>
  <p id="p2">${PROSE}</p>
  <script type="module" src="/dist/auto.js"></script>`;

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

/** Change p2's configuration through the cascade alone and let the watcher
 * answer: its reconciliation runs two frames after the transition starts. */
async function reconfigureP2ByCss(page: Page): Promise<void> {
  await page.evaluate(async () => {
    document.getElementById("p2")!.style.setProperty("--justif-tracking", "none");
    for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame);
  });
}

test("a paragraph unjustified by hand stays torn down through a CSS change", async ({ page }) => {
  await open(page, TWO_PARAGRAPHS);
  await bootLive(page);
  await page.evaluate(() => window.justif!.unjustify([document.getElementById("p1")!]));
  await reconfigureP2ByCss(page);
  const state = await page.evaluate(() => ({
    p1: document.getElementById("p1")!.hasAttribute("data-justif"),
    p2: document.getElementById("p2")!.hasAttribute("data-justif"),
    p1Watched: document.getElementById("p1")!.hasAttribute("data-justif-watch"),
    managed: window.justif!.controllers.flatMap((c) => c.managed.map((p) => p.id)),
  }));
  expect(state).toEqual({ p1: false, p2: true, p1Watched: false, managed: ["p2"] });
});

test("the documented teardown loop survives a later CSS change", async ({ page }) => {
  await open(page, TWO_PARAGRAPHS);
  await bootLive(page);
  await page.evaluate(() => {
    for (const controller of window.justif!.controllers) controller.destroy();
  });
  await reconfigureP2ByCss(page);
  const state = await page.evaluate(() => ({
    enhanced: document.querySelectorAll("[data-justif]").length,
    watched: document.querySelectorAll("[data-justif-watch]").length,
    controllers: window.justif!.controllers.length,
  }));
  expect(state).toEqual({ enhanced: 0, watched: 0, controllers: 0 });
});

test("a paragraph torn down before its patterns land stays torn down", async ({ page }) => {
  await page.route("**/dist/hyphenate/de.js", async (route) => {
    await new Promise((r) => setTimeout(r, 400));
    await route.continue();
  });
  // Unpainted at boot, so the German group commits an interim layout that the
  // teardown below can reach before the patterns arrive.
  await page.addInitScript(() => {
    new MutationObserver((_, observer) => {
      if (document.documentElement === null) return;
      observer.disconnect();
      const style = document.createElement("style");
      style.textContent = "body { visibility: hidden; }";
      document.documentElement.append(style);
    }).observe(document, { childList: true });
  });
  await open(
    page,
    `<html lang="de">${COLUMN_STYLE}
    <p id="de1">${DE_PROSE}</p>
    <p id="de2">${DE_PROSE}</p>
    <script type="module" src="/dist/auto.js"></script>`,
  );
  await page.waitForFunction(() => window.justif !== undefined);
  const state = await page.evaluate(async () => {
    const de1 = document.getElementById("de1")!;
    const interim = de1.hasAttribute("data-justif");
    window.justif!.unjustify([de1]);
    await window.justif!.booted;
    return {
      interim,
      de1: de1.hasAttribute("data-justif"),
      de2Hyphens: document.querySelectorAll("#de2 .justif-hyphen").length > 0,
    };
  });
  expect(state).toEqual({ interim: true, de1: false, de2Hyphens: true });
});

/** Whatever the watcher installed: its rule, its registrations, its marks. */
function watcherArtifacts(page: Page) {
  return page.evaluate(() => ({
    watched: document.querySelectorAll("[data-justif-watch]").length,
    sheets: [...document.adoptedStyleSheets, ...[...document.styleSheets]].filter((sheet) => {
      try {
        return [...sheet.cssRules].some(
          (rule) =>
            rule.cssText.includes("data-justif-watch") || rule.cssText.startsWith("@property"),
        );
      } catch {
        return false;
      }
    }).length,
  }));
}

test("window.justif.destroy() stops the drop-in for good", async ({ page }) => {
  await open(page, TWO_PARAGRAPHS);
  await bootLive(page);
  expect(await watcherArtifacts(page)).toEqual({ watched: 2, sheets: 2 });
  const after = await page.evaluate(async () => {
    const before = document.getElementById("p1")!.textContent;
    window.justif!.destroy();
    window.justif!.destroy();
    document.documentElement.style.setProperty("--justif-tracking", "none");
    await window.justif!.reconfigure();
    for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame);
    return {
      enhanced: document.querySelectorAll("[data-justif]").length,
      controllers: window.justif!.controllers.length,
      textRestored: document.getElementById("p1")!.textContent === before,
    };
  });
  expect(after).toEqual({ enhanced: 0, controllers: 0, textRestored: true });
  expect(await watcherArtifacts(page)).toEqual({ watched: 0, sheets: 0 });
});

test("window.justif.destroy() during a pattern load settles booted with nothing enhanced", async ({
  page,
}) => {
  await page.route("**/dist/hyphenate/de.js", async (route) => {
    await new Promise((r) => setTimeout(r, 400));
    await route.continue();
  });
  await open(
    page,
    `<html lang="en">${COLUMN_STYLE}
    <p id="en">${PROSE}</p>
    <p id="de" lang="de">${DE_PROSE}</p>
    <script type="module" src="/dist/auto.js"></script>`,
  );
  await page.waitForFunction(() => window.justif !== undefined);
  const state = await page.evaluate(async () => {
    window.justif!.destroy();
    await window.justif!.booted;
    // Past the pattern arrival, which must not start anything either.
    await new Promise((resolve) => setTimeout(resolve, 600));
    return {
      enhanced: document.querySelectorAll("[data-justif]").length,
      controllers: window.justif!.controllers.length,
    };
  });
  expect(state).toEqual({ enhanced: 0, controllers: 0 });
});

for (const change of ["splits the group", "moves a paragraph to another language"] as const) {
  test(`booted waits for a group started mid-load when a reconfiguration ${change}`, async ({
    page,
  }) => {
    await page.route("**/dist/hyphenate/de.js", async (route) => {
      await new Promise((r) => setTimeout(r, 300));
      await route.continue();
    });
    await page.route("**/dist/hyphenate/fr.js", async (route) => {
      await new Promise((r) => setTimeout(r, 900));
      await route.continue();
    });
    await open(
      page,
      `<html lang="de">${COLUMN_STYLE}
      <p id="a">${DE_PROSE}</p>
      <p id="b">${DE_PROSE}</p>`,
    );
    // Injected after first paint, so no group has an interim controller and
    // every final controller depends on its pattern module.
    await page.waitForFunction(() => performance.getEntriesByType("paint").length > 0);
    const state = await page.evaluate(async (relang) => {
      const script = document.createElement("script");
      script.type = "module";
      script.src = "/dist/auto.js";
      const loaded = new Promise((resolve) => script.addEventListener("load", resolve));
      document.head.append(script);
      await loaded;
      const b = document.getElementById("b")!;
      if (relang) b.lang = "fr";
      else b.style.setProperty("--justif-tracking", "none");
      const reconfigured = window.justif!.reconfigure().then(() =>
        window.justif!.controllers.flatMap((c) => c.managed.map((p) => p.id)).sort(),
      );
      await window.justif!.booted;
      return {
        atBoot: window.justif!.controllers.flatMap((c) => c.managed.map((p) => p.id)).sort(),
        atReconfigure: await reconfigured,
      };
    }, change !== "splits the group");
    expect(state).toEqual({ atBoot: ["a", "b"], atReconfigure: ["a", "b"] });
  });
}

test("an explicitly empty lang turns hyphenation off; no lang keeps English", async ({
  page,
}) => {
  const requested: string[] = [];
  page.on("request", (request) => requested.push(new URL(request.url()).pathname));
  await open(
    page,
    `${COLUMN_STYLE}
    <p id="unlabeled">${PROSE}</p>
    <p id="unknown" lang="">${PROSE}</p>
    <p id="australian" lang="en-AU">${PROSE}</p>
    <script type="module" src="/dist/auto.js"></script>`,
  );
  await page.waitForFunction(() => window.justif !== undefined);
  const state = await page.evaluate(async () => {
    await window.justif!.booted;
    const count = (selector: string) => document.querySelectorAll(selector).length;
    return {
      unlabeled: count("#unlabeled .justif-hyphen") > 0,
      unknownEnhanced: count("#unknown .justif-seg") > 0,
      unknownHyphens: count("#unknown .justif-hyphen"),
      australianEnhanced: count("#australian .justif-seg") > 0,
    };
  });
  expect(state).toEqual({
    unlabeled: true,
    unknownEnhanced: true,
    unknownHyphens: 0,
    australianEnhanced: true,
  });
  expect(requested).toContain("/dist/hyphenate/en-gb.js");
});

test("data-justif-debug reports a pattern module that fails to load", async ({ page }) => {
  const warnings: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "warning") warnings.push(m.text());
  });
  await page.route("**/dist/hyphenate/de.js", (route) => route.abort());
  await open(
    page,
    `${COLUMN_STYLE}
    <p lang="de">${DE_PROSE}</p>
    <script type="module" src="/dist/auto.js" data-justif-debug></script>`,
  );
  await page.waitForFunction(() => window.justif !== undefined);
  await page.evaluate(() => window.justif!.booted);
  expect(warnings.some((text) => text.includes("hyphenate/de.js"))).toBe(true);
});
