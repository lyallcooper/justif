import { expect, type Page, test } from "@playwright/test";

for (const scenario of [
  { name: "zero initially eligible paragraphs", inline: false, cssStatus: 200 },
  { name: "one initially eligible paragraph", inline: true, cssStatus: 200 },
  { name: "a failed stylesheet", inline: true, cssStatus: 404 },
  { name: "a linked sheet waiting for an import", inline: false, cssStatus: 200, imported: true },
]) {
  test(`auto-boot with ${scenario.name}`, async ({ page }) => {
    // async lets the module run ahead of this sheet in all three engines.
    // WebKit also allows this ordering for an ordinary deferred module.
    await page.route("**/article.html", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html>
        <script id="loader" type="module" async blocking="render" src="/dist/auto.js"
          onload="justif.booted.then(() => {
            this.dataset.managed = justif.controllers.flatMap(c => c.managed.map(p => p.id)).join(' ');
          }); this.dataset.executed = '';"></script>
        <link rel="stylesheet" href="${scenario.imported ? "/parent.css" : "/article.css"}">
        <link rel="stylesheet" href="/print.css" media="print">
        <link rel="stylesheet" href=" ">
        <link rel="stylesheet" href="/styles.less" type="text/less">
        <svg hidden><link rel="stylesheet" href="/drawing.css"></link></svg>
        <article>
          <p id="first" ${scenario.inline ? 'style="text-align: justify"' : ""}>One line.</p>
          <p id="second">Another line.</p>
        </article>`,
      }),
    );
    if (scenario.imported) {
      await page.route("**/parent.css", (route) =>
        route.fulfill({ contentType: "text/css", body: '@import url("/article.css");' }),
      );
    }
    await page.route("**/article.css", async (route) => {
      // Release the response once the loader has run, independently of booted.
      // Render-blocking CSS can also hold requestAnimationFrame callbacks.
      await page.waitForFunction(
        () => document.querySelector("#loader[data-executed]") && document.readyState !== "loading",
        null,
        { polling: 10 },
      );
      await route.fulfill({
        status: scenario.cssStatus,
        contentType: "text/css",
        body: scenario.cssStatus === 200 ? "article { text-align: justify }" : "",
      });
    });
    // An unrelated sheet must not hold up the initial scan or booted.
    await page.route("**/print.css", async (route) => {
      await page.waitForFunction(() => window.justif !== undefined, null, { polling: 10 });
      await page.evaluate(() => window.justif!.booted);
      await route.fulfill({ contentType: "text/css", body: "" });
    });
    await page.goto("/article.html");
    await expect(page.locator("#loader")).toHaveAttribute(
      "data-managed",
      scenario.cssStatus === 200 ? "first second" : "first",
    );
  });
}

test("withdrawing an outstanding stylesheet lets auto-boot finish before page load", async ({
  page,
}) => {
  await page.route("**/article.html", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html>
        <script type="module" async src="/dist/auto.js"></script>
        <link id="pending" rel="stylesheet" href="/pending.css">
        <img src="/unrelated.png" alt="">
        <p style="text-align: justify">One line.</p>`,
    }),
  );
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/(pending\.css|unrelated\.png)$/, async (route) => {
    await gate;
    await route.abort();
  });
  try {
    await page.goto("/article.html", { waitUntil: "commit" });
    await page.waitForFunction(
      () => window.justif !== undefined && document.readyState === "interactive",
      null,
      { polling: 10 },
    );
    const managed = await page.evaluate(async () => {
      document.getElementById("pending")!.remove();
      await window.justif!.booted;
      return window.justif!.controllers.map((c) => c.managed.length);
    });
    expect(managed).toEqual([1]);
  } finally {
    release();
  }
});

