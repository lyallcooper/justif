import { expect, type Page, test } from "@playwright/test";
import { enhance, openFixture, waitForQuiescence } from "./helpers/fixture.js";

/**
 * A paragraph's life with a controller: who owns it, what survives a
 * transition between rendered and native layout, and what teardown gives back.
 *
 * The fixture globals (`window.__justif`, `window.__justifLines`) are typed
 * where the fixtures are documented, in helpers/fixture.ts.
 */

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

test("applyLayoutOptions() re-lays out a float paragraph without restoring it", async ({
  page,
}) => {
  await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      #options-float { width: 340px; margin: 0; font: 17px/24px Georgia, serif; text-align: justify; }
      #options-float > .marker { float: left; width: 76px; height: 72px; margin-right: 8px; }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "options-float";
    p.innerHTML = `<span class="marker"></span>Among the numerous advantages promised by a well constructed Union, none deserves to be more accurately developed than its tendency to break and control the violence of faction. The careful setting of every line makes the relationship visible.`;
    document.getElementById("host")!.replaceChildren(p);
    window.__justif.controller = window.__justif.justify([p]);
    await window.__justif.controller.ready;
  });
  await waitForQuiescence(page, "#options-float");
  const read = () =>
    page.evaluate(() => {
      const p = document.getElementById("options-float")!;
      const left = p.getBoundingClientRect().left;
      return {
        enhanced: p.hasAttribute("data-justif"),
        lines: window.__justifLines(p).lines.map((line) => line.texts.join(" ")),
        intruded: [...p.querySelectorAll<HTMLElement>(":scope > .justif-seg")].filter(
          (el) => el.getBoundingClientRect().left > left + 20,
        ).length,
      };
    });
  const before = await read();
  expect(before.enhanced).toBe(true);
  expect(before.intruded).toBeGreaterThanOrEqual(2);

  const kept = await page.evaluate(async () => {
    const p = document.getElementById("options-float")!;
    const clone = p.querySelector(".marker");
    let restored = false;
    // The rendered clone leaving the paragraph means it went back to the
    // author's DOM on the way.
    const watch = new MutationObserver((records) => {
      for (const record of records) {
        if ([...record.removedNodes].includes(clone!)) restored = true;
      }
    });
    watch.observe(p, { childList: true });
    // A wider tracking budget moves this paragraph's breaks.
    window.__justif.controller!.applyLayoutOptions({ tracking: { max: 0.1, shrink: 0.1 } });
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
    watch.disconnect();
    return { restored, same: p.querySelector(".marker") === clone };
  });
  await waitForQuiescence(page, "#options-float");
  const after = await read();
  expect(kept).toEqual({ restored: false, same: true });
  // A real re-layout, still beside the float.
  expect(after.lines).not.toEqual(before.lines);
  expect(after.enhanced).toBe(true);
  expect(after.intruded).toBeGreaterThanOrEqual(2);
});

test("under a strict CSP the author's inline declarations come back live", async ({ page }) => {
  // fixture-csp.html refuses inline style attributes: setAttribute("style")
  // changes the attribute's text there but not the declarations in force, so
  // only what is put back through the CSSOM actually applies.
  await page.goto("/test-e2e/fixture-csp.html");
  await page.waitForFunction(() => window.__ready === true);
  const r = await page.evaluate(async () => {
    const violations: string[] = [];
    document.addEventListener("securitypolicyviolation", (e) =>
      violations.push(e.violatedDirective),
    );
    const host = document.getElementById("host")!;
    const p = document.getElementById("p1")!;
    const em = document.createElement("em");
    em.style.color = "rgb(1, 2, 3)";
    em.textContent = "whose";
    const text = p.firstChild as Text;
    const at = text.data.indexOf("whose");
    text.splitText(at).deleteData(0, "whose".length);
    p.insertBefore(em, text.nextSibling);
    // Declined: capitalization is outside the supported text transforms.
    const declined = document.createElement("p");
    declined.style.fontFamily = "Georgia, serif";
    declined.style.fontSize = "17px";
    declined.style.textAlign = "justify";
    declined.style.textTransform = "capitalize";
    declined.textContent = "This paragraph keeps native justification throughout its life.";
    host.append(declined);
    const read = (el: HTMLElement) => ({
      attribute: el.getAttribute("style"),
      declarations: el.style.cssText,
      textAlign: getComputedStyle(el).textAlign,
    });
    const before = { p: read(p), em: read(em), declined: read(declined) };
    const controller = window.__justif.justify([p, declined]);
    await controller.ready;
    const during = {
      enhanced: p.hasAttribute("data-justif"),
      textAlign: getComputedStyle(p).textAlign,
      declined: read(declined),
      managed: controller.managed.length,
    };
    controller.destroy();
    return {
      before,
      during,
      after: { p: read(p), em: read(em), declined: read(declined) },
      violations,
    };
  });
  expect(r.during.enhanced).toBe(true);
  expect(r.during.managed).toBe(1);
  expect(r.during.textAlign).toBe("left");
  // The scan's temporary autosizing opt-out is gone from a paragraph it declined.
  expect(r.during.declined).toEqual(r.before.declined);
  // Teardown: the attribute text AND the declarations in force are the author's.
  expect(r.after).toEqual(r.before);
  expect(r.after.p.textAlign).toBe("justify");
  // Nothing justif writes asks the policy for an exception it would refuse.
  expect(r.violations).toEqual([]);
});

