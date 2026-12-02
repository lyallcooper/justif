import { expect, test } from "@playwright/test";
import { enhance, openFixture } from "./helpers/fixture.js";
import { readGeometry } from "./helpers/geometry.js";

/**
 * Fonts as they load and as authors configure them: faces that arrive late or
 * in unicode-range subsets, arbitrary variants and feature settings, and the
 * letter-spacing tracking adds, which must not cost an author's ligatures or
 * features.
 */

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

test("re-justifies for a face that starts loading after the first layout", async ({ page }) => {
  // WebKit fires `loading` for a FontFace-API load but never `loadingdone`
  // (verified in all three engines), and the initial `fonts.load()` pass only
  // covers faces already named when justify() ran. A face that arrived after
  // that therefore reached no listener at all: the paragraph kept the
  // FALLBACK's line breaks and widths indefinitely, with no event to correct
  // it. `fonts.ready` after a `loading` event is the portable signal.
  const r = await page.evaluate(async () => {
    const FACE = "JunicodeArrivesLate";
    const host = document.getElementById("host")!;
    const p = document.createElement("p");
    // The face is NOT loaded yet, so this first justifies in the fallback.
    p.style.cssText = `font-family:"${FACE}", monospace;text-align:justify;width:300px`;
    p.textContent =
      "them the that this then they there their theme thence thermal took time " +
      "these those through thought thorough threshold therefore thereafter";
    host.append(p);

    const lines = (): string[] =>
      [...p.querySelectorAll<HTMLElement>(".justif-seg")].map((s) => (s.textContent ?? "").trim());

    const controller = window.__justif.justify(p, { hyphenate: undefined });
    await controller.ready;
    const beforeLoad = lines();

    // The face arrives only now — after the controller has converged once.
    const face = new FontFace(FACE, 'url("/demo/fonts/Junicode-Roman.ttf")');
    document.fonts.add(face);
    await face.load();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const afterLoad = lines();
    controller.destroy();
    p.remove();
    return { beforeLoad, afterLoad };
  });
  // Junicode is far narrower than the monospace fallback, so a re-layout must
  // change how the words fall. Unchanged lines mean the load went unnoticed.
  expect(r.beforeLoad.length, "fixture did not produce a multi-line paragraph").toBeGreaterThan(1);
  expect(r.afterLoad, "paragraph kept its fallback layout after the font arrived").not.toEqual(
    r.beforeLoad,
  );
});

test("tracking's letter-spacing does not cost ligatures", async ({ page }) => {
  const r = await page.evaluate(async () => {
    // Georgia has no common ligatures; use Junicode (fi/ffi/ffl) so the
    // width comparison actually detects ligation.
    const face = new FontFace("Junicode", 'url("/demo/fonts/Junicode-Roman.ttf")');
    document.fonts.add(await face.load());
    const p = document.createElement("p");
    p.style.fontFamily = "Junicode";
    p.textContent =
      "An afflicted official fills a difficult office efficiently, and the affliction " +
      "of officialdom fills every difficult office with efficient officials again.";
    document.getElementById("host")!.append(p);
    // expansion: false — a line set at font-stretch ≠ 100% would widen the
    // measured word relative to any 100%-stretch reference.
    const ctl = window.__justif.justify(p, {
      tracking: true,
      expansion: false,
      hyphenate: undefined,
    });
    await ctl.ready;
    // Find a tracked segment containing an ffi word and measure the word.
    const seg = [...p.querySelectorAll<HTMLElement>(".justif-seg")].find(
      (el) =>
        el.style.letterSpacing !== "" &&
        /difficult|official|affliction|office/.test(el.textContent ?? ""),
    );
    let out: { ls: number; features: string; word: number; unligated: number } | null = null;
    if (seg) {
      const m = /difficult|official|affliction|office/.exec(seg.textContent ?? "")!;
      const range = document.createRange();
      const node = seg.firstChild as Text;
      range.setStart(node, m.index);
      range.setEnd(node, m.index + m[0].length);
      const word = range.getBoundingClientRect().width;
      // Unligated reference measured in the DOM with the segment's own
      // letter-spacing. (A canvas with ctx.letterSpacing is NOT a portable
      // reference: Chromium's canvas drops ligatures under letter-spacing,
      // but Firefox's and WebKit's keep them.)
      const ref = document.createElement("span");
      ref.style.cssText =
        `position:absolute;left:-9999px;white-space:pre;font:17px Junicode;` +
        `letter-spacing:${seg.style.letterSpacing};font-variant-ligatures:none;`;
      ref.textContent = m[0];
      document.body.append(ref);
      const unligated = ref.getBoundingClientRect().width;
      ref.remove();
      out = {
        ls: parseFloat(seg.style.letterSpacing),
        features: seg.style.fontFeatureSettings,
        word,
        unligated,
      };
    }
    ctl.destroy();
    p.remove();
    return out;
  });
  expect(r).not.toBeNull();
  expect(r!.features).toContain('"liga"'); // Chromium serializes `"liga" 1` → `"liga"`
  // Ligated rendering is narrower than the unligated canvas equivalent.
  expect(r!.word).toBeLessThan(r!.unligated - 0.1);
});

