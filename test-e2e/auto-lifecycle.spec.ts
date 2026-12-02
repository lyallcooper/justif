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
