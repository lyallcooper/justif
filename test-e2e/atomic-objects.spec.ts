import { expect, type Page, test } from "@playwright/test";
import { openFixture, waitForQuiescence } from "./helpers/fixture.js";

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

/**
 * Atomic object boxes: inline-level things the model places whole rather than
 * sets — a rendered formula, an inline-block chip, native MathML. The
 * fixture's math paragraphs carry KaTeX's own DOM shape (see fixture.html).
 *
 * Every assertion here is ultimately the same one the rest of the suite makes
 * — the lines reach the measure — because that is what an object gets wrong
 * when its width is modeled wrongly, and what an unwelded junction gets wrong
 * when the engine breaks a line the model did not.
 */
interface ObjectGeometry {
  paragraph: string;
  skipped: string | undefined;
  contentRight: number;
  lines: Array<{
    left: number;
    right: number;
    objects: number;
    segments: number;
    fragmented: boolean;
  }>;
  objects: Array<{ width: number; line: number }>;
}

async function readObjectGeometry(page: Page): Promise<ObjectGeometry[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("#obj-host p")].map((p) => {
      const g = window.__justifObjectLines(p);
      return {
        paragraph: p.id,
        skipped: (window as unknown as { __skips: Record<string, string> }).__skips[p.id],
        contentRight: g.contentRight,
        lines: g.lines,
        objects: g.objects,
      };
    }),
  );
}

async function enhanceObjects(page: Page, options: object = {}): Promise<void> {
  await page.evaluate(async (opts) => {
    const j = window.__justif;
    j.controller?.destroy();
    // These assertions are about CORRECTED geometry, and corrections are
    // parked for a paragraph sitting past the fold until the reveal observer
    // promotes them.
    document.getElementById("obj-host")!.scrollIntoView({ block: "center" });
    const skips: Record<string, string> = {};
    (window as unknown as { __skips: Record<string, string> }).__skips = skips;
    j.controller = j.justify(document.querySelectorAll("#obj-host p"), {
      ...(opts as object),
      onSkip: (p: HTMLElement, reason: string) => {
        skips[p.id] = reason;
      },
    } as object);
    await j.controller.ready;
  }, options);
}

/** Microtypography off, so a line's painted edge IS its measure: what is
 * being tested here is where the objects put the line, not how far a comma
 * hangs past it. The defaults get their own test below. */
const PLAIN = {
  protrusion: false,
  hangingPunctuation: "none",
  expansion: false,
  tracking: false,
};

test("paragraphs with inline objects set flush, objects and all", async ({ page }) => {
  await openFixture(page);
  await enhanceObjects(page, PLAIN);
  const paragraphs = await readObjectGeometry(page);
  expect(paragraphs.map((p) => p.paragraph)).toEqual([
    "p-math",
    "p-mathml",
    "p-split",
    "p-chip",
    "p-wrap",
  ]);
  for (const p of paragraphs) {
    expect(p.skipped, `${p.paragraph} was left native: ${p.skipped}`).toBeUndefined();
    expect(p.lines.length, p.paragraph).toBeGreaterThan(2);
    expect(p.objects.length, p.paragraph).toBeGreaterThan(0);
    for (const [index, line] of p.lines.entries()) {
      // No line justif wrote may be broken again by the engine — the object
      // junctions are the only places inside a line where it could.
      expect
        .soft(line.fragmented, `${p.paragraph} line ${index} was re-broken`)
        .toBe(false);
      if (index === p.lines.length - 1) continue;
      // #p-wrap's object is as wide as the measure (that is what makes its
      // width depend on the white-space it inherits), so the line holding it
      // is full by the object alone and reaches the measure like the rest.
      expect
        .soft(Math.abs(line.right - p.contentRight), `${p.paragraph} line ${index}`)
        .toBeLessThan(0.5);
    }
  }
});

test("objects set flush under the default microtypography too", async ({ page }) => {
  await openFixture(page);
  // Expansion is the one that would reach INTO an object: it renders as
  // font-stretch on the segment, which the object's pinned styling stops at
  // its own boundary. Protrusion and hanging punctuation move the painted
  // edge past the measure by design, so the bound below is one-sided.
  await enhanceObjects(page);
  const paragraphs = await readObjectGeometry(page);
  for (const p of paragraphs) {
    expect(p.skipped, p.paragraph).toBeUndefined();
    for (const [index, line] of p.lines.entries()) {
      if (index === p.lines.length - 1) continue;
      const overhang = line.right - p.contentRight;
      expect.soft(overhang, `${p.paragraph} line ${index} falls short`).toBeGreaterThan(-0.5);
      expect.soft(overhang, `${p.paragraph} line ${index} overhangs`).toBeLessThan(8);
    }
  }
});