test("handles arbitrary font variants and feature settings", async ({ page }) => {
  const results = await page.evaluate(async () => {
    const j = window.__justif;
    const face = new FontFace("JunicodeVariants", 'url("/demo/fonts/Junicode-Roman.ttf")');
    document.fonts.add(await face.load());
    const out: Array<{ css: string; enhanced: boolean; worst: number }> = [];
    for (const css of [
      "font-variant-ligatures: none",
      'font-feature-settings: "smcp" 1, "ss01" 1',
      "font-variant-numeric: oldstyle-nums proportional-nums",
      "font-variant-caps: all-small-caps",
      "font-variant-alternates: historical-forms",
      "font-variant-east-asian: ruby",
      "font-variant-position: super",
      "font-variant-emoji: text",
    ]) {
      const p = document.createElement("p");
      p.setAttribute("style", `width:340px;font-family:JunicodeVariants;${css}`);
      p.textContent =
        "An afflicted official fills office 1927 efficiently. Historical figures 314159 " +
        "repeat with difficult affiliations and enough varied prose to wrap over many lines.";
      document.getElementById("host")!.append(p);
      const ctl = j.justify(p, {
        expansion: false,
        tracking: false,
        protrusion: false,
        hangingPunctuation: "none",
      });
      await ctl.ready;
      const enhanced = p.hasAttribute("data-justif");
      let worst = Infinity;
      if (enhanced) {
        const g = window.__justifLines(p);
        worst = 0;
        for (const line of g.lines.slice(0, -1)) {
          worst = Math.max(worst, Math.abs(g.contentRight - line.right));
        }
      }
      out.push({ css, enhanced, worst });
      ctl.destroy();
      p.remove();
    }
    return out;
  });
  for (const result of results) {
    expect.soft(result.enhanced, result.css).toBe(true);
    expect.soft(result.worst, result.css).toBeLessThan(1.5);
  }
});

test("tracking preserves an author's ligature and low-level feature choices", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const face = new FontFace("JunicodeFeatureTracking", 'url("/demo/fonts/Junicode-Roman.ttf")');
    document.fonts.add(await face.load());
    const host = document.getElementById("host")!;
    const inspect = async (css: string) => {
      const p = document.createElement("p");
      p.setAttribute("style", `width:337px;font-family:JunicodeFeatureTracking;${css}`);
      p.textContent =
        "An afflicted official fills a difficult office efficiently, while affiliated " +
        "figures finish fitting into sufficiently irregular lines of repeated prose.";
      host.append(p);
      const ctl = window.__justif.justify(p, { expansion: false, tracking: true });
      await ctl.ready;
      const tracked = [...p.querySelectorAll<HTMLElement>(".justif-seg")].find(
        (el) => el.style.letterSpacing !== "",
      );
      const value = tracked
        ? {
            inlineFeatures: tracked.style.fontFeatureSettings,
            features: getComputedStyle(tracked).fontFeatureSettings,
            ligatures: getComputedStyle(tracked).fontVariantLigatures,
          }
        : null;
      ctl.destroy();
      p.remove();
      return value;
    };
    return {
      disabled: await inspect("font-variant-ligatures:none"),
      custom: await inspect('font-feature-settings:"ss01" 1, "liga" 0'),
    };
  });

  expect(result.disabled).not.toBeNull();
  expect(result.disabled!.ligatures).toBe("none");
  expect(result.disabled!.inlineFeatures).toBe("");
  expect(result.custom).not.toBeNull();
  expect(result.custom!.features).toContain("ss01");
  expect(result.custom!.features).toMatch(/"liga"(?: 0| off)/);
});

test("letterfit tracking applies letter-spacing yet lines stay flush", async ({ page }) => {
  await enhance(page, {
    hyphenate: true,
    protrusion: false,
    hangingPunctuation: "none",
    expansion: false,
    tracking: true,
  });
  const paragraphs = await readGeometry(page);
  for (const para of paragraphs) {
    for (const line of para.lines) {
      if (line.last) continue;
      expect
        .soft(Math.abs(line.right - para.contentRight), `"${line.text.slice(0, 40)}"`)
        .toBeLessThan(0.5);
    }
  }
  // Stretched/shrunk lines carry per-segment letter-spacing; the ±3% budget
  // caps it at 3% of the average character advance (well under 0.5px here).
  const spacings = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>(".justif-seg")]
      .map((el) => parseFloat(el.style.letterSpacing))
      .filter((v) => !Number.isNaN(v) && v !== 0),
  );
  expect(spacings.length).toBeGreaterThan(0);
  for (const v of spacings) expect(Math.abs(v)).toBeLessThan(0.5);
});

