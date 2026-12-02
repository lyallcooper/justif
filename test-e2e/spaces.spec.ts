import { expect, test } from "@playwright/test";
import { enhance, openFixture, waitForQuiescence } from "./helpers/fixture.js";

/**
 * Spaces other than the ordinary word space: an author's no-break spaces, and
 * the fixed-width Unicode spaces such as the figure space, which keep their
 * text and their native advance however the lines around them break.
 */

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

test("author NBSP and NNBSP boxes keep authored spacing and inline ancestry", async ({
  page,
}) => {
  await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "author-no-break-boxes";
    p.style.cssText = "width:245px;word-spacing:2px";
    p.innerHTML =
      "The reference <em>Fig.\u00A07</em> stays intact while the numbered note " +
      "No.\u202F12 remains together in justified prose across several ordinary lines.";
    document.getElementById("host")!.replaceChildren(p);
    const j = window.__justif;
    j.controller = j.justify(p, { hyphenate: j.hyphenateEnUS });
    await j.controller.ready;
  });
  await waitForQuiescence(page, "#author-no-break-boxes");

  const result = await page.evaluate(() => {
    const p = document.getElementById("author-no-break-boxes")!;
    const fixed = [...p.querySelectorAll<HTMLElement>(".justif-seg")]
      .filter((segment) => /[\u00A0\u202F]/.test(segment.textContent ?? ""))
      .map((segment) => ({
        text: segment.textContent,
        wordSpacing: parseFloat(getComputedStyle(segment).wordSpacing),
        parent: segment.parentElement?.tagName,
      }));
    const rectCount = (needle: string): number => {
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const at = (node.nodeValue ?? "").indexOf(needle);
        if (at < 0) continue;
        range.setStart(node, at);
        range.setEnd(node, at + needle.length);
        return range.getClientRects().length;
      }
      return 0;
    };
    return {
      fixed,
      emCount: p.querySelectorAll("em").length,
      nbspRects: rectCount("Fig.\u00A07"),
      narrowRects: rectCount("No.\u202F12"),
    };
  });

  expect(result.fixed).toEqual([
    { text: "Fig.\u00A07", wordSpacing: 2, parent: "EM" },
    { text: "No.\u202F12", wordSpacing: 2, parent: "P" },
  ]);
  expect(result.emCount).toBe(1);
  expect(result.nbspRects).toBe(1);
  expect(result.narrowRects).toBe(1);
});

test("a divergent-NBSP font's run-boundary space renders one space wide", async ({
  page,
}) => {
  // The space at a styling-run boundary renders as U+00A0 so the boundary can
  // never become a stray wrap point, and the model prices it as an ordinary
  // space. Charter, Hoefler Text, Geneva and Skia each give U+00A0 an advance
  // of its own, and the boundary then reads as a hole (or a collision) while
  // the corrective pass pays for it out of every other gap on the line.
  // #nbsp-host carries the font stack. WebKit renders U+00A0 with the space
  // glyph outright — canvas and DOM agree there, nothing to correct, skip.
  const surplus = await page.evaluate(() => {
    const style = getComputedStyle(document.getElementById("p-nbsp")!);
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = `${style.fontSize} ${style.fontFamily}`;
    const gap = (separator: string): number =>
      ctx.measureText(`n${separator}n`).width - 2 * ctx.measureText("n").width;
    return gap("\u00A0") - gap(" ");
  });
  test.skip(Math.abs(surplus) < 1, "no font here gives U+00A0 an advance of its own");

  await enhance(page, {}, "#nbsp-host p");
  await waitForQuiescence(page, "#nbsp-host");

  const measured = await page.evaluate(() => {
    const segments = [...document.querySelectorAll<HTMLElement>("#nbsp-host .justif-seg")];
    const range = document.createRange();
    for (let i = 1; i < segments.length; i++) {
      const text = segments[i]!.textContent ?? "";
      // An interior space of the SAME segment is the exact comparison: it
      // carries this segment's word-spacing and letter-spacing too, so only
      // the two separators' glyph advances differ.
      const interior = text.indexOf(" ", 1);
      if (text.charCodeAt(0) !== 0xa0 || interior < 0) continue;
      const node = segments[i]!.firstChild as Text;
      const previous = segments[i - 1]!.getBoundingClientRect();
      range.setStart(node, 1);
      range.setEnd(node, 2);
      const afterBoundary = range.getBoundingClientRect();
      // A boundary the breaker turned into a line break renders no NBSP gap.
      if (Math.abs(afterBoundary.top - previous.top) > 1) continue;
      range.setStart(node, interior);
      range.setEnd(node, interior + 1);
      return {
        boundary: afterBoundary.left - previous.right,
        interior: range.getBoundingClientRect().width,
      };
    }
    return null;
  });

  expect(measured).not.toBeNull();
  expect(measured!.boundary).toBeCloseTo(measured!.interior, 0);
});