test("a stylesheet that failed before the module ran does not hold the scan until load", async ({
  page,
}) => {
  await page.route("**/article.html", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html>
        <link rel="stylesheet" href="/missing.css">
        <script type="module" async src="/dist/auto.js"></script>
        <img src="/unrelated.png" alt="">
        <p id="prose" style="text-align: justify">One line.</p>`,
    }),
  );
  let failed!: () => void;
  const stylesheetFailed = new Promise<void>((resolve) => {
    failed = resolve;
  });
  await page.route("**/missing.css", async (route) => {
    await route.fulfill({ status: 404, body: "" });
    failed();
  });
  // The module runs only after the stylesheet has already failed.
  await page.route("**/dist/auto.js", async (route) => {
    await stylesheetFailed;
    await new Promise((resolve) => setTimeout(resolve, 100));
    await route.continue();
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/unrelated.png", async (route) => {
    await gate;
    await route.abort();
  });
  try {
    await page.goto("/article.html", { waitUntil: "commit" });
    await page.waitForFunction(() => window.justif !== undefined, null, { polling: 10 });
    const result = await page.evaluate(async () => {
      await window.justif!.booted;
      return {
        managed: window.justif!.controllers.map((c) => c.managed.length),
        beforeLoad: document.readyState !== "complete",
      };
    });
    expect(result).toEqual({ managed: [1], beforeLoad: true });
  } finally {
    release();
  }
});

function readTypography(page: Page) {
  return page.evaluate(() => {
    const p = document.querySelector("#prose")!;
    const { left, top } = p.getBoundingClientRect();
    return {
      lines: window.__justifLines(p).lines.map((line) => line.texts),
      italics: [...p.querySelectorAll("em")].map((em) => {
        const rect = em.getBoundingClientRect();
        return { x: rect.left - left, y: rect.top - top };
      }),
    };
  });
}

test("a late italic face converges to the same breaks and positions as a preloaded face", async ({
  page,
}) => {
  async function loadArticle(delayItalic: boolean) {
    await page.goto("/test-e2e/fixture.html");
    await page.evaluate(async (delay) => {
      const style = document.createElement("style");
      style.textContent = ["Roman", "Italic"]
        .map(
          (name) => `@font-face {
        font-family: Coelacanth;
        font-style: ${name === "Italic" ? "italic" : "normal"};
        font-display: swap;
        src: url("/demo/fonts/Coelacanth-${name}-0.9.0.woff2?${delay ? "late" : "control"}");
      }`,
        )
        .join("\n");
      document.head.append(style);
      await document.fonts.load("20px Coelacanth");
      if (!delay) await document.fonts.load("italic 20px Coelacanth");
      document.getElementById("host")!.innerHTML = `
        <p id="prose" style="width: 310px; text-align: justify; font: 20px/1.5 Coelacanth, serif">
          A compositor reads the <em>proof</em> and checks how each word sits on
          the line. Even a <em>slight</em> change in the width of a few letters
          can move the next word and affect the <em>rhythm</em> of the paragraph.
        </p>`;
      const script = document.createElement("script");
      script.type = "module";
      script.src = "/dist/auto.js";
      script.dataset.justifSelector = "#prose";
      document.head.append(script);
    }, delayItalic);
    await page.waitForFunction(() => document.querySelector("#prose")!.hasAttribute("data-justif"));
  }

  await loadArticle(false);
  await page.evaluate(() => window.justif!.booted);
  const control = await readTypography(page);
  expect(control.lines.length).toBeGreaterThan(1);
  expect(control.italics).toHaveLength(3);

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const italicURL = "**/Coelacanth-Italic-0.9.0.woff2?late";
  await page.route(italicURL, async (route) => {
    await gate;
    await route.continue();
  });
  const received = page.waitForResponse(italicURL);
  await loadArticle(true);
  const statusAtBoot = page.evaluate(async () => {
    await window.justif!.booted;
    return [...document.fonts].find(
      (face) => face.family === "Coelacanth" && face.style === "italic",
    )?.status;
  });
  const fallback = await readTypography(page);
  release();
  await (await received).finished();
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  expect(await statusAtBoot).toBe("loaded");
  const settled = await readTypography(page);
  expect(fallback).not.toEqual(settled);
  expect(settled.lines).toEqual(control.lines);
  expect(settled.italics).toHaveLength(control.italics.length);
  for (const [i, word] of settled.italics.entries()) {
    expect(word.x).toBeCloseTo(control.italics[i]!.x, 1);
    expect(word.y).toBeCloseTo(control.italics[i]!.y, 1);
  }
});