test("an object renders at the width the author's own layout gave it", async ({ page }) => {
  await openFixture(page);
  // Native widths first: the model measures these, and the enhancement must
  // not change them. #p-wrap's object is the sharp case — its used width is
  // shrink-to-fit, so the nowrap a segment carries would widen it.
  const before = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("#obj-host .base, #obj-host .chip, #obj-host .wrapbox, #obj-host math")].map(
      (el) => el.getBoundingClientRect().width,
    ),
  );
  await enhanceObjects(page);
  const after = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("#obj-host .base, #obj-host .chip, #obj-host .wrapbox, #obj-host math")].map(
      (el) => el.getBoundingClientRect().width,
    ),
  );
  expect(after.length).toBe(before.length);
  for (const [index, width] of after.entries()) {
    expect(width, `object ${index} changed width under enhancement`).toBeCloseTo(
      before[index]!,
      1,
    );
  }

  // And the pinning that keeps it that way, asserted directly rather than
  // through whatever styling this paragraph's lines happened to need: put
  // every declaration a segment can carry on the segments themselves, and
  // the objects inside them must not move. (Measured without the pinning, a
  // segment's letter-spacing widens a KaTeX formula by ~1.8px.)
  const shielded = await page.evaluate(() => {
    const objects = [...document.querySelectorAll<HTMLElement>("#obj-host .justif-seg")]
      .map((seg) => ({ seg, object: seg.firstElementChild as HTMLElement | null }))
      .filter((entry) => entry.object !== null);
    const widths = objects.map(({ object }) => object!.getBoundingClientRect().width);
    for (const { seg } of objects) {
      seg.style.letterSpacing = "2px";
      seg.style.wordSpacing = "8px";
      seg.style.fontStretch = "125%";
    }
    const after = objects.map(({ object }) => object!.getBoundingClientRect().width);
    for (const { seg } of objects) seg.removeAttribute("style");
    return { widths, after };
  });
  expect(shielded.widths.length).toBeGreaterThan(3);
  for (const [index, width] of shielded.after.entries()) {
    expect(width, `object ${index} moved with its segment's styling`).toBeCloseTo(
      shielded.widths[index]!,
      1,
    );
  }
});

test("an object's late inner font refreshes its rigid width", async ({ page }) => {
  let releaseUnrelated!: () => void;
  const unrelatedGate = new Promise<void>((resolve) => {
    releaseUnrelated = resolve;
  });
  await page.route(/Junicode-Roman\.ttf\?atomic-late$/, async (route) => {
    // Keep the face behind the initial synchronous commit. This reproduces
    // formula renderers whose own stylesheet discovers a font after justif
    // has already measured the inline object in its fallback.
    await new Promise((resolve) => setTimeout(resolve, 600));
    await route.continue();
  });
  await page.route(/Junicode-Roman\.ttf\?atomic-unrelated$/, async (route) => {
    await unrelatedGate;
    await route.continue();
  });
  await openFixture(page);
  let result: {
    readySettled: boolean;
    beforeWidth: number;
    afterWidth: number;
    relayoutsAtCommit: number;
    finalRelayouts: number;
    maxDeviation: number;
    fragmented: boolean;
    lines: number;
    minWordSpacing: number;
  };
  try {
    result = await page.evaluate(async (plain) => {
      const style = document.createElement("style");
      style.textContent = `@font-face {
        font-family: "AtomicLate";
        src: url("/demo/fonts/Junicode-Roman.ttf?atomic-late") format("truetype");
        font-display: swap;
      }`;
      document.head.append(style);
      // This face is loading in the same document but is unrelated to the
      // paragraph. A targeted controller.ready must not widen into the global
      // document.fonts.ready and wait for it.
      const unrelated = new FontFace(
        "UnrelatedAtomicWait",
        'url("/demo/fonts/Junicode-Roman.ttf?atomic-unrelated")',
      );
      document.fonts.add(unrelated);
      void unrelated.load().catch(() => {});

      const p = document.createElement("p");
      p.id = "atomic-late-font";
      p.style.cssText =
        "width:360px;text-align:justify;font:17px/1.45 Georgia,serif;margin:0";
      p.append(
        document.createTextNode(
          "Measured prose before the rendered expression gives the breaker enough material " +
            "to form several complete lines around ",
        ),
      );
      const object = document.createElement("span");
      object.className = "late-font-object";
      object.style.cssText = "display:inline-block;white-space:nowrap";
      const glyphs = document.createElement("span");
      glyphs.style.fontFamily = '"AtomicLate", monospace';
      glyphs.textContent = "mmmmmmmmmmmm";
      object.append(glyphs);
      p.append(
        object,
        document.createTextNode(
          " while more measured prose follows it and fills several additional lines " +
            "so the object's line is not mistaken for a ragged final line.",
        ),
      );
      document.getElementById("host")!.replaceChildren(p);
      p.scrollIntoView({ block: "center" });

      let relayouts = 0;
      const controller = window.__justif.justify(p, {
        ...(plain as object),
        hyphenate: undefined,
        onRelayout: () => relayouts++,
      });
      const initialObject = p.querySelector<HTMLElement>(
        ".justif-seg > .late-font-object",
      )!;
      const beforeWidth = initialObject.getBoundingClientRect().width;
      const relayoutsAtCommit = relayouts;

      const readySettled = await Promise.race([
        controller.ready.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 1_800)),
      ]);
      const renderedObject = p.querySelector<HTMLElement>(
        ".justif-seg > .late-font-object",
      )!;
      const afterWidth = renderedObject.getBoundingClientRect().width;
      const geometry = window.__justifObjectLines(p);
      const wordSpacings = [...p.querySelectorAll<HTMLElement>(".justif-seg")]
        .filter((seg) => seg.firstElementChild === null && /\s/.test(seg.textContent ?? ""))
        .map((seg) => parseFloat(getComputedStyle(seg).wordSpacing))
        .filter(Number.isFinite);
      const maxDeviation = Math.max(
        ...geometry.lines
          .slice(0, -1)
          .map((line) => Math.abs(line.right - geometry.contentRight)),
      );
      const fragmented = geometry.lines.some((line) => line.fragmented);
      const lines = geometry.lines.length;
      const finalRelayouts = relayouts;
      controller.destroy();
      p.remove();
      style.remove();
      return {
        beforeWidth,
        afterWidth,
        readySettled,
        relayoutsAtCommit,
        finalRelayouts,
        maxDeviation,
        fragmented,
        lines,
        minWordSpacing: Math.min(...wordSpacings),
      };
    }, PLAIN);
  } finally {
    releaseUnrelated();
    await page.evaluate(async () => {
      await document.fonts.ready;
      for (const face of document.fonts) {
        if (face.family.replace(/["']/g, "") === "UnrelatedAtomicWait") {
          document.fonts.delete(face);
        }
      }
    });
  }

  expect(result.readySettled).toBe(true);
  expect(Math.abs(result.afterWidth - result.beforeWidth)).toBeGreaterThan(5);
  expect(result.finalRelayouts).toBeGreaterThan(result.relayoutsAtCommit);
  expect(result.lines).toBeGreaterThan(3);
  expect(result.fragmented).toBe(false);
  expect(result.maxDeviation).toBeLessThan(1);
  // The stale-width bug hid the object's growth by forcing roughly -6px of
  // word spacing into nearby prose.
  expect(result.minWordSpacing).toBeGreaterThan(-2);
});

