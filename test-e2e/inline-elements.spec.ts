import { expect, test } from "@playwright/test";
import { enhance, openFixture, waitForQuiescence } from "./helpers/fixture.js";

/**
 * Inline elements inside a paragraph: padded chips and their slices across
 * lines, nowrap runs, links, the painted halo of an inline background or border
 * at a line edge and how it meets protrusion, and the text-node shapes
 * frameworks emit.
 */

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

test("models inline padding (enhances); still bails on margins and box-decoration-break: clone", async ({
  page,
}) => {
  const results = await page.evaluate(async () => {
    const attempt = async (style: string) => {
      const p = document.createElement("p");
      p.innerHTML =
        `Some prose with <code style="${style}">padded(code)</code> in the model, ` +
        "repeated long enough that the paragraph would certainly wrap across several lines.";
      document.getElementById("host")!.append(p);
      const ctl = window.__justif.justify(p);
      await ctl.ready;
      const took = p.hasAttribute("data-justif");
      ctl.destroy();
      p.remove();
      return took;
    };
    return {
      padding: await attempt("padding: 0 4px"),
      border: await attempt("border: 1px solid"),
      margin: await attempt("margin: 0 4px"),
      clone: await attempt(
        "padding: 0 4px; box-decoration-break: clone; -webkit-box-decoration-break: clone",
      ),
    };
  });
  expect(results.padding).toBe(true);
  expect(results.border).toBe(true);
  expect(results.margin).toBe(false);
  expect(results.clone).toBe(false);
});

test("padded inline chips justify flush, and the padding actually renders", async ({ page }) => {
  await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "chipflush";
    p.style.width = "260px";
    p.innerHTML =
      "Inside the <code style=\"font-family: 'Courier New'; padding: 0 4px\">.git/magritte</code> directory you will find the " +
      "state files, and the <code style=\"font-family: 'Courier New'; padding: 0 6px\">config.toml</code> file besides holds " +
      "every option the tool understands, written plainly for people.";
    document.getElementById("host")!.append(p);
    const ctl = window.__justif.justify(p, {
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
    });
    await ctl.ready;
  });
  await waitForQuiescence(page, "#chipflush");
  const r = await page.evaluate(() => {
    const p = document.getElementById("chipflush")!;
    const g = window.__justifLines(p);
    const chips = [...p.querySelectorAll("code")].map((code) => {
      const range = document.createRange();
      range.selectNodeContents(code);
      const box = code.getBoundingClientRect();
      return {
        boxTop: box.top,
        boxRight: box.right,
        boxWidth: box.width,
        textWidth: range.getBoundingClientRect().width,
        pad: parseFloat(getComputedStyle(code).paddingLeft) * 2,
      };
    });
    return { enhanced: p.hasAttribute("data-justif"), g, chips };
  });
  expect(r.enhanced).toBe(true);
  expect(r.g.lines.length).toBeGreaterThan(3);
  for (let i = 0; i < r.g.lines.length - 1; i++) {
    const line = r.g.lines[i]!;
    // Text rects exclude a chip's trailing padding: a line ending in a chip
    // is flush at the chip's BORDER box. Lines ending in plain text keep the
    // standard sub-0.5px flushness.
    const chipRights = r.chips
      .filter((c) => Math.abs(c.boxTop - line.top) < 6)
      .map((c) => c.boxRight);
    const endsInChip = chipRights.some((cr) => cr > line.right);
    const right = Math.max(line.right, ...chipRights);
    const deficit = r.g.contentRight - right;
    expect
      .soft(deficit, `line ${i}: "${line.texts.join(" ").slice(0, 40)}"`)
      .toBeLessThan(endsInChip ? 2.0 : 0.5);
    expect.soft(deficit, `line ${i} overflow`).toBeGreaterThan(-0.5);
  }
  // Each chip's border box exceeds its glyph run by its horizontal padding
  // (less the ≤~2px corrective end margin when the chip closes a line).
  expect(r.chips.length).toBe(2);
  for (const chip of r.chips) {
    expect(chip.boxWidth - chip.textWidth).toBeGreaterThan(chip.pad - 2.5);
    expect(chip.boxWidth - chip.textWidth).toBeLessThan(chip.pad + 0.5);
  }
});