test("fixed no-break segments preserve dash-junction word joiners on both sides", async ({
  page,
}) => {
  const sourceText = await page.evaluate(async () => {
    const p = document.createElement("p");
    p.id = "fixed-dash-junctions";
    p.style.width = "310px";
    p.innerHTML =
      "The entry prefix—<em>Fig.\u00A07</em> stays indivisible, while the exit " +
      "<em>No.\u202F12—</em>suffix also remains intact in justified prose.";
    document.getElementById("host")!.replaceChildren(p);
    const source = p.textContent ?? "";
    const j = window.__justif;
    j.controller = j.justify(p, { hyphenate: j.hyphenateEnUS });
    await j.controller.ready;
    return source;
  });
  await waitForQuiescence(page, "#fixed-dash-junctions");

  const result = await page.evaluate(() => {
    const p = document.getElementById("fixed-dash-junctions")!;
    const raw = p.textContent ?? "";
    return {
      raw,
      joiners: raw.match(/\u2060/g)?.length ?? 0,
      entryProtected: raw.includes("prefix—\u2060Fig.\u00A07"),
      exitProtected: raw.includes("No.\u202F12—\u2060suffix"),
      fixedSegments: [...p.querySelectorAll<HTMLElement>(".justif-seg")]
        .filter((segment) => /[\u00A0\u202F]/.test(segment.textContent ?? ""))
        .map((segment) => segment.textContent),
    };
  });

  expect(result.joiners).toBe(2);
  expect(result.entryProtected).toBe(true);
  expect(result.exitProtected).toBe(true);
  expect(result.raw.replaceAll("\u2060", "")).toBe(sourceText);
  expect(result.fixedSegments).toEqual(["\u2060Fig.\u00A07", "No.\u202F12—"]);
});