test("rescan() re-reads an atomic object whose descendant CSS resized it", async ({
  page,
}) => {
  await openFixture(page);
  const result = await page.evaluate((plain) => {
    const style = document.createElement("style");
    style.textContent = `
      #atomic-rescan .rescan-object { width: 64px; }
      #atomic-rescan.object-wide .rescan-object { width: 148px; }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "atomic-rescan";
    p.style.cssText =
      "width:360px;text-align:justify;font:17px/1.45 Georgia,serif;margin:0";
    p.innerHTML =
      "The first part of this paragraph supplies measured words before " +
      '<span class="rescan-object" style="display:inline-block">object</span>' +
      " and the remainder supplies enough measured words after it to form several full lines.";
    document.getElementById("host")!.replaceChildren(p);
    p.scrollIntoView({ block: "center" });
    const controller = window.__justif.justify(p, {
      ...(plain as object),
      hyphenate: undefined,
    });
    const width = () =>
      p.querySelector<HTMLElement>(".justif-seg > .rescan-object")!.getBoundingClientRect()
        .width;
    const beforeWidth = width();

    // The class changes only descendant CSS, so the paragraph-level style key
    // remains identical. The live object's new advance is the rescan signal.
    p.classList.add("object-wide");
    const changed = controller.rescan([p]).map((element) => element.id);
    const afterWidth = width();
    const unchanged = controller.rescan([p]).map((element) => element.id);
    const geometry = window.__justifObjectLines(p);
    const maxDeviation = Math.max(
      ...geometry.lines
        .slice(0, -1)
        .map((line) => Math.abs(line.right - geometry.contentRight)),
    );
    controller.destroy();
    p.remove();
    style.remove();
    return {
      beforeWidth,
      afterWidth,
      changed,
      unchanged,
      maxDeviation,
      fragmented: geometry.lines.some((line) => line.fragmented),
    };
  }, PLAIN);

  expect(result.beforeWidth).toBeCloseTo(64, 0);
  expect(result.afterWidth).toBeCloseTo(148, 0);
  expect(result.changed).toEqual(["atomic-rescan"]);
  expect(result.unchanged).toEqual([]);
  expect(result.fragmented).toBe(false);
  expect(result.maxDeviation).toBeLessThan(1);
});

test("an object's line survives every measure it is set at", async ({ page }) => {
  // The junctions on either side of an object are the only break opportunities
  // inside a set line, and no word joiner is strong enough for all of them:
  // Firefox breaks at a native <math> as soon as the cumulative advance
  // reaches the measure, which a hanging mark right after the formula makes
  // exact. Protrusion stays ON here — that is the configuration that puts the
  // junction on the measure — and the sweep is what finds the measures where
  // it lands there.
  await openFixture(page);
  const result = await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "math-junction";
    p.style.cssText = "width:420px;text-align:justify;font:17px/1.5 Georgia,serif;margin:0";
    p.innerHTML =
      "The energy of a body at rest is " +
      '<math xmlns="http://www.w3.org/1998/Math/MathML"><mrow><mi>E</mi><mo>=</mo>' +
      "<mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></mrow></math>" +
      ", a relation that follows from the transformation and holds for every " +
      "inertial observer who cares to measure it carefully in the laboratory " +
      "over many long afternoons.";
    document.getElementById("host")!.replaceChildren(p);
    p.scrollIntoView({ block: "center" });
    const controller = window.__justif.justify(p, { hyphenate: undefined });
    await controller.ready;
    const measures: Array<{ width: number; over: number; short: number; objects: number }> = [];
    for (let width = 300; width <= 420; width += 4) {
      p.style.width = `${width}px`;
      controller.refresh();
      const geometry = window.__justifObjectLines(p);
      const interior = geometry.lines.slice(0, -1);
      measures.push({
        width,
        over: Math.max(...interior.map((line) => line.right - geometry.contentRight)),
        short: Math.min(...interior.map((line) => line.right - geometry.contentRight)),
        objects: geometry.objects.length,
      });
    }
    const enhanced = p.hasAttribute("data-justif");
    controller.destroy();
    p.remove();
    return { measures, enhanced };
  });

  expect(result.enhanced).toBe(true);
  for (const measure of result.measures) {
    // The object is one box at every measure, and every set line ends at the
    // measure — within the hanging mark's own protrusion, and never short of
    // it by the width of a formula that dropped to the next line.
    expect(measure.objects, `objects at ${measure.width}px`).toBe(1);
    expect(measure.over, `overflow at ${measure.width}px`).toBeLessThan(8);
    expect(measure.short, `short line at ${measure.width}px`).toBeGreaterThan(-20);
  }
});

test("a line the engine re-breaks is set from its own widths", async ({ page }) => {
  // An author NBSP measures wider in the DOM than on canvas, so this line's
  // modeled advance lands ~1.4px over its measure and Chromium moves the last
  // segment down — an end margin does not enter its fit decision. The line's
  // painted edge then belongs to the line below it, and correcting to that
  // coordinate is what turns 1.4px into a 42px word space (which is what
  // 0.9.0 does here). Summed widths still describe the line, so it is set from
  // those instead, and the engine takes the tail back.
  await openFixture(page);
  const result = await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "rebroken-line";
    p.style.cssText = "width:245px;word-spacing:2px;font:17px/1.5 Georgia,serif;margin:0";
    p.innerHTML =
      "The reference <em>Fig.\u00A07</em> stays intact while the numbered note " +
      "No.\u202F12 remains together in justified prose across several ordinary lines.";
    document.getElementById("host")!.replaceChildren(p);
    p.scrollIntoView({ block: "center" });
    const controller = window.__justif.justify(p, {
      hyphenate: window.__justif.hyphenateEnUS,
    });
    await controller.ready;
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
    const geometry = window.__justifLines(p);
    const spacings = [...p.querySelectorAll<HTMLElement>(".justif-seg")]
      .filter((seg) => /\s/.test(seg.textContent ?? ""))
      .map((seg) => Math.abs(parseFloat(getComputedStyle(seg).wordSpacing) || 0));
    const out = {
      lines: geometry.lines.length,
      worstDeviation: Math.max(
        ...geometry.lines
          .slice(0, -1)
          .map((line) => Math.abs(line.right - geometry.contentRight)),
      ),
      worstWordSpacing: Math.max(...spacings),
      firstLine: (p.querySelector(".justif-seg")?.textContent ?? "").trim(),
    };
    controller.destroy();
    p.remove();
    return out;
  });

  expect(result.lines).toBeGreaterThan(3);
  // Every set line ends at its measure, and none of them paid for it with a
  // word space several times its natural width.
  expect(result.worstDeviation).toBeLessThan(1.5);
  expect(result.worstWordSpacing).toBeLessThan(20);
});

test("an object resized while its paragraph is layout-skipped is re-priced on reveal", async ({
  page,
}) => {
  // The one path that reaches the correction pass's own object check: while the
  // paragraph is skipped its rects read zero, so the font-load refresh finds
  // nothing to update, and the change is discovered later — by the parked
  // correction, once the viewport observers promote it.
  await openFixture(page);
  const result = await page.evaluate(async (plain) => {
    const spacer = document.createElement("div");
    spacer.id = "skipped-spacer";
    spacer.style.height = "300vh";
    const style = document.createElement("style");
    style.textContent = "#skipped-object .chip { display:inline-block; width:40px }";
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "skipped-object";
    p.style.cssText =
      "content-visibility:auto;contain-intrinsic-size:auto 8em;width:380px;" +
      "text-align:justify;font:17px/1.5 Georgia,serif;margin:0";
    p.innerHTML =
      "Prose before the chip gives the breaker material to work with, then the " +
      '<span class="chip">chip</span> sits in the middle of the paragraph while ' +
      "further prose after it fills out several more complete justified lines.";
    const host = document.getElementById("host")!;
    host.replaceChildren(spacer, p);
    const controller = window.__justif.justify(p, {
      ...(plain as object),
      hyphenate: undefined,
    });
    await controller.ready;
    // Widen the object while the paragraph is (or may be) skipped, then reveal
    // it. Nothing here tells justif; the correction pass has to notice.
    style.textContent = "#skipped-object .chip { display:inline-block; width:120px }";
    p.scrollIntoView({ block: "center" });
    return { controllerHeld: controller.managed.length };
  }, PLAIN);
  await waitForQuiescence(page, "#skipped-object");

  const geometry = await page.evaluate(() => {
    const p = document.getElementById("skipped-object")!;
    const g = window.__justifObjectLines(p);
    const out = {
      objectWidth: g.objects[0]?.width ?? 0,
      worstDeviation: Math.max(
        ...g.lines.slice(0, -1).map((line) => Math.abs(line.right - g.contentRight)),
      ),
      fragmented: g.lines.some((line) => line.fragmented),
    };
    window.__justif.controller?.destroy();
    document.getElementById("skipped-spacer")?.remove();
    p.remove();
    window.scrollTo(0, 0);
    return out;
  });

  expect(result.controllerHeld).toBe(1);
  // The object is rendered at its new width, and the paragraph was re-priced
  // around it rather than having the difference squeezed out of its prose.
  expect(geometry.objectWidth).toBeCloseTo(120, 0);
  expect(geometry.fragmented).toBe(false);
  expect(geometry.worstDeviation).toBeLessThan(1.5);
});

test("unsupported individual transforms do not reject atomic objects", async ({ page }) => {
  await openFixture(page);
  const result = await page.evaluate(() => {
    const p = document.createElement("p");
    p.style.cssText =
      "width:360px;text-align:justify;font:17px/1.5 Georgia,serif;margin:0";
    p.innerHTML =
      "Prose before an " +
      '<span style="display:inline-block">inline object</span> and enough prose ' +
      "after it to make several complete justified lines across the measure.";
    document.getElementById("host")!.replaceChildren(p);

    const getPropertyValue = CSSStyleDeclaration.prototype.getPropertyValue;
    CSSStyleDeclaration.prototype.getPropertyValue = function (property: string) {
      if (property === "scale" || property === "rotate") return "";
      return getPropertyValue.call(this, property);
    };
    try {
      const controller = window.__justif.justify(p, { hyphenate: undefined });
      const out = {
        managed: controller.managed.length,
        objects: p.querySelectorAll(".justif-seg > span").length,
      };
      controller.destroy();
      return out;
    } finally {
      CSSStyleDeclaration.prototype.getPropertyValue = getPropertyValue;
      p.remove();
    }
  });

  expect(result.managed).toBe(1);
  expect(result.objects).toBeGreaterThan(0);
});

test("a transform applied after the scan is never read as an object's width", async ({
  page,
}) => {
  await openFixture(page);
  const result = await page.evaluate((plain) => {
    const style = document.createElement("style");
    // A chip that scales on hover, expressed as a class the test can toggle.
    // readAtomicBox rejects a transformed object outright — the rect a
    // transform scales is not the advance the box takes — so a transform that
    // appears after the scan must not be measured either.
    // Both spellings: the individual `scale` property does NOT appear in
    // computed `transform`, so a check that reads `transform` alone lets it
    // through and models the scaled rect as the object's advance.
    style.textContent = `
      #atomic-transform .chip { display: inline-block; }
      #atomic-transform.scaled .chip { transform: scale(1.6); }
      #atomic-transform.scaled-property .chip { scale: 1.6; }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "atomic-transform";
    p.style.cssText =
      "width:400px;text-align:justify;font:17px/1.5 Georgia,serif;margin:0";
    p.innerHTML =
      "Prose before the chip gives the breaker material to work with, then the " +
      '<span class="chip">chip</span> sits in the middle of the paragraph while ' +
      "further prose after it fills out several more complete justified lines.";
    document.getElementById("host")!.replaceChildren(p);
    p.scrollIntoView({ block: "center" });
    const controller = window.__justif.justify(p, {
      ...(plain as object),
      hyphenate: undefined,
    });
    const read = () => {
      const geometry = window.__justifObjectLines(p);
      return {
        lines: geometry.lines.length,
        maxDeviation: Math.max(
          ...geometry.lines
            .slice(0, -1)
            .map((line) => Math.abs(line.right - geometry.contentRight)),
        ),
      };
    };
    const before = read();
    const scaled: Record<string, ReturnType<typeof read>> = {};
    for (const spelling of ["scaled", "scaled-property"]) {
      p.classList.add(spelling);
      controller.refresh();
      scaled[spelling] = read();
      p.classList.remove(spelling);
      controller.refresh();
    }
    const unscaled = read();
    controller.destroy();
    p.remove();
    style.remove();
    return { before, scaled, unscaled };
  }, PLAIN);

  expect(result.before.lines).toBeGreaterThan(2);
  expect(result.before.maxDeviation).toBeLessThan(1);
  // The scaled rect is 60% wider than the advance. Modeling it left the
  // object's line ~19px short of the measure (~22px via `scale`).
  for (const [spelling, scaled] of Object.entries(result.scaled)) {
    expect(scaled.lines, spelling).toBe(result.before.lines);
    expect(scaled.maxDeviation, spelling).toBeLessThan(1);
  }
  expect(result.unscaled.maxDeviation).toBeLessThan(1);
});