test("unicode-range subset fonts are awaited and converge without refresh()", async ({ page }) => {
  // A Greek-only face: font readiness must be judged with the content's own
  // characters — document.fonts.load()'s default U+0020 never matches this
  // face, and a fixed Latin probe cannot see its arrival. The paragraph
  // leads with 300+ DISTINCT Latin code points so any sample cap that
  // discards later content would drop the Greek and regress silently.
  await page.route("**/Junicode-Roman.ttf", async (route) => {
    await new Promise((r) => setTimeout(r, 600));
    await route.continue();
  });
  const r = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `@font-face {
      font-family: "GreekSubset";
      src: url("/demo/fonts/Junicode-Roman.ttf") format("truetype");
      unicode-range: U+0370-03FF, U+1F00-1FFF;
    }`;
    document.head.append(style);
    const uniques: string[] = [];
    for (const [a, b] of [
      [0x21, 0x7e],
      [0xa1, 0x17e],
    ] as const) {
      for (let c = a; c <= b; c++) uniques.push(String.fromCodePoint(c));
    }
    const latinNoise = uniques.join("").replace(/(.{8})/g, "$1 ");
    const greek =
      "Η στοίχιση του κειμένου απαιτεί ακριβείς μετρήσεις των γλυφών, και οι μετρήσεις πρέπει να γίνονται στη γραμματοσειρά που πράγματι αποδίδεται στην οθόνη, αλλιώς οι γραμμές δεν γεμίζουν το πλάτος της στήλης.";
    const p = document.createElement("p");
    p.style.cssText = "width: 320px; font: 18px/1.5 GreekSubset, serif; text-align: justify;";
    p.textContent = latinNoise + " " + greek;
    document.getElementById("host")!.append(p);
    // Independent witness that the face actually changed Greek metrics.
    const probe = document.createElement("span");
    probe.style.cssText =
      "position:absolute;visibility:hidden;white-space:pre;font:18px GreekSubset, serif;";
    probe.textContent = "γραμματοσειρά μετρήσεις";
    document.body.append(probe);
    const widthBefore = probe.getBoundingClientRect().width;

    let relayouts = 0;
    const t0 = performance.now();
    const ctl = window.__justif.justify(p, {
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
      onRelayout: () => relayouts++,
    });
    const relayoutsAtCommit = relayouts;
    await ctl.ready;
    const readyAfter = performance.now() - t0;
    const widthAfter = probe.getBoundingClientRect().width;
    const loaded = [...document.fonts].some(
      (f) => f.family.replace(/["']/g, "") === "GreekSubset" && f.status === "loaded",
    );
    const g = window.__justifLines(p);
    const maxDev = Math.max(...g.lines.slice(0, -1).map((l) => Math.abs(l.right - g.contentRight)));
    ctl.destroy();
    p.remove();
    probe.remove();
    style.remove();
    return {
      readyAfter,
      loaded,
      relayoutsAtCommit,
      relayouts,
      fontDelta: Math.abs(widthAfter - widthBefore),
      lines: g.lines.length,
      maxDev,
    };
  });
  expect(r.loaded).toBe(true);
  expect(r.readyAfter).toBeGreaterThan(400); // ready awaited the subset face, not just U+0020
  expect(r.relayoutsAtCommit).toBeGreaterThan(0); // interim committed synchronously
  expect(r.fontDelta).toBeGreaterThan(1); // the face genuinely changed Greek metrics…
  expect(r.relayouts).toBeGreaterThan(r.relayoutsAtCommit); // …and that triggered a re-measure
  expect(r.lines).toBeGreaterThan(2);
  expect(r.maxDev).toBeLessThan(1); // converged to the real font without refresh()
});

test("destroy() before font convergence does not poison later controllers", async ({ page }) => {
  // A controller destroyed while its face is still loading must not leave
  // fallback-font metrics in the module-level measure caches: a later
  // justify() over the same specs would reuse them against the loaded
  // face and lay out permanently mis-fit lines.
  await page.route("**/Junicode-Roman.ttf", async (route) => {
    await new Promise((r) => setTimeout(r, 500));
    await route.continue();
  });
  const r = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `@font-face {
      font-family: "GreekLate";
      src: url("/demo/fonts/Junicode-Roman.ttf") format("truetype");
      unicode-range: U+0370-03FF, U+1F00-1FFF;
    }`;
    document.head.append(style);
    const p = document.createElement("p");
    p.style.cssText = "width: 320px; font: 18px/1.5 GreekLate, serif; text-align: justify;";
    p.textContent =
      "Η στοίχιση του κειμένου απαιτεί ακριβείς μετρήσεις των γλυφών, και οι μετρήσεις πρέπει να γίνονται στη γραμματοσειρά που πράγματι αποδίδεται στην οθόνη, αλλιώς οι γραμμές δεν γεμίζουν το πλάτος της στήλης.";
    document.getElementById("host")!.append(p);
    const first = window.__justif.justify(p, {
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
    });
    first.destroy(); // face still in flight
    await document.fonts.load('18px "GreekLate"', "γλ");
    const ctl = window.__justif.justify(p, {
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
    });
    await ctl.ready;
    const g = window.__justifLines(p);
    const maxDev = Math.max(...g.lines.slice(0, -1).map((l) => Math.abs(l.right - g.contentRight)));
    ctl.destroy();
    p.remove();
    style.remove();
    return { maxDev, lines: g.lines.length };
  });
  expect(r.lines).toBeGreaterThan(2);
  expect(r.maxDev).toBeLessThan(1); // measured with the loaded face, not stale cache
});
