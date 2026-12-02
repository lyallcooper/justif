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

/**
 * Unmanaged content around #host: a heading before it and, after it, a block
 * holding hidden text, a nested block and a table. That is the structure a
 * plain-text serializer has to get right on its own.
 */
async function surroundHost(page: Page): Promise<void> {
  await page.evaluate(() => {
    const host = document.getElementById("host")!;
    const before = document.createElement("h2");
    before.id = "before-host";
    before.innerHTML = 'Chapter <span style="display:none">SECRET</span>One';
    host.before(before);
    const after = document.createElement("div");
    after.id = "after-host";
    after.innerHTML =
      '<span style="display:none">HIDDEN</span><div>NOSELECT</div>' +
      "<table><tbody><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></tbody></table>";
    host.after(after);
  });
}

/** Copy `range` through a synthetic copy event, as the tests above do. */
function copyRange(range: Range): { prevented: boolean; plain: string; html: string } {
  const sel = getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  const e = new ClipboardEvent("copy", { clipboardData: new DataTransfer(), cancelable: true });
  document.dispatchEvent(e);
  sel.removeAllRanges();
  return {
    prevented: e.defaultPrevented,
    plain: e.clipboardData!.getData("text/plain"),
    html: e.clipboardData!.getData("text/html"),
  };
}

test("plain text copied across managed and unmanaged content matches the native copy", async ({
  page,
}) => {
  await surroundHost(page);
  // The browser's own serialization of the same selections, taken before
  // anything is enhanced.
  const native = await page.evaluate(() => {
    const read = (range: Range) => {
      const sel = getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      const text = sel.toString();
      sel.removeAllRanges();
      return text;
    };
    const after = document.createRange();
    after.setStartBefore(document.getElementById("p2")!);
    after.setEndAfter(document.getElementById("after-host")!);
    const before = document.createRange();
    before.setStartBefore(document.getElementById("before-host")!);
    before.setEndAfter(document.getElementById("p1")!);
    const both = document.createRange();
    both.selectNodeContents(document.getElementById("host")!);
    return { after: read(after), before: read(before), both: read(both) };
  });
  // Guard against a vacuous pass: the native text really has the structure.
  expect(native.after).toContain("NOSELECT\na\tb\nc\td");
  expect(native.after).not.toContain("HIDDEN");
  expect(native.before).not.toContain("SECRET");

  await enhance(page, { hyphenate: true });
  const copied = await page.evaluate((copyRangeSource) => {
    const copy = new Function(`return (${copyRangeSource})`)() as (r: Range) => {
      prevented: boolean;
      plain: string;
    };
    const after = document.createRange();
    after.setStartBefore(document.getElementById("p2")!);
    after.setEndAfter(document.getElementById("after-host")!);
    const before = document.createRange();
    before.setStartBefore(document.getElementById("before-host")!);
    before.setEndAfter(document.getElementById("p1")!);
    const both = document.createRange();
    both.selectNodeContents(document.getElementById("host")!);
    const enhanced = document.querySelectorAll("#host [data-justif]").length;
    return { enhanced, after: copy(after), before: copy(before), both: copy(both) };
  }, copyRange.toString());
  expect(copied.enhanced).toBe(2);
  for (const key of ["after", "before", "both"] as const) {
    expect(copied[key].prevented, key).toBe(true);
    expect(copied[key].plain, key).toBe(native[key]);
  }
});

test("a copy reaching past the managed paragraphs leaves the selection as it was", async ({
  page,
}) => {
  await surroundHost(page);
  await enhance(page, { hyphenate: true });
  const r = await page.evaluate(() => {
    const sel = getSelection()!;
    const heading = document.getElementById("before-host")!.lastChild!;
    const seg = document.querySelector("#p1 .justif-seg")!.firstChild!;
    // Backward: anchored in the paragraph, extended up into the heading.
    sel.setBaseAndExtent(seg, 5, heading, 1);
    const before = [sel.anchorNode, sel.anchorOffset, sel.focusNode, sel.focusOffset];
    const e = new ClipboardEvent("copy", { clipboardData: new DataTransfer(), cancelable: true });
    document.dispatchEvent(e);
    const after = [sel.anchorNode, sel.anchorOffset, sel.focusNode, sel.focusOffset];
    return {
      prevented: e.defaultPrevented,
      plain: e.clipboardData!.getData("text/plain"),
      same: before.every((v, i) => v === after[i]),
    };
  });
  expect(r.prevented).toBe(true);
  expect(r.plain.startsWith("ne\n")).toBe(true);
  expect(r.plain).toContain("In ol");
  expect(r.same).toBe(true);
});