test("a paragraph-ending line beside an object keeps its natural spacing", async ({
  page,
}) => {
  // Object lines are set a sliver tight so the engine cannot break at the
  // object's junctions. A ragged ending needs none of that — nothing on it is
  // near the measure — and it is outside the correction window that would give
  // the slack back, so tightening it once is tightening it for good: measured,
  // a closing line whose only space sat beside the object rendered that space
  // 1.5px narrow, against 0 for the same line without an object.
  await openFixture(page);
  const result = await page.evaluate(() => {
    const build = (id: string, tail: string) => {
      const p = document.createElement("p");
      p.id = id;
      p.style.cssText =
        "width:360px;text-align:justify;font:17px/1.5 Georgia,serif;margin:0 0 1em";
      p.innerHTML =
        "This paragraph is written so that its closing line carries a single " +
        "space and one object, which puts every bit of a line-wide tightening " +
        `on that space: the ${tail}.`;
      return p;
    };
    const host = document.getElementById("host")!;
    const object = build("tail-object", '<span style="display:inline-block">chip</span>');
    const plain = build("tail-plain", "chip");
    host.replaceChildren(object, plain);
    object.scrollIntoView({ block: "center" });
    const controller = window.__justif.justify([object, plain], { hyphenate: undefined });
    const tailSpacing = (p: HTMLElement) => {
      const segs = [...p.querySelectorAll<HTMLElement>(".justif-seg")];
      const lastTop = Math.max(...segs.map((seg) => seg.getBoundingClientRect().top));
      return segs
        .filter((seg) => Math.abs(seg.getBoundingClientRect().top - lastTop) < 4)
        .filter((seg) => /\s/.test(seg.textContent ?? ""))
        .map((seg) => parseFloat(getComputedStyle(seg).wordSpacing) || 0);
    };
    const out = { object: tailSpacing(object), plain: tailSpacing(plain) };
    controller.destroy();
    host.replaceChildren();
    return out;
  });

  expect(result.object.length).toBeGreaterThan(0);
  expect(Math.min(...result.object)).toBeGreaterThan(-0.5);
  expect(Math.min(...result.object)).toBeCloseTo(Math.min(...result.plain), 1);
});