test("spaces at font-family boundaries never shrink below natural width", async ({ page }) => {
  // Sweep measures so at least one chip line lands on a SHRUNKEN line
  // (glueRatio < 0): plain gaps there compress, but the gaps flanking the
  // chip must hold their natural width (boundaryShrink 0 default). The
  // chip is styled halo-only (no padding), like sites that predate the
  // padding support.
  const out = await page.evaluate(async () => {
    const results: Array<{
      width: number;
      natural: number;
      shrunkPlainGaps: number;
      minBoundaryGap: number;
    }> = [];
    const p = document.createElement("p");
    p.id = "rigidgaps";
    document.getElementById("host")!.append(p);
    for (const width of [200, 215, 230, 245, 260, 275]) {
      p.style.width = `${width}px`;
      p.innerHTML =
        "Something in the manner of the <code style=\"font-family: 'Courier New'\">.git/magritte</code> directory holds the whole " +
        "recorded state of the machinery, and everything else follows from it plainly.";
      const ctl = window.__justif.justify(p, {
        protrusion: false,
        hangingPunctuation: "none",
        expansion: false,
        tracking: false,
      });
      await ctl.ready;
      // Natural space width in the paragraph's own font context.
      const probe = document.createElement("span");
      probe.style.cssText = "position:absolute;visibility:hidden;white-space:pre";
      probe.textContent = "x x";
      p.append(probe);
      const t = probe.firstChild as Text;
      const range = document.createRange();
      range.setStart(t, 1);
      range.setEnd(t, 2);
      const natural = range.getBoundingClientRect().width;
      probe.remove();

      // Word rects, grouped into lines, with their source element noted.
      const rects: Array<{ mono: boolean; top: number; left: number; right: number }> = [];
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      for (let n; (n = walker.nextNode());) {
        const text = n.textContent ?? "";
        const mono = (n.parentElement?.closest("code") ?? null) !== null;
        for (const m of text.matchAll(/[^\s\u2060]+/g)) {
          range.setStart(n, m.index);
          range.setEnd(n, m.index + m[0].length);
          const b = range.getBoundingClientRect();
          if (b.width > 0) rects.push({ mono, top: b.top, left: b.left, right: b.right });
        }
      }
      rects.sort((a, b) => (Math.abs(a.top - b.top) < 4 ? a.left - b.left : a.top - b.top));
      let shrunkPlainGaps = 0;
      let minBoundaryGap = Infinity;
      for (let i = 1; i < rects.length; i++) {
        const prev = rects[i - 1]!;
        const cur = rects[i]!;
        if (Math.abs(prev.top - cur.top) >= 4) continue;
        const gap = cur.left - prev.right;
        if (prev.mono !== cur.mono) minBoundaryGap = Math.min(minBoundaryGap, gap);
        else if (gap < natural - 0.3) shrunkPlainGaps++;
      }
      results.push({ width, natural, shrunkPlainGaps, minBoundaryGap });
      ctl.destroy();
    }
    p.remove();
    return results;
  });
  // The sweep must actually exercise shrink somewhere, or this proves nothing.
  expect(out.some((r) => r.shrunkPlainGaps > 0)).toBe(true);
  for (const r of out) {
    if (!Number.isFinite(r.minBoundaryGap)) continue; // chip sat at a line edge
    expect
      .soft(r.minBoundaryGap, `boundary gap at width ${r.width}`)
      .toBeGreaterThan(r.natural - 0.3);
  }
});

test("white-space: nowrap inline elements never break across lines", async ({ page }) => {
  const out = await page.evaluate(async () => {
    const results: number[] = [];
    const p = document.createElement("p");
    document.getElementById("host")!.append(p);
    for (const width of [170, 200, 230, 260]) {
      p.style.width = `${width}px`;
      p.innerHTML =
        "Press <kbd style=\"font-family: 'Courier New'; white-space: nowrap; padding: 0 3px\">ctrl shift comma</kbd> or else " +
        "choose from among the common options offered in the menu just below it.";
      const ctl = window.__justif.justify(p, {
        protrusion: false,
        hangingPunctuation: "none",
        expansion: false,
      });
      await ctl.ready;
      const kbd = p.querySelector("kbd")!;
      const range = document.createRange();
      range.selectNodeContents(kbd);
      const tops = new Set(
        [...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top)),
      );
      results.push(tops.size);
      ctl.destroy();
    }
    p.remove();
    return results;
  });
  for (const lineCount of out) expect(lineCount).toBe(1);
});