test("fixed-width Unicode spaces retain their text and native advances", async ({
  page,
}) => {
  const source =
    "Alpha\u2002beta marks an en space while gamma\u2003delta marks an em space " +
    "inside a paragraph long enough to require several carefully justified lines. " +
    "Two adjacent marks remain visible here:\u2003\u2003and figure\u2007space plus " +
    "narrow\u202Fspace retain their source characters through rendering and copying.";
  const native = await page.evaluate((text) => {
    const host = document.createElement("div");
    host.id = "fixed-space-host";
    host.style.width = "420px";
    const p = document.createElement("p");
    p.id = "fixed-space-paragraph";
    p.style.cssText =
      "font:20px/1.5 Georgia,serif;text-align:justify;word-spacing:11px;margin:0";
    p.textContent = text;
    host.append(p);
    document.body.append(host);

    const probe = document.createElement("span");
    probe.style.cssText =
      "position:absolute;visibility:hidden;white-space:pre;font:20px/1.5 Georgia,serif;" +
      "word-spacing:11px";
    document.body.append(probe);
    const widths: Array<{ char: string; width: number }> = [];
    for (const char of text) {
      if (char !== "\u2002" && char !== "\u2003") continue;
      probe.textContent = char;
      widths.push({ char, width: probe.getBoundingClientRect().width });
    }
    probe.remove();
    return widths;
  }, source);

  await enhance(page, { expansion: false }, "#fixed-space-host p");
  await waitForQuiescence(page, "#fixed-space-host");

  const enhanced = await page.evaluate(() => {
    const p = document.getElementById("fixed-space-paragraph")!;
    const range = document.createRange();
    const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    const widths: Array<{ char: string; width: number }> = [];
    for (
      let node = walker.nextNode() as Text | null;
      node !== null;
      node = walker.nextNode() as Text | null
    ) {
      for (let i = 0; i < node.length; i++) {
        const char = node.data[i]!;
        if (char !== "\u2002" && char !== "\u2003") continue;
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        const tracking = parseFloat(getComputedStyle(node.parentElement!).letterSpacing) || 0;
        widths.push({
          char,
          width: range.getBoundingClientRect().width - tracking,
        });
      }
    }

    const selection = getSelection()!;
    range.selectNodeContents(p);
    selection.removeAllRanges();
    selection.addRange(range);
    const copy = new ClipboardEvent("copy", {
      clipboardData: new DataTransfer(),
      cancelable: true,
    });
    document.dispatchEvent(copy);
    selection.removeAllRanges();

    return {
      enhanced: p.hasAttribute("data-justif"),
      text: p.textContent,
      copied: copy.clipboardData!.getData("text/plain"),
      widths,
    };
  });

  expect(enhanced.enhanced).toBe(true);
  expect(enhanced.text).toBe(source);
  expect(enhanced.copied).toBe(source);
  expect(enhanced.widths.map(({ char }) => char)).toEqual(native.map(({ char }) => char));
  for (let i = 0; i < native.length; i++) {
    expect(enhanced.widths[i]!.width).toBeCloseTo(native[i]!.width, 0);
  }
  expect(enhanced.widths.filter(({ char }) => char === "\u2003")).toHaveLength(3);
});

test("figure-space breaks preserve adjacent source spaces and fit", async ({ page }) => {
  const source = "Charlie delta \u2007 —BBBB echo foxtrot golf hotel.";
  await page.evaluate((text) => {
    const host = document.createElement("div");
    host.id = "figure-space-break-host";
    for (let width = 70; width <= 180; width += 5) {
      const p = document.createElement("p");
      p.style.cssText =
        `width:${width}px;font:16px/1.5 Georgia,serif;text-align:justify;margin:0`;
      p.textContent = text;
      host.append(p);
    }
    document.body.append(host);
  }, source);

  await enhance(page, { expansion: false }, "#figure-space-break-host p");

  const result = await page.evaluate((text) => {
    let sawDashOnNextLine = false;
    let sawNaturalHangGlue = false;
    let mismatch = "";
    for (const p of document.querySelectorAll<HTMLElement>("#figure-space-break-host p")) {
      if (p.textContent !== text) {
        mismatch = p.textContent ?? "";
        break;
      }
      const segments = [...p.querySelectorAll<HTMLElement>(":scope > .justif-seg")];
      const figureIndex = segments.findIndex((segment) => segment.textContent?.includes("\u2007"));
      const figure = segments[figureIndex];
      const dash = segments.find((segment) => segment.textContent?.includes("—"));
      if (
        figure !== undefined &&
        dash !== undefined &&
        dash.getBoundingClientRect().top > figure.getBoundingClientRect().top + 1
      ) {
        sawDashOnNextLine = true;
        const preceding = segments[figureIndex - 1];
        if (
          preceding?.textContent === " " &&
          Math.abs(Number.parseFloat(getComputedStyle(preceding).wordSpacing) || 0) < 0.01
        ) {
          sawNaturalHangGlue = true;
        }
      }
    }
    return { mismatch, sawDashOnNextLine, sawNaturalHangGlue };
  }, source);

  expect(result.mismatch).toBe("");
  expect(result.sawDashOnNextLine).toBe(true);
  expect(result.sawNaturalHangGlue).toBe(true);
});