test("an out-of-flow subtree keeps its accessible content and takes no advance", async ({
  page,
}) => {
  await openFixture(page);
  await enhanceObjects(page);
  const result = await page.evaluate(() => {
    const p = document.getElementById("p-math")!;
    const mathml = p.querySelector(".katex-mathml math");
    const wrapper = p.querySelector(".katex-mathml");
    return {
      mathml: mathml !== null,
      mathmlText: mathml?.textContent ?? "",
      // The segment carrying it contributes nothing to any line.
      wrapperSegmentWidth:
        wrapper?.closest(".justif-seg")?.getBoundingClientRect().width ?? -1,
      objects: p.querySelectorAll(".justif-seg > .base").length,
    };
  });
  expect(result.mathml).toBe(true);
  expect(result.mathmlText).toContain("x");
  expect(result.wrapperSegmentWidth).toBeCloseTo(0, 1);
  expect(result.objects).toBe(2);
});

test("object junctions copy without the joiners that hold them together", async ({ page }) => {
  await openFixture(page);
  await enhanceObjects(page);
  const result = await page.evaluate(() => {
    const p = document.getElementById("p-chip")!;
    const range = document.createRange();
    range.selectNodeContents(p);
    const selection = getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const event = new ClipboardEvent("copy", {
      clipboardData: new DataTransfer(),
      cancelable: true,
    });
    document.dispatchEvent(event);
    selection.removeAllRanges();
    return {
      rendered: p.textContent ?? "",
      copied: event.clipboardData!.getData("text/plain"),
    };
  });
  // The joiners are in the DOM (they are what forbids the engine's own break
  // beside an object) and out of the clipboard.
  expect(result.rendered).toContain("⁠");
  expect(result.copied).not.toContain("⁠");
  expect(result.copied).toContain("Inline chips such as alpha and beta");
});