test("a padded element breaking across lines keeps slice semantics and flush lines", async ({
  page,
}) => {
  await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "slicepad";
    p.style.width = "240px";
    p.innerHTML =
      'The phrase <span style="padding: 0 5px; background: #eee">wraps across several rendered ' +
      "lines happily</span> while the paragraph itself keeps every full line flush at the margin.";
    document.getElementById("host")!.append(p);
    const ctl = window.__justif.justify(p, {
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
    });
    await ctl.ready;
  });
  await waitForQuiescence(page, "#slicepad");
  const r = await page.evaluate(() => {
    const p = document.getElementById("slicepad")!;
    // The padded source span is cloned ONCE and wraps whole; its segment
    // children tell us which lines it fragments across. (getClientRects on
    // the clone itself under-reports fragments in Chromium.)
    const span = [...p.querySelectorAll("span")].find(
      (s) => !s.classList.contains("justif-seg") && !s.classList.contains("justif-hyphen"),
    )!;
    const fragmentTops = new Set(
      [...span.querySelectorAll(".justif-seg")].map((s) =>
        Math.round(s.getBoundingClientRect().top),
      ),
    );
    return {
      enhanced: p.hasAttribute("data-justif"),
      spanClones: [...p.querySelectorAll("span")].filter(
        (s) => !s.classList.contains("justif-seg") && !s.classList.contains("justif-hyphen"),
      ).length,
      fragments: fragmentTops.size,
      g: window.__justifLines(p),
    };
  });
  expect(r.enhanced).toBe(true);
  expect(r.spanClones).toBe(1); // one element, one tab stop — never duplicated
  expect(r.fragments).toBeGreaterThan(1); // it really did break inside
  for (let i = 0; i < r.g.lines.length - 1; i++) {
    const line = r.g.lines[i]!;
    expect
      .soft(
        Math.abs(line.right - r.g.contentRight),
        `line ${i}: "${line.texts.join(" ").slice(0, 40)}"`,
      )
      .toBeLessThan(0.5);
  }
});

test("internal slices of painted inline halos retain glyph protrusion", async ({ page }) => {
  const ids = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const text =
      "Alpha, beta, gamma, delta, epsilon, zeta, eta, theta, iota, kappa, lambda, " +
      "mu, nu, xi, omicron, pi, rho, sigma, tau, upsilon, phi, chi, psi, omega.";
    const variants = [
      ["halo-bare", ""],
      ["halo-background", "background: rgb(230, 230, 230); border-radius: 4px"],
      ["halo-shadow", "box-shadow: 0 0 0 3px rgb(230, 230, 230); border-radius: 4px"],
      ["halo-right-shadow", "box-shadow: 3px 0 0 rgb(230, 230, 230)"],
      ["halo-transparent-shadow", "box-shadow: 0 0 0 3px transparent"],
      ["halo-inset-shadow", "box-shadow: inset 0 0 0 3px rgb(80, 80, 80)"],
      ["halo-underline-shadow", "box-shadow: 0 1px 0 rgb(80, 80, 80)"],
    ] as const;
    const paragraphs: HTMLElement[] = [];
    for (const [id, style] of variants) {
      const p = document.createElement("p");
      p.id = id;
      p.style.width = "210px";
      p.innerHTML = `<code style="font-family: Georgia, serif; ${style}">${text}</code>`;
      host.append(p);
      paragraphs.push(p);
    }
    const ctl = window.__justif.justify(paragraphs, {
      protrusion: true,
      expansion: false,
      tracking: false,
    });
    await ctl.ready;
    return variants.map(([id]) => id);
  });
  await waitForQuiescence(page, "#host");

  const out = await page.evaluate((paragraphIds) => {
    const result: Record<string, number[]> = {};
    for (const id of paragraphIds) {
      const p = document.getElementById(id)!;
      const geometry = window.__justifLines(p);
      result[id] = geometry.lines
        .slice(0, -1)
        .filter((line) => /[.,]$/.test(line.texts.at(-1) ?? ""))
        .map((line) => line.right - geometry.contentRight);
    }
    return result;
  }, ids);

  for (const id of ids) {
    expect(out[id]!.length).toBeGreaterThan(1);
    expect(Math.min(...out[id]!), id).toBeGreaterThan(0.5);
  }
});