test("fixed-width spaces never open a soft-wrapped line", async ({ page }) => {
  const source =
    "AAAA \u2003BBBB CCCC\u2003\u2003DDDD EEEE \u2002FFFF GGGG\u2002\u2003HHHH " +
    "IIII \u2003JJJJ KKKK\u2003\u2003LLLL.";
  await page.evaluate((text) => {
    const host = document.createElement("div");
    host.id = "fixed-space-wrap-host";
    host.style.width = "150px";
    const p = document.createElement("p");
    p.style.cssText = "font:20px/1.5 Georgia,serif;text-align:justify;margin:0";
    p.textContent = text;
    host.append(p);
    document.body.append(host);
  }, source);

  await enhance(page, { expansion: false }, "#fixed-space-wrap-host p");

  const result = await page.evaluate(() => {
    const p = document.querySelector<HTMLElement>("#fixed-space-wrap-host p")!;
    const firstByLine = new Map<number, string>();
    for (const segment of p.querySelectorAll<HTMLElement>(":scope > .justif-seg")) {
      const top = Math.round(segment.getBoundingClientRect().top);
      if (!firstByLine.has(top)) firstByLine.set(top, segment.textContent ?? "");
    }
    return {
      enhanced: p.hasAttribute("data-justif"),
      text: p.textContent,
      firstSegments: [...firstByLine.values()],
    };
  });

  expect(result.enhanced).toBe(true);
  expect(result.text).toBe(source);
  expect(result.firstSegments.length).toBeGreaterThan(2);
  for (const text of result.firstSegments.slice(1)) {
    expect(text).not.toMatch(/^[\u1680\u2000-\u200A\u205F\u3000]/);
  }
});

test("fixed-width spaces introduce no artificial body-line slack", async ({
  page,
}) => {
  const source =
    "AAAA \u2003BBBB begins the first example. CCCC \u2003DDDD follows it, then " +
    "EEEE \u2002FFFF and GGGG \u2003HHHH make the wrapping choice visible as " +
    "the measure changes.";
  await page.evaluate((text) => {
    const host = document.createElement("div");
    host.id = "fixed-space-quality-host";
    host.style.width = "334px";
    const p = document.createElement("p");
    p.style.cssText = "font:20px/1.5 Georgia,serif;text-align:justify;margin:0";
    p.textContent = text;
    host.append(p);
    document.body.append(host);
  }, source);

  await enhance(page, { expansion: false }, "#fixed-space-quality-host p");

  const result = await page.evaluate(() => {
    const p = document.querySelector<HTMLElement>("#fixed-space-quality-host p")!;
    const paragraphRect = p.getBoundingClientRect();
    const lines = new Map<number, { first: string; last: string; inkEnd: number }>();
    for (const segment of p.querySelectorAll<HTMLElement>(":scope > .justif-seg")) {
      const rect = segment.getBoundingClientRect();
      const top = Math.round(rect.top);
      const text = segment.textContent ?? "";
      const line = lines.get(top) ?? {
        first: text,
        last: text,
        inkEnd: paragraphRect.left,
      };
      line.last = text;
      if (!/^[\u1680\u2000-\u200A\u205F\u3000]+$/u.test(text)) {
        const trailing = text.match(/\s+$/u)?.[0].length ?? 0;
        const node = segment.firstChild;
        if (trailing > 0 && node instanceof Text && node.length > trailing) {
          const range = document.createRange();
          range.setStart(node, 0);
          range.setEnd(node, node.length - trailing);
          line.inkEnd = Math.max(line.inkEnd, range.getBoundingClientRect().right);
        } else {
          line.inkEnd = Math.max(line.inkEnd, rect.right);
        }
      }
      lines.set(top, line);
    }
    return {
      enhanced: p.hasAttribute("data-justif"),
      text: p.textContent,
      lines: [...lines.values()].map((line) => ({
        first: line.first,
        last: line.last,
        fill: (line.inkEnd - paragraphRect.left) / paragraphRect.width,
      })),
    };
  });

  expect(result.enhanced).toBe(true);
  expect(result.text).toBe(source);
  for (const line of result.lines.slice(0, -1)) {
    expect(line.first).not.toMatch(/^[\u1680\u2000-\u200A\u205F\u3000]/);
    expect(line.fill).toBeGreaterThan(0.9);
  }
});