test("an author's inline edit survives every transition and teardown", async ({ page }) => {
  const r = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    host.replaceChildren();
    host.style.width = "900px";
    // One line at 900px, several at 240px, and opening on a mark that hangs,
    // so the native state carries justif's inline `text-indent`.
    const make = () => {
      const p = document.createElement("p");
      p.textContent = "“The careful setting of every line makes the relationship visible.”";
      host.append(p);
      return p;
    };
    const edited = make();
    const untouched = make();
    const controller = window.__justif.justify([edited, untouched], {
      hangingPunctuation: "first-line-and-line-ends",
    });
    await controller.ready;
    const frames = () =>
      new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
    const until = async (enhanced: boolean) => {
      for (let i = 0; i < 60 && edited.hasAttribute("data-justif") !== enhanced; i++) {
        await frames();
      }
    };
    const snapshot = () => ({
      enhanced: edited.hasAttribute("data-justif"),
      hang: edited.style.textIndent !== "",
      opacity: edited.style.opacity,
      managed: controller.managed.length,
    });
    const nativeAtStart = snapshot();
    // A page script edits the paragraph while it sits in native layout...
    edited.style.opacity = "0.5";
    host.style.width = "240px";
    await until(true);
    const promoted = snapshot();
    // ...and keeps it through the enhancement and back.
    host.style.width = "900px";
    await until(false);
    const demoted = snapshot();
    host.style.width = "240px";
    await until(true);
    controller.destroy();
    return {
      nativeAtStart,
      promoted,
      demoted,
      editedStyle: edited.getAttribute("style"),
      untouchedStyle: untouched.getAttribute("style"),
    };
  });
  expect(r.nativeAtStart).toEqual({ enhanced: false, hang: true, opacity: "", managed: 2 });
  expect(r.promoted).toEqual({ enhanced: true, hang: false, opacity: "0.5", managed: 2 });
  expect(r.demoted).toEqual({ enhanced: false, hang: true, opacity: "0.5", managed: 2 });
  // Teardown takes off justif's declarations and nothing else.
  expect(r.editedStyle).toBe("opacity: 0.5;");
  expect(r.untouchedStyle).toBeNull();
});

test("auto drop-in: an inline option edit survives the regroup it causes", async ({ page }) => {
  await page.goto("/test-e2e/fixture-auto-css.html");
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  const r = await page.evaluate(async () => {
    const g = window as Window & {
      justif?: {
        booted: Promise<void>;
        reconfigure: () => Promise<void>;
        controllers: Array<{ paragraphs: readonly HTMLElement[]; managed: readonly HTMLElement[] }>;
      };
    };
    await g.justif!.booted;
    const p = document.getElementById("plain")!;
    const groupOf = () =>
      g.justif!.controllers.find((c) => c.managed.includes(p))?.paragraphs.map((q) => q.id) ?? [];
    const before = groupOf();
    const read = () => ({
      group: groupOf(),
      tracking: p.style.getPropertyValue("--justif-tracking"),
    });
    // Splits #plain off the group it shares, so that group's controller is torn
    // down and rebuilt rather than reconfigured in place. The drop-in notices
    // by itself, once the property's change has finished computing.
    p.style.setProperty("--justif-tracking", "none");
    const deadline = performance.now() + 3000;
    while (performance.now() < deadline && groupOf().length !== 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const split = read();
    // Settled: the teardown that split it must not have taken the edit with it,
    // or the next notice would merge the paragraph straight back.
    await new Promise((resolve) => setTimeout(resolve, 600));
    await g.justif!.reconfigure();
    return { before, split, settled: read(), enhanced: p.hasAttribute("data-justif") };
  });
  expect(r.before.length).toBeGreaterThan(1);
  expect(r.split).toEqual({ group: ["plain"], tracking: "none" });
  expect(r.settled).toEqual(r.split);
  expect(r.enhanced).toBe(true);
});

test("a re-read gives back an author's empty class attribute", async ({ page }) => {
  const r = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    host.replaceChildren();
    const text =
      "The extraordinarily complicated development of unquestionably international " +
      "typographical conventions demonstrates considerable responsibility, naturally.";
    const empty = document.createElement("p");
    empty.setAttribute("class", "");
    empty.textContent = text;
    const none = document.createElement("p");
    none.textContent = text;
    host.append(empty, none);
    const controller = window.__justif.justify([empty, none]);
    await controller.ready;
    const sheet = document.createElement("style");
    sheet.textContent = "#host p { letter-spacing: 0.2px }";
    document.head.append(sheet);
    const reread = controller.rescan().length;
    const result = { reread, empty: empty.getAttribute("class"), none: none.getAttribute("class") };
    controller.destroy();
    sheet.remove();
    return result;
  });
  expect(r).toEqual({ reread: 2, empty: "", none: null });
});

