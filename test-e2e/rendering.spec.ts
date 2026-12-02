// `window.__justif` and friends are typed by the global declaration in
// helpers/fixture.ts.
import { expect, type Page, test } from "@playwright/test";
import { enhance, openFixture, waitForQuiescence } from "./helpers/fixture.js";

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

test("enhances under a strict Content-Security-Policy (no inline styles)", async ({ page }) => {
  // fixture-csp.html serves style-src 'self': an injected <style> element
  // is blocked, so the segment rules must arrive via adoptedStyleSheets.
  const cspViolations: string[] = [];
  page.on("console", (m) => {
    if (m.text().includes("Content-Security-Policy") || m.text().includes("Refused to apply")) {
      cspViolations.push(m.text());
    }
  });
  await page.goto("/test-e2e/fixture-csp.html");
  await page.waitForFunction(() => window.__ready === true);
  const r = await page.evaluate(async () => {
    const c = window.__justif.justify(document.querySelectorAll("#host p"));
    await c.ready;
    const seg = document.querySelector<HTMLElement>("#host .justif-seg");
    const paragraph = document.querySelector<HTMLElement>("#host [data-justif]");
    const paragraphStyle = paragraph === null ? null : getComputedStyle(paragraph);
    return {
      segs: document.querySelectorAll("#host .justif-seg").length,
      // The load-bearing assertion: the nowrap rule genuinely applies —
      // without it the line model silently collapses.
      whiteSpace: seg === null ? null : getComputedStyle(seg).whiteSpace,
      // Mobile Safari's text autosizing runs after justif has measured and
      // can independently boost the nowrap fragments. Active output opts
      // out without changing the host page's text-sizing policy.
      supportsTextSizeAdjust:
        CSS.supports("text-size-adjust", "100%") ||
        CSS.supports("-webkit-text-size-adjust", "100%"),
      textSizeAdjust:
        paragraphStyle === null
          ? []
          : [
              paragraphStyle.getPropertyValue("text-size-adjust"),
              paragraphStyle.getPropertyValue("-webkit-text-size-adjust"),
            ],
      adopted: document.adoptedStyleSheets.length,
    };
  });
  expect(r.segs).toBeGreaterThan(0);
  expect(r.whiteSpace).toBe("nowrap");
  if (r.supportsTextSizeAdjust) expect(r.textSizeAdjust).toContain("100%");
  expect(r.adopted).toBeGreaterThan(0);
  expect(cspViolations).toEqual([]);
});

test("enhances paragraphs inside shadow DOM (rules reach the shadow root)", async ({ page }) => {
  const r = await page.evaluate(async () => {
    const host = document.createElement("div");
    host.style.width = "440px";
    document.body.append(host);
    const root = host.attachShadow({ mode: "open" });
    const p = document.createElement("p");
    p.style.cssText =
      "font-family: Georgia, serif; font-size: 17px; line-height: 1.45; text-align: justify; margin: 0;";
    p.textContent =
      "In olden times when wishing still helped one, there lived a king " +
      "whose daughters were all beautiful; and the youngest was so beautiful " +
      "that the sun itself, which has seen so much, was astonished whenever " +
      "it shone in her face.";
    root.append(p);
    // Flush is asserted, so no protrusion/expansion (hangs are legitimate
    // deviations), and the deferred wrap-guarantee corrections must settle:
    // poll until the paragraph's DOM is stable across two 120ms samples.
    const c = window.__justif.justify(p, {
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
    });
    await c.ready;
    let last = p.innerHTML;
    for (let i = 0; i < 16; i++) {
      await new Promise((r) => setTimeout(r, 120));
      const now = p.innerHTML;
      if (now === last) break;
      last = now;
    }
    const seg = p.querySelector(".justif-seg");
    const g = window.__justifLines(p);
    const out = {
      enhanced: p.hasAttribute("data-justif"),
      whiteSpace: seg === null ? null : getComputedStyle(seg).whiteSpace,
      adoptedOnRoot: root.adoptedStyleSheets.length,
      lines: g.lines.length,
      maxDev: Math.max(...g.lines.slice(0, -1).map((l) => Math.abs(l.right - g.contentRight))),
    };
    c.destroy();
    host.remove();
    return out;
  });
  expect(r.enhanced).toBe(true);
  expect(r.whiteSpace).toBe("nowrap");
  expect(r.adoptedOnRoot).toBeGreaterThan(0);
  expect(r.lines).toBeGreaterThan(2);
  expect(r.maxDev).toBeLessThan(1);
});