test("adjacent fixed-space runs wrap only after the complete run", async ({
  page,
}) => {
  const source =
    "Adjacent spaces stay intact: AAAA\u2003\u2003BBBB, CCCC\u2002\u2003DDDD, " +
    "and EEEE\u2003\u2002\u2003FFFF all remain complete fixed-space runs when a line wraps.";
  await page.evaluate((text) => {
    const host = document.createElement("div");
    host.id = "adjacent-fixed-space-quality-host";
    host.style.width = "240px";
    const p = document.createElement("p");
    p.style.cssText = "font:18px/1.5 Georgia,serif;text-align:justify;margin:0";
    p.textContent = text;
    host.append(p);
    document.body.append(host);
  }, source);

  await enhance(page, { expansion: false }, "#adjacent-fixed-space-quality-host p");

  const result = await page.evaluate(() => {
    const p = document.querySelector<HTMLElement>("#adjacent-fixed-space-quality-host p")!;
    const segments = [
      ...p.querySelectorAll<HTMLElement>(":scope > .justif-seg"),
    ];
    const lines = new Map<number, { first: string; last: string }>();
    let adjacentPairs = 0;
    let adjacentPairsShareLine = true;
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i]!;
      const top = Math.round(segment.getBoundingClientRect().top);
      const text = segment.textContent ?? "";
      const line = lines.get(top) ?? { first: text, last: text };
      line.last = text;
      lines.set(top, line);
      const next = segments[i + 1];
      if (
        next !== undefined &&
        /^[\u1680\u2000-\u200A\u205F\u3000]$/u.test(text) &&
        /^[\u1680\u2000-\u200A\u205F\u3000]$/u.test(next.textContent ?? "")
      ) {
        adjacentPairs++;
        if (Math.round(next.getBoundingClientRect().top) !== top) {
          adjacentPairsShareLine = false;
        }
      }
    }
    return {
      text: p.textContent,
      adjacentPairs,
      adjacentPairsShareLine,
      lines: [...lines.values()],
    };
  });

  expect(result.text).toBe(source);
  expect(result.adjacentPairs).toBeGreaterThan(0);
  expect(result.adjacentPairsShareLine).toBe(true);
  for (const line of result.lines.slice(0, -1)) {
    expect(line.first).not.toMatch(/^[\u1680\u2000-\u200A\u205F\u3000]/);
  }
});

test("fixed-space paragraphs remain stable with tracking and expansion", async ({
  page,
}) => {
  const source =
    "Variable-width letters surround AAAA\u2003BBBB and CCCC\u2002\u2003DDDD " +
    "while ordinary spaces retain enough flexibility for several balanced lines.";
  await page.evaluate(async (text) => {
    await document.fonts.load('18px "Junicode"');
    const host = document.createElement("div");
    host.id = "fixed-space-expansion-host";
    host.style.width = "280px";
    const p = document.createElement("p");
    p.style.cssText =
      'font:18px/1.5 "Junicode",Georgia,serif;text-align:justify;margin:0';
    p.textContent = text;
    host.append(p);
    document.body.append(host);
  }, source);

  // Expansion and tracking both use their public defaults.
  await enhance(page, {}, "#fixed-space-expansion-host p");

  const result = await page.evaluate(() => {
    const p = document.querySelector<HTMLElement>("#fixed-space-expansion-host p")!;
    const lines = new Map<number, { first: string; maxWordSpacing: number }>();
    let stretched = 0;
    for (const segment of p.querySelectorAll<HTMLElement>(":scope > .justif-seg")) {
      const top = Math.round(segment.getBoundingClientRect().top);
      const text = segment.textContent ?? "";
      const line = lines.get(top) ?? { first: text, maxWordSpacing: 0 };
      line.maxWordSpacing = Math.max(
        line.maxWordSpacing,
        Number.parseFloat(getComputedStyle(segment).wordSpacing) || 0,
      );
      lines.set(top, line);
      if (segment.style.fontStretch !== "") stretched++;
    }
    return {
      enhanced: p.hasAttribute("data-justif"),
      text: p.textContent,
      stretched,
      lines: [...lines.values()],
    };
  });

  expect(result.enhanced).toBe(true);
  expect(result.text).toBe(source);
  expect(result.stretched).toBeGreaterThan(0);
  expect(result.lines.length).toBeGreaterThan(2);
  for (const line of result.lines.slice(0, -1)) {
    expect(line.first).not.toMatch(/^[\u1680\u2000-\u200A\u205F\u3000]/);
    expect(line.maxWordSpacing).toBeLessThan(18);
  }
});

