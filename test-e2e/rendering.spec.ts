// `window.__justif` and friends are typed by the global declaration in
// justif.spec.ts.
import { expect, type Page, test } from "@playwright/test";

async function openFixture(page: Page): Promise<void> {
  await page.goto("/test-e2e/fixture.html");
  await page.waitForFunction(() => window.__ready === true);
}

async function enhance(page: Page, options: object, selector = "#host p"): Promise<void> {
  await page.evaluate(
    async ([opts, sel]) => {
      const j = window.__justif;
      j.controller?.destroy();
      j.controller = j.justify(document.querySelectorAll(sel as string), {
        ...(opts as object),
        hyphenate: (opts as { hyphenate?: boolean }).hyphenate ? j.hyphenateEnUS : undefined,
      });
      await j.controller.ready;
    },
    [options, selector] as const,
  );
}

/**
 * Resolve once `selector`'s subtree has stopped mutating: its innerHTML is
 * unchanged across two samples ~120ms apart, bounded at ~2s.
 */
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

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

// ---------------------------------------------------------------------------
// Segment stylesheet
// ---------------------------------------------------------------------------

test("the segment stylesheet comes back after the page replaces adoptedStyleSheets", async ({
  page,
}) => {
  await enhance(page, { hyphenate: true });
  const r = await page.evaluate(async () => {
    const whiteSpace = () =>
      getComputedStyle(document.querySelector("#host .justif-seg")!).whiteSpace;
    const initial = whiteSpace();

    // Code that owns the list outright, as CSS-in-JS and component libraries do.
    const theirs = new CSSStyleSheet();
    theirs.replaceSync("#host { outline: 0 solid transparent; }");
    document.adoptedStyleSheets = [theirs];
    const dropped = whiteSpace();
    window.__justif.controller!.refresh();
    const afterRefresh = whiteSpace();
    const kept = document.adoptedStyleSheets.includes(theirs);
    const count = document.adoptedStyleSheets.length;

    // A fresh controller recovers as well, not only the one that installed it.
    window.__justif.controller!.destroy();
    document.adoptedStyleSheets = [];
    const c = window.__justif.justify(document.querySelectorAll("#host p"), {});
    await c.ready;
    const afterNewController = whiteSpace();
    window.__justif.controller = c;
    return { initial, dropped, afterRefresh, kept, count, afterNewController };
  });
  expect(r.initial).toBe("nowrap");
  // Precondition: replacing the list really does take the rule away.
  expect(r.dropped).toBe("normal");
  expect(r.afterRefresh).toBe("nowrap");
  expect(r.kept).toBe(true);
  expect(r.count).toBe(2);
  expect(r.afterNewController).toBe("nowrap");
});

test("the segment stylesheet comes back inside a shadow root", async ({ page }) => {
  const r = await page.evaluate(async () => {
    const host = document.createElement("div");
    host.style.width = "440px";
    document.body.append(host);
    const root = host.attachShadow({ mode: "open" });
    const p = document.createElement("p");
    p.style.cssText = "font: 17px/1.45 Georgia, serif; text-align: justify; margin: 0;";
    p.textContent =
      "In olden times when wishing still helped one, there lived a king " +
      "whose daughters were all beautiful; and the youngest was so beautiful " +
      "that the sun itself, which has seen so much, was astonished whenever " +
      "it shone in her face.";
    root.append(p);
    const c = window.__justif.justify(p, {});
    await c.ready;
    const whiteSpace = () => getComputedStyle(p.querySelector(".justif-seg")!).whiteSpace;
    root.adoptedStyleSheets = [];
    const dropped = whiteSpace();
    c.refresh();
    const restored = whiteSpace();
    c.destroy();
    host.remove();
    return { dropped, restored };
  });
  expect(r.dropped).toBe("normal");
  expect(r.restored).toBe("nowrap");
});

test("the <style> fallback is reinstalled after it is removed", async ({ page }) => {
  const r = await page.evaluate(async () => {
    // Simulate an engine without constructable stylesheets.
    delete (Document.prototype as { adoptedStyleSheets?: unknown }).adoptedStyleSheets;
    const supported = "adoptedStyleSheets" in document;
    const c = window.__justif.justify(document.querySelectorAll("#host p"), {});
    await c.ready;
    const whiteSpace = () =>
      getComputedStyle(document.querySelector("#host .justif-seg")!).whiteSpace;
    const installed = document.getElementById("justif-style") !== null;
    const initial = whiteSpace();
    document.getElementById("justif-style")!.remove();
    const dropped = whiteSpace();
    c.refresh();
    const restored = whiteSpace();
    const count = document.querySelectorAll("#justif-style").length;
    c.destroy();
    return { supported, installed, initial, dropped, restored, count };
  });
  expect(r.supported).toBe(false);
  expect(r.installed).toBe(true);
  expect(r.initial).toBe("nowrap");
  expect(r.dropped).toBe("normal");
  expect(r.restored).toBe("nowrap");
  expect(r.count).toBe(1);
});

// ---------------------------------------------------------------------------
// Clipboard
// ---------------------------------------------------------------------------

test("a copy the page already handled is left alone", async ({ page }) => {
  await enhance(page, { hyphenate: true });
  const r = await page.evaluate(() => {
    const p = document.getElementById("p2")!;
    const own = (e: ClipboardEvent) => {
      e.clipboardData!.setData("text/plain", "CUSTOM");
      e.clipboardData!.setData("text/html", "<b>CUSTOM</b>");
      e.preventDefault();
    };
    document.getElementById("host")!.addEventListener("copy", own);
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    const e = new ClipboardEvent("copy", {
      clipboardData: new DataTransfer(),
      bubbles: true,
      cancelable: true,
    });
    p.dispatchEvent(e);
    sel.removeAllRanges();
    document.getElementById("host")!.removeEventListener("copy", own);
    return {
      plain: e.clipboardData!.getData("text/plain"),
      html: e.clipboardData!.getData("text/html"),
    };
  });
  expect(r.plain).toBe("CUSTOM");
  expect(r.html).toBe("<b>CUSTOM</b>");
});