test("destroy() restores object paragraphs byte-identically", async ({ page }) => {
  await openFixture(page);
  const before = await page.evaluate(() =>
    [...document.querySelectorAll("#obj-host p")].map((p) => p.outerHTML),
  );
  await enhanceObjects(page);
  const after = await page.evaluate(() => {
    window.__justif.controller!.destroy();
    return [...document.querySelectorAll("#obj-host p")].map((p) => p.outerHTML);
  });
  expect(after).toEqual(before);
});

/**
 * Content a clone cannot reproduce keeps the paragraph native, exactly as it
 * did before objects were placeable at all: an inline-block wrapper is not a
 * licence to clone a canvas's bitmap or a control's value away.
 */
test("an object wrapping uncloneable content leaves the paragraph native", async ({ page }) => {
  await openFixture(page);
  const skips = await page.evaluate(async () => {
    const host = document.createElement("div");
    host.id = "uncloneable-host";
    host.innerHTML =
      '<p id="p-canvas" style="width:300px;text-align:justify;font:17px/1.5 Georgia,serif">' +
      "A paragraph whose object holds a canvas " +
      '<span style="display:inline-block"><canvas width="40" height="12"></canvas></span> ' +
      "must stay with the engine, since the clone would carry an empty one, and " +
      "there is enough text here to make several lines of it.</p>";
    document.body.append(host);
    const reasons: Record<string, string> = {};
    const controller = window.__justif.justify(document.querySelectorAll("#uncloneable-host p"), {
      onSkip: (p: HTMLElement, reason: string) => {
        reasons[p.id] = reason;
      },
    } as object);
    await controller.ready;
    const segments = document.querySelectorAll("#uncloneable-host .justif-seg").length;
    controller.destroy();
    return { reasons, segments };
  });
  expect(skips.segments).toBe(0);
  expect(skips.reasons["p-canvas"]).toContain("clone would not reproduce");
});