test("a fixed-space run ending a line beside a float hangs whole", async ({
  page,
}) => {
  // Beside a float the engines fit a line by its physical ink width, so its
  // hang has to leave the line box for real rather than ride on an end
  // margin. A trailing separator run hangs SEVERAL boxes: hang one of them
  // and the rest either drops the whole line below the float or gets
  // squeezed back out of the line's word spaces. The second shape also
  // hangs the collapsible space in front of the run.
  const sources = {
    welded:
      "an all too common one at that. Wide\u2003\u2003\u2003 gaps and rivers of " +
      "whitespace certainly do not honor content and more words here to fill.",
    spaced:
      "an all too common one at that. Wide \u2003\u2003\u2003 gaps and rivers of " +
      "whitespace certainly do not honor content and more words here to fill.",
  };
  /** The fixture paragraphs' own line box: 20px × 1.35. */
  const LINE_HEIGHT_PX = 27;
  await page.evaluate((texts) => {
    const host = document.createElement("div");
    host.id = "float-fixed-space-host";
    for (const [id, text] of Object.entries(texts)) {
      const p = document.createElement("p");
      p.id = `float-fixed-space-${id}`;
      p.style.cssText = "font:20px/1.35 Georgia,serif;text-align:justify;margin:0 0 24px";
      const marker = document.createElement("span");
      marker.className = "marker";
      marker.style.cssText =
        "float:left;width:80px;height:80px;margin-right:8px;background:#ddd";
      p.append(marker, document.createTextNode(text));
      host.append(p);
    }
    document.body.append(host);
  }, sources);

  await enhance(page, {}, "#float-fixed-space-host p");

  interface Measured {
    paragraph: string;
    width: number;
    /** Largest step between successive line tops. A line the engine refuses
     * to fit beside the float lands under it, leaving the float's whole
     * height as a hole in the text. */
    topStep: number;
    /** Lines ending in a fixed-separator run while beside the float. */
    runEnds: Array<{
      /** Narrowest gap on the line as a fraction of the natural space
       * advance: a fully shrunken line keeps most of it, a line paying for
       * an unhung run loses all of it and sets its words on top of each
       * other. */
      gapRatio: number;
      /** Distance from the line's painted end to the measure. */
      endGap: number;
    }>;
  }
  const measured: Measured[] = [];
  // From 210px up: at 200 the measure beside the float leaves this text no
  // spare at all, and the engines drop the line below the float on any build.
  for (const width of [210, 220, 230, 240, 260, 280]) {
    await page.evaluate((w) => {
      const host = document.getElementById("float-fixed-space-host")!;
      host.style.width = `${w}px`;
      // These paragraphs are appended below every other fixture block, well
      // past the viewport, and a resize there parks its corrections until
      // the reveal observer promotes them. An uncorrected line carries the
      // model's drift in its ink — which beside a float, where the fit test
      // reads ink and not the safety margin, is enough to drop a line under
      // the float on its own. Assert about the corrected geometry the reader
      // sees: scroll the paragraphs in, and let quiescence cover the reveal.
      host.scrollIntoView({ block: "center" });
    }, width);
    await waitForQuiescence(page, "#float-fixed-space-host");
    measured.push(
      ...(await page.evaluate((w) => {
        const probe = document.createElement("span");
        probe.style.cssText =
          "font:20px/1.35 Georgia,serif;position:absolute;visibility:hidden;white-space:pre";
        document.body.append(probe);
        probe.textContent = "a a";
        const spaced = probe.getBoundingClientRect().width;
        probe.textContent = "aa";
        const space = spaced - probe.getBoundingClientRect().width;
        probe.remove();

        return [...document.querySelectorAll<HTMLElement>("#float-fixed-space-host p")].map(
          (p) => {
            const box = p.getBoundingClientRect();
            const markerWidth = p
              .querySelector<HTMLElement>(".marker")!
              .getBoundingClientRect().width;
            const lines = new Map<
              number,
              { top: number; left: number; right: number; last: string; gap: number }
            >();
            for (const segment of p.querySelectorAll<HTMLElement>(".justif-seg")) {
              const rect = segment.getBoundingClientRect();
              const text = segment.textContent ?? "";
              const top = Math.round(rect.top);
              const line = lines.get(top) ?? {
                top,
                left: rect.left,
                right: rect.right,
                last: text,
                gap: Infinity,
              };
              line.right = Math.max(line.right, rect.right);
              line.last = text;
              if (text.includes(" ")) {
                const wordSpacing =
                  Number.parseFloat(getComputedStyle(segment).wordSpacing) || 0;
                line.gap = Math.min(line.gap, space + wordSpacing);
              }
              lines.set(top, line);
            }
            const tops = [...lines.keys()].sort((a, b) => a - b);
            let topStep = 0;
            for (let i = 1; i < tops.length; i++) {
              topStep = Math.max(topStep, tops[i]! - tops[i - 1]!);
            }
            const runEnds = [...lines.values()]
              .filter(
                (line) =>
                  /^[\u1680\u2000-\u200A\u205F\u3000]+$/u.test(line.last) &&
                  line.left > box.left + markerWidth * 0.8,
              )
              .map((line) => ({
                gapRatio: line.gap === Infinity ? 1 : line.gap / space,
                endGap: box.right - line.right,
              }));
            return { paragraph: p.id, width: w, topStep, runEnds };
          },
        );
      }, width)),
    );
  }

  const texts = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("#float-fixed-space-host p")].map((p) => ({
      id: p.id,
      text: p.textContent ?? "",
      enhanced: p.hasAttribute("data-justif"),
    })),
  );
  for (const { id, text, enhanced } of texts) {
    expect(enhanced, `${id} is enhanced`).toBe(true);
    // The run and the space hung with it are source text, not spacing:
    // hanging them must not consume either.
    expect(text, `${id} keeps its separator run`).toContain(
      id.endsWith("spaced") ? "Wide \u2003\u2003\u2003" : "Wide\u2003\u2003\u2003",
    );
  }

  for (const shape of Object.keys(sources)) {
    const paragraph = `float-fixed-space-${shape}`;
    const own = measured.filter((entry) => entry.paragraph === paragraph);
    for (const entry of own) {
      expect
        .soft(entry.topStep, `${shape} at ${entry.width}px sets every line beside the float`)
        .toBeLessThan(LINE_HEIGHT_PX * 1.5);
      for (const line of entry.runEnds) {
        expect
          .soft(line.gapRatio, `${shape} at ${entry.width}px keeps its word spaces`)
          .toBeGreaterThan(0.5);
        expect
          .soft(line.endGap, `${shape} at ${entry.width}px fills the measure`)
          .toBeLessThan(2);
        expect
          .soft(line.endGap, `${shape} at ${entry.width}px stays inside the measure`)
          .toBeGreaterThan(-2);
      }
    }
    // Checked last so the diagnostics above are reported too: without a line
    // that ends at the run while beside the float, they would all pass on a
    // build that simply drops such lines under it.
    expect(
      own.reduce((sum, entry) => sum + entry.runEnds.length, 0),
      `${shape} ends a line at the run beside the float`,
    ).toBeGreaterThan(0);
  }
});

