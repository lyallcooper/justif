import { expect, type Page, test } from "@playwright/test";

/**
 * A paragraph's life with a controller: who owns it, what survives a
 * transition between rendered and native layout, and what teardown gives back.
 *
 * The fixture globals (`window.__justif`, `window.__justifLines`) are typed
 * where the fixtures are documented, in justif.spec.ts.
 */

async function openFixture(page: Page): Promise<void> {
  await page.goto("/test-e2e/fixture.html");
  await page.waitForFunction(() => window.__ready === true);
}

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

test("a second controller leaves a paragraph another holds in native one-line layout alone", async ({
  page,
}) => {
  const r = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    host.replaceChildren();
    const p = document.createElement("p");
    // One line at this measure, opening on a mark that hangs: the owner sets it
    // natively, with the hang written as an inline `text-indent`.
    p.textContent = "“Short enough for one line.”";
    host.append(p);
    const { justify } = window.__justif;
    const a = justify(p, { hangingPunctuation: "first-line-and-line-ends" });
    await a.ready;
    const afterA = {
      indent: p.style.textIndent,
      managed: a.managed.length,
      enhanced: p.hasAttribute("data-justif"),
    };
    const b = justify(p, { hangingPunctuation: "first-line-and-line-ends" });
    await b.ready;
    const afterB = {
      indent: p.style.textIndent,
      aManaged: a.managed.length,
      bManaged: b.managed.length,
    };
    b.destroy();
    const afterBDestroyed = { indent: p.style.textIndent, aManaged: a.managed.length };
    a.destroy();
    return { afterA, afterB, afterBDestroyed, finalStyle: p.getAttribute("style") };
  });
  // The premise: a native one-line paragraph carrying a hang.
  expect(r.afterA.enhanced).toBe(false);
  expect(r.afterA.managed).toBe(1);
  expect(r.afterA.indent).toMatch(/^-\d/);
  // The second controller neither compounds the hang nor takes the paragraph.
  expect(r.afterB.indent).toBe(r.afterA.indent);
  expect(r.afterB.aManaged).toBe(1);
  expect(r.afterB.bManaged).toBe(0);
  // Tearing the bystander down changes nothing; tearing the owner down gives
  // the author's paragraph back with no hang left behind.
  expect(r.afterBDestroyed).toEqual({ indent: r.afterA.indent, aManaged: 1 });
  expect(r.finalStyle).toBeNull();
});

/** Settled: two frames for queued slices to start, then no DOM change across
 * one sampling interval. */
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

/** Every visual line of each `#host` paragraph, as its words. */
async function lineTexts(page: Page): Promise<string[][]> {
  return page.evaluate(() =>
    [...document.querySelectorAll("#host p")].map((p) =>
      window.__justifLines(p).lines.map((line) => line.texts.join(" ")),
    ),
  );
}

test("a paragraph that is not rendered is waited for, not declined", async ({ page }) => {
  const skips = await page.evaluate(async () => {
    const reasons: string[] = [];
    const j = window.__justif;
    j.controller = j.justify(document.querySelectorAll("#host p"), {
      onSkip: (_p: HTMLElement, reason: string) => reasons.push(reason),
    });
    await j.controller.ready;
    (window as Window & { __skips?: string[] }).__skips = reasons;
    return reasons.length;
  });
  expect(skips).toBe(0);
  await waitForQuiescence(page);
  const visible = await lineTexts(page);
  // Options that move breaks, so a paragraph still showing the old layout is
  // told apart from one laid out with these.
  const changed = { tracking: false, expansion: false, spacing: { shrink: 0, stretch: 2 } };
  await page.evaluate((config) => window.__justif.controller!.applyLayoutOptions(config), changed);
  await waitForQuiescence(page);
  const expected = await lineTexts(page);
  expect(expected).not.toEqual(visible);
  await page.evaluate(() => window.__justif.controller!.applyLayoutOptions({}));
  await waitForQuiescence(page);
  expect(await lineTexts(page)).toEqual(visible);

  // A closed tab: every re-measure while hidden must leave the paragraphs
  // managed, and showing them again must show the layout the options now ask
  // for, at a width that has not changed.
  const hidden = await page.evaluate(async (config) => {
    const c = window.__justif.controller!;
    const host = document.getElementById("host")!;
    host.style.display = "none";
    c.refresh();
    c.applyLayoutOptions(config);
    const managedWhileHidden = c.managed.length;
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
    host.style.display = "";
    return {
      managedWhileHidden,
      skips: [...(window as Window & { __skips?: string[] }).__skips!],
    };
  }, changed);
  expect(hidden).toEqual({ managedWhileHidden: 2, skips: [] });
  await waitForQuiescence(page);
  const shown = await page.evaluate(() => ({
    managed: window.__justif.controller!.managed.length,
    enhanced: [...document.querySelectorAll("#host p")].map((p) => p.hasAttribute("data-justif")),
    skips: [...(window as Window & { __skips?: string[] }).__skips!],
  }));
  expect(shown).toEqual({ managed: 2, enhanced: [true, true], skips: [] });
  expect(await lineTexts(page)).toEqual(expected);
  // The wrap guarantee's correction, parked while nothing could be measured,
  // reaches the paragraph once it is shown: every justified line is flush.
  const deviations = await page.evaluate(() =>
    [...document.querySelectorAll("#host p")].flatMap((p) => {
      const g = window.__justifLines(p);
      return g.lines.slice(0, -1).map((line) => Math.abs(line.right - g.contentRight));
    }),
  );
  expect(Math.max(...deviations)).toBeLessThan(1);
});

test("a hidden float paragraph survives refresh()", async ({ page }) => {
  await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      #hidden-float-panel { width: 340px; }
      #hidden-float { margin: 0; font: 17px/24px Georgia, serif; text-align: justify; }
      #hidden-float > .marker { float: left; width: 76px; height: 72px; margin-right: 8px; }
    `;
    document.head.append(style);
    const panel = document.createElement("div");
    panel.id = "hidden-float-panel";
    const p = document.createElement("p");
    p.id = "hidden-float";
    p.innerHTML = `<span class="marker"></span>Among the numerous advantages promised by a well constructed Union, none deserves to be more accurately developed than its tendency to break and control the violence of faction. The careful setting of every line makes the relationship visible.`;
    panel.append(p);
    document.getElementById("host")!.replaceChildren(panel);
    window.__justif.controller = window.__justif.justify([p], {
      onSkip: (_paragraph: HTMLElement, reason: string) => {
        p.dataset.skipReason = reason;
      },
    });
    await window.__justif.controller.ready;
  });
  await waitForQuiescence(page, "#hidden-float");
  const read = () =>
    page.evaluate(() => {
      const p = document.getElementById("hidden-float")!;
      const left = p.getBoundingClientRect().left;
      return {
        managed: window.__justif.controller!.managed.length,
        enhanced: p.hasAttribute("data-justif"),
        skipReason: p.dataset.skipReason,
        intruded: [...p.querySelectorAll<HTMLElement>(":scope > .justif-seg")].filter(
          (el) => el.getBoundingClientRect().left > left + 20,
        ).length,
      };
    });
  const before = await read();
  expect(before.enhanced).toBe(true);
  expect(before.intruded).toBeGreaterThanOrEqual(2);

  await page.evaluate(async () => {
    const panel = document.getElementById("hidden-float-panel")!;
    panel.style.display = "none";
    window.__justif.controller!.refresh();
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
    panel.style.display = "";
  });
  await waitForQuiescence(page, "#hidden-float");
  expect(await read()).toEqual(before);
});