test("only visible real halo closes replace terminal glyph protrusion", async ({ page }) => {
  const ids = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const variants = [
      ["close-bare", ""],
      ["close-background", "background: rgb(230, 230, 230); border-radius: 4px"],
      ["close-shadow", "box-shadow: 0 0 0 3px rgb(230, 230, 230)"],
      ["close-right-shadow", "box-shadow: 3px 0 0 rgb(230, 230, 230)"],
      ["close-transparent-shadow", "box-shadow: 0 0 0 3px transparent"],
      ["close-inset-shadow", "box-shadow: inset 0 0 0 3px rgb(80, 80, 80)"],
      ["close-underline-shadow", "box-shadow: 0 1px 0 rgb(80, 80, 80)"],
      ["close-retracted-shadow", "box-shadow: 2px 0 0 -5px rgba(0, 0, 0, .3)"],
    ] as const;
    const paragraphs: HTMLElement[] = [];
    for (const [id, style] of variants) {
      const p = document.createElement("p");
      p.id = id;
      p.innerHTML =
        `Alpha beta <code style="font-family: Georgia, serif; ${style}">edge,</code>` +
        " suffix words continue onto another line.";
      host.append(p);
      const prefix = p.firstChild as Text;
      const codeText = p.querySelector("code")!.firstChild as Text;
      const range = document.createRange();
      range.setStart(prefix, 0);
      range.setEnd(codeText, codeText.length);
      p.style.width = `${range.getBoundingClientRect().width - 1}px`;
      paragraphs.push(p);
    }
    const ctl = window.__justif.justify(paragraphs, {
      protrusion: true,
      expansion: false,
      tracking: false,
      lastLineMinWidth: 0,
    });
    await ctl.ready;
    return variants.map(([id]) => id);
  });
  await waitForQuiescence(page, "#host");

  const out = await page.evaluate((paragraphIds) => {
    const result: Record<string, number> = {};
    for (const id of paragraphIds) {
      const p = document.getElementById(id)!;
      const geometry = window.__justifLines(p);
      const line = geometry.lines.find((candidate) =>
        candidate.texts.join("").trimEnd().endsWith(","),
      )!;
      result[id] = line.right - geometry.contentRight;
    }
    return result;
  }, ids);

  for (const id of [
    "close-bare",
    "close-transparent-shadow",
    "close-inset-shadow",
    "close-underline-shadow",
    "close-retracted-shadow",
  ] as const) {
    expect(out[id], id).toBeGreaterThan(0.5);
  }
  for (const id of ["close-background", "close-shadow", "close-right-shadow"] as const) {
    expect(Math.abs(out[id]!), id).toBeLessThan(0.5);
  }
});

test("a line-end painted inline box hangs its end inset outside the margin", async ({ page }) => {
  await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "halo-insets";
    p.innerHTML =
      'prefix <code style="font-family: Georgia, serif; background: #ddd; padding: 0 7px">justify()</code>';
    document.getElementById("host")!.append(p);
    const prefix = p.firstChild as Text;
    const codeText = p.querySelector("code")!.firstChild as Text;
    const range = document.createRange();
    range.setStart(prefix, 0);
    range.setEnd(codeText, codeText.length);
    p.style.width = `${range.getBoundingClientRect().width - 1}px`;
    p.style.textAlignLast = "justify";
    const ctl = window.__justif.justify(p, {
      protrusion: true,
      expansion: false,
      tracking: false,
      lastLineMinWidth: 1,
    });
    await ctl.ready;
  });
  await waitForQuiescence(page, "#halo-insets");

  const geometry = await page.evaluate(() => {
    const p = document.getElementById("halo-insets")!;
    const code = p.querySelector<HTMLElement>("code")!;
    const seg = code.querySelector<HTMLElement>(".justif-seg")!;
    const paragraphStyle = getComputedStyle(p);
    const contentRight =
      p.getBoundingClientRect().right -
      parseFloat(paragraphStyle.paddingRight) -
      parseFloat(paragraphStyle.borderRightWidth);
    const halo = code.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(seg);
    const glyphs = range.getBoundingClientRect();
    return {
      contentRight,
      haloRight: halo.right,
      glyphRight: glyphs.right,
    };
  });

  expect.soft(geometry.haloRight - geometry.glyphRight).toBeCloseTo(7, 0);
  // Tolerate sub-pixel distributed-spacing differences while requiring the
  // full painted inset beyond the glyph edge and materially outside the
  // paragraph measure.
  expect.soft(Math.abs(geometry.glyphRight - geometry.contentRight)).toBeLessThan(1.5);
  expect(geometry.haloRight - geometry.contentRight).toBeGreaterThan(5.5);
});