test("a parked line beside a float still fits beside it", async ({ page }) => {
  // A paragraph the viewport observers call far parks its corrections: after
  // a resize its lines keep the model's drift in their ink until the reader
  // scrolls them in. Beside a float that is the state that matters, because
  // the fit test reads the line's advance and NOT the negative end margin
  // the wrap-safety pad lives in — so a few hundredths of a pixel used to
  // put a whole line under the float and leave a float-sized hole in the
  // text. The pad is shed from the closing box's advance instead, and a hang
  // too big for that box to shed is paid for in spacing. Nothing here is
  // scrolled into view: that is the point.
  // Not covered here: a line whose trailing punctuation hangs FAR (a comma
  // and a close quote together ask for more than the closing cluster's whole
  // advance). Chromium fits such a line beside a float by where its glyphs
  // PAINT, and a hang paints outside the box by definition, so no shed
  // represents it there — the line still drops while parked, as it did
  // before this test existed. Its corrected geometry is fine in all three
  // engines, which is why the sweep above this one covers it.
  const sources = {
    plain:
      "an all too common one at that. Wide gaps and rivers of " +
      "whitespace certainly do not honor content and more words here to fill.",
    hyphenated:
      "an all too common one at that. Wide gaps and extraordinary rivers of " +
      "whitespace certainly do not honor complicated content and more here.",
    // A trailing fixed-separator run hangs whole boxes, several of them.
    separators:
      "an all too common one at that. Wide    gaps and rivers of " +
      "whitespace certainly do not honor content and more words here to fill.",
  };
  /** The fixture paragraphs' own line box: 20px × 1.35. */
  const LINE_HEIGHT_PX = 27;
  await page.evaluate((texts) => {
    const host = document.createElement("div");
    host.id = "parked-float-host";
    for (const [id, text] of Object.entries(texts)) {
      const p = document.createElement("p");
      p.id = `parked-float-${id}`;
      p.style.cssText = "font:20px/1.35 Georgia,serif;text-align:justify;margin:0 0 24px";
      const marker = document.createElement("span");
      marker.className = "marker";
      marker.style.cssText =
        "float:left;width:80px;height:80px;margin-right:8px;background:#ddd";
      p.append(marker, document.createTextNode(text));
      host.append(p);
    }
    document.body.append(host);
  }, sources);

  await enhance(page, { hyphenate: true }, "#parked-float-host p");

  // Widths chosen from a 205–300px sweep of all three engines: each one
  // dropped a line under the float on the build before this test, and the
  // set spans all three shapes and all three engines. Sub-pixel drift moves
  // the exact offenders between platforms, so the sweep's whole span is
  // sampled rather than one knife edge.
  const measured: Array<{ paragraph: string; width: number; topStep: number }> = [];
  for (const width of [221, 227, 229, 232, 243, 262, 281, 289, 294, 300]) {
    await page.evaluate((w) => {
      document.getElementById("parked-float-host")!.style.width = `${w}px`;
      // Back to the top: these paragraphs sit below every other fixture
      // block, so this is what leaves their corrections parked.
      window.scrollTo(0, 0);
    }, width);
    await waitForQuiescence(page, "#parked-float-host");
    measured.push(
      ...(await page.evaluate((w) => {
        return [...document.querySelectorAll<HTMLElement>("#parked-float-host p")].map((p) => {
          const tops = new Set<number>();
          for (const segment of p.querySelectorAll<HTMLElement>(".justif-seg")) {
            tops.add(Math.round(segment.getBoundingClientRect().top));
          }
          const sorted = [...tops].sort((a, b) => a - b);
          let topStep = 0;
          for (let i = 1; i < sorted.length; i++) {
            topStep = Math.max(topStep, sorted[i]! - sorted[i - 1]!);
          }
          return { paragraph: p.id, width: w, topStep };
        });
      }, width)),
    );
  }

  for (const entry of measured) {
    expect
      .soft(
        entry.topStep,
        `${entry.paragraph} at ${entry.width}px sets every line beside the float while parked`,
      )
      .toBeLessThan(LINE_HEIGHT_PX * 1.5);
  }
  // The paragraphs must actually have been parked: a correction that ran
  // would rescue these lines and the assertions above would prove nothing.
  const parked = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("#parked-float-host p")].every(
      (p) => p.getBoundingClientRect().top > window.innerHeight,
    ),
  );
  expect(parked, "the paragraphs stayed below the viewport").toBe(true);
});