// ---------------------------------------------------------------------------
// Focus and selection across a re-layout
// ---------------------------------------------------------------------------

/** Re-lay out #host at a new width and wait for the resize drain to settle. */
async function resizeHost(page: Page, width: number): Promise<void> {
  await page.evaluate((w) => {
    document.getElementById("host")!.style.width = `${w}px`;
  }, width);
  await waitForQuiescence(page);
}

test("keyboard focus inside a paragraph follows it through a re-layout", async ({ page }) => {
  // WebKit leaves links out of the tab order unless they say otherwise.
  await page.evaluate(() => document.getElementById("link1")!.setAttribute("tabindex", "0"));
  await enhance(page, { hyphenate: true });
  // Reach the link by keyboard, so it matches :focus-visible.
  for (let i = 0; i < 20; i++) {
    await page.keyboard.press("Tab");
    if (await page.evaluate(() => document.activeElement?.id === "link1")) break;
  }
  const before = await page.evaluate(() => {
    const link = document.getElementById("link1")!;
    const w = window as unknown as { __events: string[]; __old: Element };
    w.__events = [];
    w.__old = link;
    for (const type of ["focus", "blur", "focusin", "focusout"]) {
      document.addEventListener(
        type,
        (e) => w.__events.push(`${type}:${(e.target as Element).id || "?"}`),
        true,
      );
    }
    return { id: document.activeElement?.id, visible: link.matches(":focus-visible") };
  });
  expect(before).toEqual({ id: "link1", visible: true });
  // A scroll position the restored focus must not move. (A resize may: it
  // keeps the reader's place as paragraphs change height.)
  const scrolled = await page.evaluate(() => {
    window.scrollTo(0, 40);
    const y = window.scrollY;
    window.__justif.controller!.refresh();
    return { y, after: window.scrollY, focused: document.activeElement?.id };
  });
  expect(scrolled.y).toBe(40);
  expect(scrolled.after).toBe(scrolled.y);
  expect(scrolled.focused).toBe("link1");
  await resizeHost(page, 360);
  const after = await page.evaluate(() => {
    const w = window as unknown as { __events: string[]; __old: Element };
    const active = document.activeElement!;
    return {
      id: active.id,
      replaced: !w.__old.isConnected,
      inParagraph: document.getElementById("p2")!.contains(active),
      visible: active.matches(":focus-visible"),
      events: w.__events,
    };
  });
  expect(after.replaced, "test precondition: the re-layout replaced the link").toBe(true);
  expect(after.id).toBe("link1");
  expect(after.inParagraph).toBe(true);
  expect(after.visible).toBe(true);
  // Focus lands on the new link, once per re-layout, and never anywhere else.
  expect(after.events.filter((e) => e.startsWith("focus:"))).toEqual([
    "focus:link1",
    "focus:link1",
  ]);
});

test("focus inside an inline object follows it through a re-layout", async ({ page }) => {
  const r = await page.evaluate(async () => {
    const chip = document.querySelector("#p-chip .chip")!;
    chip.innerHTML = 'al<span id="chip-button" tabindex="0">pha</span>';
    const c = window.__justif.justify(document.getElementById("p-chip")!, {});
    await c.ready;
    const button = document.getElementById("chip-button")!;
    button.focus();
    const focused = document.activeElement === button;
    c.refresh();
    const active = document.activeElement!;
    return {
      enhanced: document.getElementById("p-chip")!.hasAttribute("data-justif"),
      focused,
      replaced: !button.isConnected,
      id: active.id,
    };
  });
  expect(r).toEqual({ enhanced: true, focused: true, replaced: true, id: "chip-button" });
});