test("protrusion: false keeps a line-start halo inside the measure", async ({ page }) => {
  await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "halo-protrusion-off";
    p.style.width = "210px";
    p.innerHTML =
      '<code style="font-family: Georgia, serif; background: #ddd; padding: 0 7px">justify()</code> ' +
      "treats the paragraph as one problem and compares feasible sets of breaks.";
    document.getElementById("host")!.append(p);
    const ctl = window.__justif.justify(p, {
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
      tracking: false,
    });
    await ctl.ready;
  });
  await waitForQuiescence(page, "#halo-protrusion-off");

  const geometry = await page.evaluate(() => {
    const p = document.getElementById("halo-protrusion-off")!;
    const code = p.querySelector<HTMLElement>("code")!;
    const seg = code.querySelector<HTMLElement>(".justif-seg")!;
    const paragraphStyle = getComputedStyle(p);
    const contentLeft =
      p.getBoundingClientRect().left +
      parseFloat(paragraphStyle.paddingLeft) +
      parseFloat(paragraphStyle.borderLeftWidth);
    const range = document.createRange();
    range.selectNodeContents(seg);
    return {
      contentLeft,
      haloLeft: code.getBoundingClientRect().left,
      glyphLeft: range.getBoundingClientRect().left,
      marginStart: parseFloat(code.style.marginInlineStart) || 0,
    };
  });

  expect(geometry.marginStart).toBe(0);
  expect(Math.abs(geometry.haloLeft - geometry.contentLeft)).toBeLessThan(0.5);
  expect(geometry.glyphLeft - geometry.contentLeft).toBeCloseTo(7, 0);
});

test("painted starts follow NBSP boxes and padding outside the painter", async ({ page }) => {
  const ids = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const nbsp = document.createElement("p");
    nbsp.id = "halo-nbsp-start";
    nbsp.style.width = "210px";
    nbsp.innerHTML =
      '<code style="background:#ddd;padding:0 7px"><span>&nbsp;</span>justify()</code> ' +
      "treats the paragraph as one problem with several feasible breaks.";
    const nested = document.createElement("p");
    nested.id = "halo-ancestor-start";
    nested.style.width = "210px";
    nested.innerHTML =
      '<a style="padding:0 4px"><code style="background:#ddd;padding:0 6px">justify()</code></a> ' +
      "treats the paragraph as one problem with several feasible breaks.";
    const nestedZero = document.createElement("p");
    nestedZero.id = "halo-zero-inset-ancestor-start";
    nestedZero.style.width = "210px";
    nestedZero.innerHTML =
      '<a style="padding:0 4px"><code style="background:#ddd">justify()</code></a> ' +
      "treats the paragraph as one problem with several feasible breaks.";
    host.append(nbsp, nested, nestedZero);
    const ctl = window.__justif.justify([nbsp, nested, nestedZero], {
      protrusion: true,
      expansion: false,
      tracking: false,
    });
    await ctl.ready;
    return [nbsp.id, nested.id, nestedZero.id];
  });
  await waitForQuiescence(page, "#host");

  const geometry = await page.evaluate(
    (paragraphIds) =>
      paragraphIds.map((id) => {
        const p = document.getElementById(id)!;
        const code = p.querySelector<HTMLElement>("code")!;
        const paragraphStyle = getComputedStyle(p);
        const contentLeft =
          p.getBoundingClientRect().left +
          parseFloat(paragraphStyle.paddingLeft) +
          parseFloat(paragraphStyle.borderLeftWidth);
        const range = document.createRange();
        range.selectNodeContents(code);
        return {
          id,
          contentLeft,
          haloLeft: code.getBoundingClientRect().left,
          glyphLeft: range.getBoundingClientRect().left,
          cloneMargin: parseFloat(code.style.marginInlineStart) || 0,
        };
      }),
    ids,
  );

  const nbsp = geometry.find((entry) => entry.id === "halo-nbsp-start")!;
  expect(nbsp.cloneMargin).toBeCloseTo(-7, 1);
  expect(nbsp.contentLeft - nbsp.haloLeft).toBeCloseTo(7, 0);
  expect(Math.abs(nbsp.glyphLeft - nbsp.contentLeft)).toBeLessThan(0.5);

  const nested = geometry.find((entry) => entry.id === "halo-ancestor-start")!;
  expect(nested.cloneMargin).toBeCloseTo(-10, 1);
  expect(nested.contentLeft - nested.haloLeft).toBeCloseTo(6, 0);
  expect(Math.abs(nested.glyphLeft - nested.contentLeft)).toBeLessThan(0.5);

  const nestedZero = geometry.find((entry) => entry.id === "halo-zero-inset-ancestor-start")!;
  expect(nestedZero.cloneMargin).toBeCloseTo(-4, 1);
  expect(Math.abs(nestedZero.haloLeft - nestedZero.contentLeft)).toBeLessThan(0.5);
  expect(Math.abs(nestedZero.glyphLeft - nestedZero.contentLeft)).toBeLessThan(0.5);
});