test("applyLayoutOptions() leaves the options outside its subset as constructed", async ({
  page,
}) => {
  // Skipping the hyphen-free pass and forcing a break at every hyphenation
  // point makes these breaker options reaching the layout unmistakable.
  const forced = { pretolerance: -1, hyphenPenalty: -10000 };
  await page.evaluate(async () => {
    const j = window.__justif;
    j.controller = j.justify(document.querySelectorAll("#host p"), {
      hyphenate: j.hyphenateEnUS,
    });
    await j.controller.ready;
  });
  await waitForQuiescence(page);
  const constructed = await lineTexts(page);

  // The premise: the same penalty given at construction does change the lines.
  await page.evaluate(async (penalty) => {
    const j = window.__justif;
    j.controller!.destroy();
    j.controller = j.justify(document.querySelectorAll("#host p"), {
      hyphenate: j.hyphenateEnUS,
      ...penalty,
    });
    await j.controller.ready;
  }, forced);
  await waitForQuiescence(page);
  expect(await lineTexts(page)).not.toEqual(constructed);

  await page.evaluate(async () => {
    const j = window.__justif;
    j.controller!.destroy();
    j.controller = j.justify(document.querySelectorAll("#host p"), {
      hyphenate: j.hyphenateEnUS,
    });
    await j.controller.ready;
  });
  await waitForQuiescence(page);
  // An untyped caller handing over a whole option object.
  await page.evaluate((config) => window.__justif.controller!.applyLayoutOptions(config as never), {
    ...forced,
    tracking: true,
  });
  await waitForQuiescence(page);
  expect(await lineTexts(page)).toEqual(constructed);
});

test("applyLayoutOptions re-lays out in place, keeping what it does not own", async ({ page }) => {
  // Same configuration as the rectangular-endings test: a roomier stretch pool
  // keeps a flush ending reachable at the fixture's own measure.
  await page.evaluate(async () => {
    const w = window as unknown as { __relayouts: number };
    w.__relayouts = 0;
    const j = window.__justif;
    j.controller?.destroy();
    j.controller = j.justify(document.querySelectorAll("#host p"), {
      hyphenate: j.hyphenateEnUS,
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
      tracking: false,
      spacing: { stretch: 1, shrink: 1 / 3 },
      lastLineMinWidth: 1,
      onRelayout: () => w.__relayouts++,
    });
    await j.controller.ready;
  });
  await waitForQuiescence(page);

  const readState = () =>
    page.evaluate(() => {
      const p = document.getElementById("p1")!;
      const g = window.__justifLines(p);
      const last = g.lines[g.lines.length - 1]!;
      return {
        endingGap: +(g.contentRight - last.right).toFixed(2),
        enhanced: p.hasAttribute("data-justif"),
        managed: window.__justif.controller!.managed.length,
        relayouts: (window as unknown as { __relayouts: number }).__relayouts,
      };
    });

  const before = await readState();
  // Complete replacement: `spacing` and `lastLineMinWidth` are omitted, so both
  // must fall back to the library defaults rather than persisting.
  await page.evaluate(() => {
    window.__justif.controller!.applyLayoutOptions({
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
      tracking: false,
    });
  });
  await waitForQuiescence(page);
  const after = await readState();
  const result = {
    before,
    after,
    relayoutsBefore: before.relayouts,
    relayoutsAfter: after.relayouts,
  };

  // Rectangular endings before; the default 0.33 floor lets it be ragged after.
  expect(result.before.endingGap).toBeLessThan(1);
  expect(result.after.endingGap).toBeGreaterThan(1);
  // Still the same live enhancement — not torn down and rebuilt.
  expect(result.before.enhanced).toBe(true);
  expect(result.after.enhanced).toBe(true);
  expect(result.after.managed).toBe(result.before.managed);
  // `onRelayout` is outside LayoutOptions, so it survived — and it reports the
  // reconfiguration itself, like any other re-layout.
  expect(result.relayoutsAfter).toBeGreaterThan(result.relayoutsBefore);
});