/**
 * An object at a line's own edge. The word joiners that hold an object to its
 * neighbors mid-line must NOT be written there: the joint outside the segment
 * is the break the next line begins at, and a joiner in front of it forbids
 * exactly that break. The object here is wide enough that it cannot share a
 * line with the text before it, so it both starts a line and ends one.
 */
test("an object at a line edge keeps the break the line needs", async ({ page }) => {
  await openFixture(page);
  const result = await page.evaluate(async () => {
    const host = document.createElement("div");
    host.id = "edge-object-host";
    document.body.append(host);
    const p = document.createElement("p");
    p.id = "p-edge";
    p.setAttribute(
      "style",
      "width: 300px; text-align: justify; font: 17px/1.5 Georgia, serif; margin: 0;",
    );
    p.innerHTML =
      "A paragraph whose object is far too wide to share a line with the words " +
      'before it: <span style="display:inline-block;width:280px;background:#eef">' +
      "wide</span> and then enough words after it to set several more lines of " +
      "ordinary prose against the same measure.";
    host.append(p);
    host.scrollIntoView({ block: "center" });
    const skips: Record<string, string> = {};
    const controller = window.__justif.justify([p], {
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
      tracking: false,
      onSkip: (el: HTMLElement, reason: string) => (skips[el.id] = reason),
    } as object);
    await controller.ready;
    const g = window.__justifObjectLines(p);
    const cs = getComputedStyle(p);
    const contentLeft = p.getBoundingClientRect().left + parseFloat(cs.paddingLeft);
    const object = g.objects[0]!;
    const out = {
      skips,
      lines: g.lines.map((l) => ({
        short: +(g.contentRight - l.right).toFixed(2),
        startsAtMargin: Math.abs(l.left - contentLeft) < 1,
      })),
      objectLine: object.line,
      objectAlone: g.lines[object.line]!.segments === 1,
      fragmented: g.lines.some((l) => l.fragmented),
      // The object's line must still be reachable from both sides: the line
      // before it ends, and the line after it starts, at real breaks.
      lineCount: g.lines.length,
    };
    controller.destroy();
    host.remove();
    return out;
  });
  expect(result.skips).toEqual({});
  expect(result.lineCount).toBeGreaterThan(3);
  expect(result.fragmented).toBe(false);
  // The object could not fit beside the opening words, so it holds a line of
  // its own — one that starts at the margin like any other.
  expect(result.objectAlone).toBe(true);
  expect(result.lines[result.objectLine]!.startsAtMargin).toBe(true);
  // Every line but the object's own (which is as long as the object) and the
  // paragraph's last reaches the measure.
  for (const [index, line] of result.lines.entries()) {
    if (index === result.objectLine || index === result.lines.length - 1) continue;
    expect.soft(Math.abs(line.short), `line ${index}`).toBeLessThan(0.5);
  }
});