test("an ending NBSP carries a painted halo's end owner", async ({ page }) => {
  await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "halo-nbsp-end";
    p.innerHTML =
      'prefix <code style="background:#ddd;padding:0 7px">justify()<span>&nbsp;</span></code>';
    document.getElementById("host")!.append(p);
    const prefix = p.firstChild as Text;
    const nbspText = p.querySelector("span")!.firstChild as Text;
    const range = document.createRange();
    range.setStart(prefix, 0);
    range.setEnd(nbspText, nbspText.length);
    p.style.width = `${range.getBoundingClientRect().width - 1}px`;
    p.style.textAlignLast = "justify";
    const ctl = window.__justif.justify(p, {
      protrusion: true,
      expansion: false,
      tracking: false,
      lastLineMinWidth: 1,
    });
    await ctl.ready;
  });
  await waitForQuiescence(page, "#halo-nbsp-end");

  const geometry = await page.evaluate(() => {
    const p = document.getElementById("halo-nbsp-end")!;
    const code = p.querySelector<HTMLElement>("code")!;
    const segments = [...code.querySelectorAll<HTMLElement>(".justif-seg")];
    const range = document.createRange();
    range.selectNodeContents(code);
    return {
      haloRight: code.getBoundingClientRect().right,
      glyphRight: range.getBoundingClientRect().right,
      cloneMargin: parseFloat(code.style.marginInlineEnd) || 0,
      segmentMargin: parseFloat(segments[segments.length - 1]!.style.marginInlineEnd) || 0,
    };
  });

  expect(geometry.haloRight - geometry.glyphRight).toBeCloseTo(7, 0);
  expect(geometry.cloneMargin).toBeLessThan(-6);
  expect(geometry.segmentMargin).toBe(0);
});

test("an unpadded painted close keeps wrap-safety margin outside its halo", async ({ page }) => {
  await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "halo-unpadded-close";
    p.style.width = "210px";
    p.innerHTML =
      'Alpha beta gamma delta epsilon zeta eta theta iota kappa <code style="background:#ddd">justify()</code>';
    document.getElementById("host")!.append(p);
    const ctl = window.__justif.justify(p, {
      protrusion: true,
      expansion: false,
      tracking: false,
    });
    await ctl.ready;
  });
  await waitForQuiescence(page, "#halo-unpadded-close");

  const margins = await page.evaluate(() => {
    const p = document.getElementById("halo-unpadded-close")!;
    const code = p.querySelector<HTMLElement>("code")!;
    const seg = code.querySelector<HTMLElement>(".justif-seg")!;
    return {
      enhanced: p.hasAttribute("data-justif"),
      clone: parseFloat(code.style.marginInlineEnd) || 0,
      segment: parseFloat(seg.style.marginInlineEnd) || 0,
    };
  });

  expect(margins.enhanced).toBe(true);
  expect(margins.clone).toBeLessThan(0);
  expect(margins.segment).toBe(0);
});

