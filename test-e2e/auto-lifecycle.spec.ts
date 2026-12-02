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