/**
 * The welds themselves, put under the load they exist for. Everything else
 * about an object's line keeps it at or under the measure, so squeeze the
 * measure out from under a finished paragraph instead: every line is then
 * overfull, and the engine will take any break it can find. The only ones on
 * offer inside a line are an object's two junctions, and a line that loses
 * its tail to one of them is the whole failure mode — a formula stranded on
 * a line of its own with a half-empty line above it.
 *
 * Read synchronously, before the resize observer re-lays the paragraph out:
 * what is being tested is what the ENGINE does with the DOM justif wrote.
 *
 * Native `<math>` is excluded, and only in the sense that it is not asserted
 * about: measured, Firefox breaks at a MathML boundary as soon as the line
 * does not fit, whatever forbids the break there. That is the engine's own
 * last resort, and what keeps it from firing is the wrap spare a corrected
 * object line retains rather than the joiners. Every renderer that produces
 * inline-blocks — KaTeX's `.base`, MathJax's container — is covered here.
 */
test("an overfull line never breaks at an object's junctions", async ({ page }) => {
  await openFixture(page);
  const result = await page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    document.getElementById("obj-host")!.scrollIntoView({ block: "center" });
    const controller = window.__justif.justify(
      document.querySelectorAll("#obj-host p"),
      { protrusion: false, hangingPunctuation: "none", expansion: false } as object,
    );
    await controller.ready;
    const host = document.getElementById("obj-host")!;
    const paragraphs = [...document.querySelectorAll<HTMLElement>("#obj-host p")].filter(
      (p) => p.id !== "p-mathml",
    );
    const fragmented = (p: HTMLElement) =>
      window.__justifObjectLines(p).lines.filter((l) => l.fragmented).length;
    const before = paragraphs.map(fragmented);
    // Narrower by more than any slack a line carries (the wrap spare is a
    // quarter pixel), and read back in the same task: the observer's
    // re-layout runs on a later frame.
    host.style.width = "438px";
    const squeezed = paragraphs.map(fragmented);
    host.style.width = "";
    controller.destroy();
    return { before, squeezed, ids: paragraphs.map((p) => p.id) };
  });
  expect(result.ids.length).toBe(4);
  // The lines overflow (they have nowhere legal to break) rather than
  // fragmenting at an object.
  expect(result.before).toEqual([0, 0, 0, 0]);
  for (const [index, id] of result.ids.entries()) {
    expect(result.squeezed[index], `${id} fragmented at an object junction`).toBe(0);
  }
});

/**
 * A formula wider than the measure has to WRAP, at the boundaries between the
 * pieces its renderer split it into — which is where TeX breaks a long
 * relation too, and what the engine does with it natively.
 *
 * The joint at such a break is the one place in the enhanced DOM that has to
 * be a real space: measured, Firefox honors no zero-width opportunity between
 * two adjacent objects (not the generated ZWSP every other joint uses, not a
 * real one), so the formula ran 191px past the measure there. The space is
 * written flat, so it costs no advance, and stripped from copies, so the
 * formula's own text is unchanged by having wrapped.
 */
test("a formula too wide for the measure wraps between its own pieces", async ({ page }) => {
  await openFixture(page);
  const result = await page.evaluate(async () => {
    document.getElementById("obj-host")!.scrollIntoView({ block: "center" });
    const controller = window.__justif.justify(document.querySelectorAll("#obj-host p"), {
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
      tracking: false,
    } as object);
    await controller.ready;
    const p = document.getElementById("p-split")!;
    const g = window.__justifObjectLines(p);
    // Which line each piece of the formula landed on.
    const pieceLines = g.objects.map((o) => o.line);
    const range = document.createRange();
    range.selectNodeContents(p);
    const selection = getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const event = new ClipboardEvent("copy", {
      clipboardData: new DataTransfer(),
      cancelable: true,
    });
    document.dispatchEvent(event);
    selection.removeAllRanges();
    const out = {
      pieces: g.objects.length,
      distinctLines: new Set(pieceLines).size,
      fragmented: g.lines.some((l) => l.fragmented),
      shortfalls: g.lines
        .slice(0, -1)
        .map((l) => +(g.contentRight - l.right).toFixed(2)),
      copied: event.clipboardData!.getData("text/plain"),
      // The joint is written without an advance of its own.
      jointWidth: [...p.querySelectorAll(".justif-joint-void")].map(
        (j) => j.getBoundingClientRect().width,
      ),
    };
    controller.destroy();
    return out;
  });
  expect(result.pieces).toBe(4);
  // The formula spans more than one line, and no line the model wrote was
  // re-broken by the engine.
  expect(result.distinctLines).toBeGreaterThan(1);
  expect(result.fragmented).toBe(false);
  for (const [index, short] of result.shortfalls.entries()) {
    expect.soft(Math.abs(short), `line ${index}`).toBeLessThan(0.5);
  }
  expect(result.jointWidth.length).toBeGreaterThan(0);
  for (const width of result.jointWidth) expect(width).toBeCloseTo(0, 1);
  // Copied, the formula reads exactly as its author wrote it: the wrap left
  // nothing behind in the text. (The fixture spaces its pieces with author
  // NBSPs, which the cleanup preserves — normalized here so the assertion is
  // about the joint and not about them.)
  expect(result.copied.replace(/\u00A0/g, " ")).toContain("a + b = c + d = e + f = g + h");
});