test("links wrap across lines as single elements with exact text", async ({ page }) => {
  await enhance(page, { hyphenate: true });
  const links = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLAnchorElement>("#p2 a")].map((a) => ({
      href: a.getAttribute("href"),
      id: a.id,
      text: a.textContent,
    })),
  );
  expect(links.length).toBe(2); // never cloned
  expect(links[0]).toEqual({
    href: "#target",
    id: "link1",
    text: "rolled straight into the water",
  });
  // Exact text: no adjacent prose spaces leak into the element (they would
  // extend the underline and the accessible name).
  expect(links[1]).toEqual({ href: "#well", id: "link2", text: "the deep well" });
});

test("coalesces JSX-style literal-space text nodes", async ({ page }) => {
  const results = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const paragraphs: HTMLElement[] = [];
    const originals = new Map<string, string>();
    const link = (): HTMLAnchorElement => {
      const a = document.createElement("a");
      a.href = "https://magit.vc/";
      a.textContent = "Magit";
      return a;
    };
    const add = (p: HTMLElement): void => {
      p.style.width = "280px";
      host.append(p);
      paragraphs.push(p);
      originals.set(p.id, p.textContent ?? "");
    };

    for (const comments of [false, true]) {
      const p = document.createElement("p");
      p.id = comments ? "jsx-space-comment" : "jsx-space-adjacent";
      p.append(
        document.createTextNode(
          "Magritte is a fast, keyboard-first git client imbued with the spirit of",
        ),
      );
      // Server-rendered JSX may delimit adjacent text children with comments.
      if (comments) p.append(document.createComment(""));
      // JSX's {" "} is emitted as its own text node.
      p.append(
        document.createTextNode(" "),
        link(),
        document.createTextNode(", no Emacs required."),
      );
      add(p);
    }

    // Exercise the mirrored form too. At a real element boundary the
    // renderer may still need NBSP for deterministic wrapping, but splitting
    // the following prose into JSX text children must not create another run.
    for (const explicit of [false, true]) {
      const p = document.createElement("p");
      p.id = explicit ? "jsx-space-after-explicit" : "jsx-space-after-merged";
      p.append(
        document.createTextNode("Magritte is a fast, keyboard-first git client inspired by "),
        link(),
      );
      const suffix = "and designed for fast work without requiring Emacs.";
      if (explicit) {
        p.append(
          document.createComment(""),
          document.createTextNode(" "),
          document.createTextNode(suffix),
        );
      } else {
        p.append(document.createTextNode(` ${suffix}`));
      }
      add(p);
    }

    const controller = window.__justif.justify(paragraphs, {
      expansion: false,
      protrusion: false,
      hangingPunctuation: "none",
    });
    await controller.ready;
    return paragraphs.map((p) => ({
      id: p.id,
      enhanced: p.hasAttribute("data-justif"),
      original: originals.get(p.id),
      rendered: p.textContent,
      linkText: p.querySelector("a")?.textContent,
      lines: window.__justifLines(p).lines.length,
      segments: [...p.querySelectorAll<HTMLElement>(".justif-seg")].map((s) => s.textContent),
    }));
  });

  for (const result of results) {
    expect(result.enhanced, result.id).toBe(true);
    expect(result.lines, result.id).toBeGreaterThan(1);
    expect(result.linkText, result.id).toBe("Magit");
  }

  const adjacent = results.find((r) => r.id === "jsx-space-adjacent")!;
  const comment = results.find((r) => r.id === "jsx-space-comment")!;
  expect(adjacent.rendered).toBe(adjacent.original);
  expect(comment.rendered).toBe(comment.original);
  expect(comment.segments).toEqual(adjacent.segments);

  const mergedAfter = results.find((r) => r.id === "jsx-space-after-merged")!;
  const explicitAfter = results.find((r) => r.id === "jsx-space-after-explicit")!;
  expect(explicitAfter.rendered?.replace(/\u00a0/g, " ")).toBe(explicitAfter.original);
  expect(explicitAfter.rendered).toBe(mergedAfter.rendered);
  expect(explicitAfter.segments).toEqual(mergedAfter.segments);
});