/**
 * Everything the breaker itself is configured by has to reach it, not just
 * the settings the run metrics are rebuilt from. Only `lastLineMinWidth`
 * moves here — the spacing pool is identical either side — so a rendering
 * that does not change is a reconfiguration the line breaking never saw.
 */
test("applyLayoutOptions reaches the line breaker, not only the metrics", async ({ page }) => {
  const config = {
    protrusion: false,
    hangingPunctuation: "none",
    expansion: false,
    tracking: false,
    spacing: { stretch: 1, shrink: 1 / 3 },
  };
  await page.evaluate(async (config) => {
    const j = window.__justif;
    j.controller?.destroy();
    j.controller = j.justify(document.querySelectorAll("#host p"), {
      ...config,
      hyphenate: j.hyphenateEnUS,
      lastLineMinWidth: 0,
    });
    await j.controller.ready;
  }, config);
  await waitForQuiescence(page);

  const endingGap = () =>
    page.evaluate(() => {
      const g = window.__justifLines(document.getElementById("p1")!);
      return +(g.contentRight - g.lines[g.lines.length - 1]!.right).toFixed(2);
    });

  const before = await endingGap();
  await page.evaluate((config) => {
    window.__justif.controller!.applyLayoutOptions({ ...config, lastLineMinWidth: 1 });
  }, config);
  await waitForQuiescence(page);
  const after = await endingGap();

  // Ragged at 0, rectangular at 1.
  expect(before).toBeGreaterThan(1);
  expect(after).toBeLessThan(1);
});

test("applyLayoutOptions keeps the hyphenator it was constructed with", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const p = document.createElement("p");
    // A measure too narrow for the long word: hyphenation is not merely
    // preferred here, it is the only way to set the paragraph.
    p.style.cssText = "width: 120px; text-align: justify; font: 17px Georgia, serif";
    p.textContent = "Alpha beta antidisestablishmentarianism gamma delta epsilon zeta eta theta.";
    host.append(p);
    const skips: string[] = [];
    const controller = window.__justif.justify(p, {
      hyphenate: window.__justif.hyphenateEnUS,
      expansion: false,
      tracking: false,
      onSkip: (_el: HTMLElement, reason: string) => skips.push(reason),
    });
    await controller.ready;
    const before = p.querySelectorAll(".justif-hyphen").length;
    controller.applyLayoutOptions({ protrusion: false, hangingPunctuation: "none" });
    const after = p.querySelectorAll(".justif-hyphen").length;
    controller.destroy();
    p.remove();
    return { before, after, skips };
  });

  expect(result.skips).toEqual([]);
  expect(result.before).toBeGreaterThan(0);
  // Still hyphenating after the reconfiguration: `hyphenate` is outside
  // LayoutOptions, so replacing the layout config cannot drop it.
  expect(result.after).toBeGreaterThan(0);
});

test("destroy() restores the original DOM byte-identically", async ({ page }) => {
  const before = await page.evaluate(() => document.getElementById("host")!.innerHTML);
  await enhance(page, { hyphenate: true });
  const enhanced = await page.evaluate(() => document.getElementById("host")!.innerHTML);
  expect(enhanced).not.toBe(before);
  await page.evaluate(() => window.__justif.controller!.destroy());
  const after = await page.evaluate(() => document.getElementById("host")!.innerHTML);
  expect(after).toBe(before);
});

test("justify() is idempotent and foreign controllers don't hijack state", async ({ page }) => {
  await enhance(page, { hyphenate: true });
  const first = await page.locator(".justif-seg").count();
  const html = await page.evaluate(() => document.getElementById("host")!.innerHTML);
  await page.evaluate(async () => {
    const j = window.__justif;
    const c = j.justify(document.querySelectorAll("#host p"), { lastLineMinWidth: 0.33 });
    await c.ready;
    c.destroy();
  });
  const second = await page.locator(".justif-seg").count();
  expect(second).toBe(first);
  const htmlAfter = await page.evaluate(() => document.getElementById("host")!.innerHTML);
  expect(htmlAfter).toBe(html);
});