test("pointer focus inside a paragraph comes back without a focus ring", async ({ page }) => {
  await page.evaluate(() => document.getElementById("link1")!.setAttribute("tabindex", "0"));
  await enhance(page, { hyphenate: true });
  await page.evaluate(() =>
    document.getElementById("link1")!.addEventListener("click", (e) => e.preventDefault()),
  );
  await page.click("#link1");
  const before = await page.evaluate(() => {
    const active = document.activeElement!;
    return { id: active.id, visible: active.matches(":focus-visible") };
  });
  expect(before).toEqual({ id: "link1", visible: false });
  const after = await page.evaluate(() => {
    const old = document.activeElement!;
    window.__justif.controller!.refresh();
    const active = document.activeElement!;
    return {
      replaced: !old.isConnected,
      id: active.id,
      visible: active.matches(":focus-visible"),
    };
  });
  expect(after).toEqual({ replaced: true, id: "link1", visible: false });
});

test("a caret and a selection inside a paragraph survive a re-layout", async ({ page }) => {
  await enhance(page, { hyphenate: true });
  /** Characters of #id's text before a boundary point, layout joiners aside. */
  const place = async () =>
    page.evaluate(() => {
      const sel = getSelection()!;
      const offsetIn = (id: string, node: Node, offset: number) => {
        const range = document.createRange();
        range.setStart(document.getElementById(id)!, 0);
        range.setEnd(node, offset);
        return range.toString().replace(/⁠/g, "").length;
      };
      const caret = (window as unknown as { __caret?: boolean }).__caret === true;
      return {
        text: sel.toString().replace(/⁠/g, "").replace(/\s+/g, " "),
        anchor: offsetIn(caret ? "p1" : "p2", sel.anchorNode!, sel.anchorOffset),
        focus: offsetIn(caret ? "p1" : "p2", sel.focusNode!, sel.focusOffset),
        collapsed: sel.isCollapsed,
      };
    });
  /** Remember the selection's anchor node, to show a re-layout replaced it. */
  const mark = () =>
    page.evaluate(() => {
      (window as unknown as { __anchor: Node }).__anchor = getSelection()!.anchorNode!;
    });
  const replaced = () =>
    page.evaluate(() => !(window as unknown as { __anchor: Node }).__anchor.isConnected);

  // A backward selection from inside the first link to the second line.
  await page.evaluate(() => {
    const link = document.getElementById("link1")!.querySelector(".justif-seg")!.firstChild!;
    const start = document.querySelector("#p2 .justif-seg")!.firstChild!;
    getSelection()!.setBaseAndExtent(link, 3, start, 7);
  });
  const selection = await place();
  expect(selection.collapsed).toBe(false);
  await mark();
  await resizeHost(page, 360);
  expect(await replaced(), "test precondition: the re-layout replaced the text").toBe(true);
  expect(await place()).toEqual(selection);
  await mark();
  await page.evaluate(() => window.__justif.controller!.refresh());
  expect(await replaced(), "test precondition: refresh replaced the text").toBe(true);
  expect(await place()).toEqual(selection);

  // A caret in the middle of a word on a line the re-layout moves.
  await page.evaluate(() => {
    (window as unknown as { __caret: boolean }).__caret = true;
    const segs = document.querySelectorAll("#p1 .justif-seg");
    const text = segs[segs.length - 2]!.firstChild!;
    getSelection()!.collapse(text, 4);
  });
  const caret = await place();
  expect(caret.collapsed).toBe(true);
  await mark();
  await resizeHost(page, 300);
  expect(await replaced(), "test precondition: the re-layout replaced the text").toBe(true);
  expect(await place()).toEqual(caret);
});