test("copied HTML carries the author's markup, not the layout scaffolding", async ({ page }) => {
  await page.evaluate(() => {
    // Painted, padded inline code opening the first line: its clone carries
    // the protrusion margin that hangs the padding into the margin.
    const p = document.createElement("p");
    p.id = "p-code";
    p.setAttribute("style", "width: 210px; color: rgb(1, 2, 3);");
    p.innerHTML =
      '<code style="background:#eee;padding:0 7px">justify()</code> calls ' +
      "<code style=\"background:#eee\">fetch()</code> and " +
      "<code style=\"background:#eee\">read()</code> may each return early, so " +
      "every caller of <code style=\"background:#eee\">open()</code> has to check " +
      "for <code style=\"background:#eee\">null</code> before it touches " +
      "<code style=\"background:#eee\">data</code>, and only then hand it on to " +
      "<code style=\"background:#eee\">write()</code> for the final " +
      "<code style=\"background:#eee\">flush()</code> of the stream.";
    document.getElementById("host")!.append(p);
  });
  const source = await page.evaluate(() => {
    const html = (id: string, whole: boolean) => {
      const range = document.createRange();
      if (whole) range.selectNode(document.getElementById(id)!);
      else range.selectNodeContents(document.getElementById(id)!);
      const div = document.createElement("div");
      div.append(range.cloneContents());
      return div.innerHTML;
    };
    return {
      p2: html("p2", true),
      code: html("p-code", false),
      chip: html("p-chip", false),
    };
  });
  await enhance(page, { hyphenate: true });
  await page.evaluate(async () => {
    const c = window.__justif.justify(document.querySelectorAll("#obj-host p"), {});
    await c.ready;
  });
  const r = await page.evaluate((copyRangeSource) => {
    const copy = new Function(`return (${copyRangeSource})`)() as (r: Range) => { html: string };
    const html = (id: string, whole: boolean) => {
      const range = document.createRange();
      if (whole) range.selectNode(document.getElementById(id)!);
      else range.selectNodeContents(document.getElementById(id)!);
      return copy(range).html;
    };
    const codeMargins = [...document.querySelectorAll<HTMLElement>("#p-code code")].filter(
      (el) => el.style.marginInlineStart !== "" || el.style.marginInlineEnd !== "",
    ).length;
    return {
      enhanced: ["p2", "p-code", "p-chip"].map((id) =>
        document.getElementById(id)!.hasAttribute("data-justif"),
      ),
      codeMargins,
      p2: html("p2", true),
      code: html("p-code", false),
      chip: html("p-chip", false),
    };
  }, copyRange.toString());
  expect(r.enhanced).toEqual([true, true, true]);
  expect(r.codeMargins, "test precondition: an inline clone carries a margin").toBeGreaterThan(0);
  // Source whitespace is collapsed in the enhanced text; nothing else differs.
  const collapse = (html: string) => html.replace(/\s+/g, " ");
  for (const key of ["p2", "code", "chip"] as const) {
    expect(r[key], key).not.toMatch(
      /justif-|data-justif|word-spacing|letter-spacing|margin|size-adjust/,
    );
    expect(collapse(r[key]), key).toBe(collapse(source[key]));
  }
});

test("dragging a selection carries the cleaned text and leaves other drags alone", async ({
  page,
}) => {
  await enhance(page, { hyphenate: true });
  const r = await page.evaluate(() => {
    const p = document.getElementById("p2")!;
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    // What the engine puts in the drag data store before dragstart: the
    // selection's text, layout characters included.
    const raw = sel.toString();
    const drag = (types: Record<string, string>) => {
      const data = new DataTransfer();
      for (const [type, value] of Object.entries(types)) data.setData(type, value);
      const e = new DragEvent("dragstart", { dataTransfer: data, bubbles: true, cancelable: true });
      p.querySelector(".justif-seg")!.dispatchEvent(e);
      return {
        prevented: e.defaultPrevented,
        plain: data.getData("text/plain"),
        html: data.getData("text/html"),
      };
    };
    const selection = drag({ "text/plain": raw, "text/html": p.innerHTML });
    const url = "https://example.com/";
    const link = drag({ "text/uri-list": url, "text/plain": url });
    sel.removeAllRanges();
    return { raw, selection, link };
  });
  expect(r.raw).toMatch(/[ ⁠]/);
  expect(r.selection.prevented).toBe(false);
  expect(r.selection.plain).not.toMatch(/[ ⁠]/);
  expect(r.selection.plain.replace(/\s+/g, " ")).toContain("princess's golden ball");
  expect(r.selection.html).not.toMatch(/justif-seg|⁠/);
  expect(r.selection.html).toContain("<em>");
  expect(r.link.prevented).toBe(false);
  expect(r.link.plain).toBe("https://example.com/");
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
