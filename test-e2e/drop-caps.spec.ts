import { expect, test } from "@playwright/test";
import { openFixture, waitForQuiescence } from "./helpers/fixture.js";

/**
 * Drop caps: floated `::first-letter` initials, the lines beside them that the
 * float narrows, and the first-letter shapes justif declines.
 */

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

test("floated ::first-letter drop caps use the remaining width on every intruded line", async ({
  page,
}) => {
  const original = await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = `
      #dropcap-fixture,
      #dropcap-control,
      #dropcap-punctuation {
        width: 356px;
        margin: 0;
        font: 17.6px/24.3px Georgia, serif;
        text-align: justify;
      }
      #dropcap-fixture::first-letter,
      #dropcap-punctuation::first-letter {
        float: left;
        padding-right: 6px;
        font-size: 70px;
        line-height: 0.8;
      }
    `;
    document.head.append(style);

    const p = document.createElement("p");
    p.id = "dropcap-fixture";
    p.textContent =
      "Among the numerous advantages promised by a well constructed Union, " +
      "none deserves to be more accurately developed than its tendency to " +
      "break and control the violence of faction.";
    const control = document.createElement("p");
    control.id = "dropcap-control";
    control.textContent = p.textContent;
    const punctuation = document.createElement("p");
    punctuation.id = "dropcap-punctuation";
    punctuation.textContent =
      "Among the numerous advantages promised by a well constructed Union, " +
      "extraordinarily careful setting keeps punctuation in the margin.";
    const text = p.textContent;
    const punctuationText = punctuation.firstChild as Text;
    const commaAt = punctuationText.data.indexOf("Union,") + "Union".length;
    const nativeBeforeComma = document.createRange();
    nativeBeforeComma.setStart(punctuationText, commaAt - 1);
    nativeBeforeComma.setEnd(punctuationText, commaAt);
    const nativeComma = document.createRange();
    nativeComma.setStart(punctuationText, commaAt);
    nativeComma.setEnd(punctuationText, commaAt + 1);
    const nativeCommaGap =
      nativeComma.getBoundingClientRect().left - nativeBeforeComma.getBoundingClientRect().right;
    document.getElementById("host")!.replaceChildren(p, control, punctuation);
    const before = [p.outerHTML, control.outerHTML, punctuation.outerHTML];
    const box = p.getBoundingClientRect();
    const range = document.createRange();
    range.setStart(p.firstChild!, 1);
    range.setEnd(p.firstChild!, p.firstChild!.textContent!.length);
    const nativeLines: Array<{ top: number; left: number }> = [];
    for (const rect of range.getClientRects()) {
      let line = nativeLines.find((candidate) => Math.abs(candidate.top - rect.top) < 10);
      if (line === undefined) {
        line = { top: rect.top, left: rect.left };
        nativeLines.push(line);
      } else {
        line.left = Math.min(line.left, rect.left);
      }
    }
    nativeLines.sort((a, b) => a.top - b.top);
    let nativeIntruded = 0;
    for (const line of nativeLines) {
      if (line.left > box.left + 40) nativeIntruded++;
      else break;
    }
    window.__justif.controller = window.__justif.justify([p, control, punctuation], {
      onSkip: (_paragraph: HTMLElement, reason: string) => {
        p.dataset.skipReason = reason;
      },
    });
    return { html: before, text, nativeIntruded, nativeCommaGap };
  });
  await page.evaluate(() => window.__justif.controller!.ready);
  await waitForQuiescence(page, "#dropcap-fixture");

  const result = await page.evaluate(() => {
    const p = document.getElementById("dropcap-fixture")!;
    const control = document.getElementById("dropcap-control")!;
    const punctuation = document.getElementById("dropcap-punctuation")!;
    const box = p.getBoundingClientRect();
    const controlBox = control.getBoundingClientRect();
    const lines = [...p.querySelectorAll<HTMLElement>(":scope > .justif-seg")].map((segment) => {
      const rect = segment.getBoundingClientRect();
      return { left: rect.left, right: rect.right, text: segment.textContent };
    });
    const commaAt = punctuation.textContent!.indexOf("Union,") + "Union".length;
    const textNodes: Text[] = [];
    const walker = document.createTreeWalker(punctuation, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      textNodes.push(node as Text);
    }
    const pointAt = (offset: number): { node: Text; offset: number } => {
      let seen = 0;
      for (const node of textNodes) {
        if (offset <= seen + node.data.length) return { node, offset: offset - seen };
        seen += node.data.length;
      }
      const node = textNodes[textNodes.length - 1]!;
      return { node, offset: node.data.length };
    };
    const beforeStart = pointAt(commaAt - 1);
    const commaStart = pointAt(commaAt);
    const commaEnd = pointAt(commaAt + 1);
    const beforeComma = document.createRange();
    beforeComma.setStart(beforeStart.node, beforeStart.offset);
    beforeComma.setEnd(commaStart.node, commaStart.offset);
    const comma = document.createRange();
    comma.setStart(commaStart.node, commaStart.offset);
    comma.setEnd(commaEnd.node, commaEnd.offset);
    const beforeCommaRect = beforeComma.getBoundingClientRect();
    const commaRect = comma.getBoundingClientRect();
    const hangingEnd =
      [...punctuation.querySelectorAll<HTMLElement>(".justif-hanging-end")].find(
        (el) => el.textContent === ",",
      ) ?? null;
    const physicalHang =
      hangingEnd === null
        ? 0
        : (parseFloat(getComputedStyle(hangingEnd.parentElement!).letterSpacing) || 0) -
          (parseFloat(getComputedStyle(hangingEnd).letterSpacing) || 0);
    return {
      enhanced: p.hasAttribute("data-justif"),
      skipReason: p.dataset.skipReason,
      text: p.textContent,
      floatedText: p.querySelector(".justif-float-source")?.textContent,
      hangingCommaRight: commaRect.right + physicalHang,
      commaGap: commaRect.left - beforeCommaRect.right,
      physicalHang,
      punctuationRight: punctuation.getBoundingClientRect().right,
      left: box.left,
      right: box.right,
      lines,
      control: {
        right: controlBox.right,
        lines: [...control.querySelectorAll<HTMLElement>(":scope > .justif-seg")].map(
          (segment) => ({
            right: segment.getBoundingClientRect().right,
            text: segment.textContent,
            allowance: Math.max(0, -(parseFloat(segment.style.marginInlineEnd) || 0)),
          }),
        ),
      },
    };
  });

  expect(result.enhanced).toBe(true);
  expect(result.skipReason).toBeUndefined();
  expect(result.text).toBe(original.text);
  // The floated source stays outside the nowrap measurement span and is a
  // real float, avoiding engine-specific ::first-letter line-box behavior.
  expect(result.floatedText).toBe("A");
  expect(result.physicalHang).toBeGreaterThan(0.5);
  expect(result.hangingCommaRight).toBeGreaterThan(result.punctuationRight + 0.5);
  // Splitting the final grapheme into its own CSS spacing unit can change a
  // sub-pixel boundary rect, but must not introduce a visible hanging gap.
  expect(Math.abs(result.commaGap - original.nativeCommaGap)).toBeLessThan(1.1);
  expect(result.lines.length).toBeGreaterThan(3);
  // Engines differ in the exact first-letter line box (Firefox overlaps two
  // lines here; Chromium/WebKit overlap three). Every line the native float
  // intrudes must stay beside it and set flush to the ordinary right edge.
  expect(original.nativeIntruded).toBeGreaterThanOrEqual(2);
  for (const [i, line] of result.lines.slice(0, original.nativeIntruded).entries()) {
    expect
      .soft(line.left, `intruded line ${i + 1} starts beside the float`)
      .toBeGreaterThan(result.left + 40);
    expect
      .soft(line.right, `intruded line ${i + 1} does not overflow`)
      .toBeLessThanOrEqual(result.right + 0.5);
    expect
      .soft(result.right - line.right, `intruded line ${i + 1} remains justified`)
      .toBeLessThan(2);
  }
  expect(result.lines[original.nativeIntruded]!.left).toBeLessThan(result.left + 1);
  for (const line of result.control.lines.slice(0, -1)) {
    const expectedRight = result.control.right + line.allowance;
    expect
      .soft(line.right - expectedRight, `control line "${line.text}" has no false overflow`)
      .toBeLessThanOrEqual(0.75);
    expect
      .soft(expectedRight - line.right, `control line "${line.text}" remains set flush`)
      .toBeLessThanOrEqual(0.75);
  }

  await page.evaluate(() => {
    document.getElementById("dropcap-fixture")!.style.width = "300px";
  });
  await waitForQuiescence(page, "#dropcap-fixture");
  const resized = await page.evaluate(() => {
    const p = document.getElementById("dropcap-fixture")!;
    const box = p.getBoundingClientRect();
    return {
      left: box.left,
      right: box.right,
      lines: [...p.querySelectorAll<HTMLElement>(":scope > .justif-seg")].map((segment) => {
        const rect = segment.getBoundingClientRect();
        return { left: rect.left, right: rect.right };
      }),
    };
  });
  for (const [i, line] of resized.lines.slice(0, original.nativeIntruded).entries()) {
    expect
      .soft(line.left, `resized intruded line ${i + 1} starts beside the float`)
      .toBeGreaterThan(resized.left + 40);
    expect
      .soft(line.right, `resized intruded line ${i + 1} does not overflow`)
      .toBeLessThanOrEqual(resized.right + 0.5);
  }
  expect(resized.lines[original.nativeIntruded]!.left).toBeLessThan(resized.left + 1);

  const restored = await page.evaluate(() => {
    document.getElementById("dropcap-fixture")!.style.width = "";
    window.__justif.controller!.destroy();
    return [
      document.getElementById("dropcap-fixture")!.outerHTML,
      document.getElementById("dropcap-control")!.outerHTML,
      document.getElementById("dropcap-punctuation")!.outerHTML,
    ];
  });
  expect(restored).toEqual(original.html);
});

test("a line-end glyph hung beside a float keeps its kern with the glyph before it", async ({
  page,
}) => {
  // Beside a float the closing cluster's hang comes out of its own letter
  // advance, which puts it in a span of its own — a shaping boundary that
  // drops the pair kern between it and the glyph before it unless the writer
  // puts that kern back. Junicode kerns period + right double quote by
  // −94/1000 em, so every line ending here has ~2.3px riding on it, and the
  // text ends every word with that pair so the break the engine picks cannot
  // avoid it.
  const original = await page.evaluate(async () => {
    await document.fonts.load('24px "Junicode"');
    const style = document.createElement("style");
    style.textContent = `
      /* Outweigh the fixture's own '#host p' font declarations. */
      #host p#kern-hang,
      #host p#kern-native {
        width: 300px;
        margin: 0;
        font: 24px/1.3 "Junicode";
        text-align: justify;
      }
      #host p#kern-hang::first-letter {
        float: left;
        padding-right: 6px;
        font-size: 76px;
        line-height: 0.8;
      }
    `;
    document.head.append(style);
    const text = ("Rooms.” ".repeat(12) + "Rooms.”").trim();
    const p = document.createElement("p");
    p.id = "kern-hang";
    p.textContent = text;
    const native = document.createElement("p");
    native.id = "kern-native";
    native.textContent = text;
    document.getElementById("host")!.replaceChildren(p, native);

    // Where the browser paints the quote relative to the stop it follows,
    // with the pair in one shaping run: the offset justif must reproduce.
    const source = native.firstChild as Text;
    const stopAt = source.data.indexOf(".”");
    const offsetOf = (node: Text, at: number): number => {
      const stop = document.createRange();
      stop.setStart(node, at);
      stop.setEnd(node, at + 1);
      const quote = document.createRange();
      quote.setStart(node, at + 1);
      quote.setEnd(node, at + 2);
      return quote.getBoundingClientRect().left - stop.getBoundingClientRect().left;
    };
    const nativeOffset = offsetOf(source, stopAt);
    // The same offset from the shaper directly: the stop's advance with the
    // pair kern applied. Exact in every engine, which the rects above are not
    // — WebKit rounds an unstyled paragraph's range rects to whole pixels.
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = getComputedStyle(native).font;
    const nativeKern =
      ctx.measureText(".”").width - ctx.measureText(".").width - ctx.measureText("”").width;
    // Tracking and expansion would scale the pair by a per-line percentage
    // and blur the comparison; the kern is what this test is about.
    window.__justif.controller = window.__justif.justify([p], {
      expansion: false,
      tracking: false,
    });
    return { text, nativeOffset, nativeKern };
  });
  await page.evaluate(() => window.__justif.controller!.ready);
  await waitForQuiescence(page, "#kern-hang");

  const result = await page.evaluate(() => {
    const p = document.getElementById("kern-hang")!;
    const carriers = [...p.querySelectorAll<HTMLElement>(".justif-hanging-end")];
    return {
      text: p.textContent,
      offsets: carriers.map((carrier) => {
        const stop = document.createRange();
        // The carrier holds the quote; the stop is the last character of the
        // text node the writer left in front of it.
        const prev = carrier.previousSibling as Text;
        stop.setStart(prev, prev.data.length - 1);
        stop.setEnd(prev, prev.data.length);
        const quote = document.createRange();
        quote.selectNodeContents(carrier);
        return {
          carrier: carrier.textContent,
          stop: prev.data.slice(-1),
          offset: quote.getBoundingClientRect().left - stop.getBoundingClientRect().left,
          kerning: getComputedStyle(carrier).fontKerning,
          margin: parseFloat(carrier.style.marginInlineStart) || 0,
        };
      }),
    };
  });

  expect(result.text).toBe(original.text);
  // Every intruded line ends in the pair, and the drop cap intrudes on at
  // least two of them in every engine.
  expect(result.offsets.length).toBeGreaterThanOrEqual(2);
  for (const [i, seen] of result.offsets.entries()) {
    expect.soft(seen.carrier, `carrier ${i + 1} is the quote`).toBe("”");
    expect.soft(seen.stop, `carrier ${i + 1} follows the stop`).toBe(".");
    // The compensation is only sound because the boundary drops the kern in
    // every engine, which is what the carrier's own font-kerning guarantees.
    expect.soft(seen.kerning, `carrier ${i + 1} shapes without pair kerning`).toBe("none");
    expect
      .soft(
        Math.abs(seen.margin - original.nativeKern),
        `carrier ${i + 1} carries the pair's own kern (${seen.margin} vs ${original.nativeKern})`,
      )
      .toBeLessThan(0.06);
    // And lands where the browser paints it. Loose enough for WebKit's
    // whole-pixel native rects; the uncompensated carrier sits ~2.3px out.
    expect
      .soft(
        Math.abs(seen.offset - original.nativeOffset),
        `carrier ${i + 1} sits where the browser puts it (${seen.offset} vs ${original.nativeOffset})`,
      )
      .toBeLessThan(1);
  }

  const restored = await page.evaluate(() => {
    window.__justif.controller!.destroy();
    return document.getElementById("kern-hang")!.textContent;
  });
  expect(restored).toBe(original.text);
});

test("a drop cap wider than its column stays native and recovers after resize", async ({
  page,
}) => {
  const originalText = await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = `
      #dropcap-squeezed {
        width: 40px;
        margin: 0;
        font: 17.6px/24.3px Georgia, serif;
        text-align: justify;
      }
      #dropcap-squeezed::first-letter {
        float: left;
        padding-right: 6px;
        font-size: 70px;
        line-height: 0.8;
      }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "dropcap-squeezed";
    p.textContent =
      "Among the numerous advantages promised by a well constructed Union, " +
      "none deserves to be more accurately developed.";
    document.getElementById("host")!.replaceChildren(p);
    window.__justif.controller = window.__justif.justify(p);
    return p.textContent;
  });
  await page.evaluate(() => window.__justif.controller!.ready);

  expect(await page.locator("#dropcap-squeezed[data-justif]").count()).toBe(0);
  expect(await page.locator("#dropcap-squeezed .justif-seg").count()).toBe(0);

  await page.evaluate(() => {
    document.getElementById("dropcap-squeezed")!.style.width = "356px";
  });
  await page.waitForFunction(() =>
    document.getElementById("dropcap-squeezed")!.hasAttribute("data-justif"),
  );
  await waitForQuiescence(page, "#dropcap-squeezed");
  expect(await page.locator("#dropcap-squeezed .justif-float-source").textContent()).toBe("A");
  expect(await page.locator("#dropcap-squeezed .justif-seg").count()).toBeGreaterThan(0);

  await page.evaluate(() => {
    document.getElementById("dropcap-squeezed")!.style.width = "40px";
  });
  await page.waitForFunction(
    () => !document.getElementById("dropcap-squeezed")!.hasAttribute("data-justif"),
  );
  const restored = await page.evaluate(() => {
    const p = document.getElementById("dropcap-squeezed")!;
    const result = {
      text: p.textContent,
      segments: p.querySelectorAll(".justif-seg, .justif-float-source").length,
    };
    window.__justif.controller!.destroy();
    return result;
  });
  expect(restored).toEqual({ text: originalText, segments: 0 });
});

test("drop-cap paragraphs with CSS hyphens: auto wrap beside the float", async ({ page }) => {
  // Chromium's beside-float fit test stops hanging the trailing break
  // space under `hyphens: auto`, pushing every intruded line below the
  // float. The enhancement neutralizes the property (inert in the
  // enhanced DOM anyway), so both paragraphs must render identically.
  const original = await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = `
      #dropcap-hyphens-auto,
      #dropcap-hyphens-control {
        width: 367px;
        margin: 0;
        font: 18.66px/25.75px Georgia, serif;
        text-align: justify;
      }
      #dropcap-hyphens-auto {
        hyphens: auto;
        -webkit-hyphens: auto;
      }
      #dropcap-hyphens-auto::first-letter,
      #dropcap-hyphens-control::first-letter {
        float: left;
        font-size: 3.85em;
        line-height: 0.74;
        margin: 0.03em 0.08em 0 0;
      }
    `;
    document.head.append(style);
    const text =
      "Among the numerous advantages promised by a well constructed Union, " +
      "none deserves to be more accurately developed than its tendency to " +
      "break and control the violence of faction.";
    const auto = document.createElement("p");
    auto.id = "dropcap-hyphens-auto";
    auto.lang = "en";
    auto.textContent = text;
    const control = document.createElement("p");
    control.id = "dropcap-hyphens-control";
    control.textContent = text;
    document.getElementById("host")!.replaceChildren(auto, control);
    const html = [auto.outerHTML, control.outerHTML];
    window.__justif.controller = window.__justif.justify([auto, control]);
    return html;
  });
  await page.evaluate(() => window.__justif.controller!.ready);
  await waitForQuiescence(page);

  const result = await page.evaluate(() => {
    // Segment/hyphen rects only: the floated source glyph's tall rect
    // would otherwise cluster as its own visual line.
    const read = (id: string) => {
      const p = document.getElementById(id)!;
      const box = p.getBoundingClientRect();
      const lines: Array<{ top: number; left: number; right: number }> = [];
      for (const el of p.querySelectorAll(".justif-seg, .justif-hyphen")) {
        const r = el.getBoundingClientRect();
        if (r.width <= 0) continue;
        const line = lines.find((candidate) => Math.abs(candidate.top - r.top) < 6);
        if (line === undefined) lines.push({ top: r.top, left: r.left, right: r.right });
        else {
          line.left = Math.min(line.left, r.left);
          line.right = Math.max(line.right, r.right);
        }
      }
      lines.sort((a, b) => a.top - b.top);
      return {
        enhanced: p.hasAttribute("data-justif"),
        right: box.right,
        lines: lines.map((l) => ({ left: l.left - box.left, right: l.right })),
      };
    };
    return {
      auto: read("dropcap-hyphens-auto"),
      control: read("dropcap-hyphens-control"),
    };
  });
  expect(result.auto.enhanced).toBe(true);
  expect(result.control.enhanced).toBe(true);
  const intrudedOf = (lines: Array<{ left: number }>): number => {
    let n = 0;
    for (const line of lines) {
      if (line.left > 40) n++;
      else break;
    }
    return n;
  };
  const controlIntruded = intrudedOf(result.control.lines);
  expect(controlIntruded).toBeGreaterThanOrEqual(2);
  // The hyphens: auto paragraph wraps the float exactly like the control.
  expect(intrudedOf(result.auto.lines)).toBe(controlIntruded);
  expect(result.auto.lines.length).toBe(result.control.lines.length);
  for (const [i, line] of result.auto.lines.entries()) {
    expect
      .soft(line.left, `line ${i + 1} starts where the control's does`)
      .toBeCloseTo(result.control.lines[i]!.left, 0);
  }
  for (const [i, line] of result.auto.lines.slice(0, controlIntruded).entries()) {
    expect
      .soft(line.right, `intruded line ${i + 1} does not overflow`)
      .toBeLessThanOrEqual(result.auto.right + 0.5);
    expect
      .soft(result.auto.right - line.right, `intruded line ${i + 1} remains justified`)
      .toBeLessThan(2);
  }

  const restored = await page.evaluate(() => {
    window.__justif.controller!.destroy();
    return [
      document.getElementById("dropcap-hyphens-auto")!.outerHTML,
      document.getElementById("dropcap-hyphens-control")!.outerHTML,
    ];
  });
  expect(restored).toEqual(original);
});

test("a line that hyphenates at the float boundary stays beside the drop cap", async ({ page }) => {
  // Engines judge a line's fit beside a float from its raw typographic
  // width, ignoring end margins — an inserted hyphen's optical hang must
  // be physically removed from the pseudo-hyphen's advance, or the whole
  // hyphen-ended line drops below the float at its narrow measure.
  const original = await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = `
      #dropcap-hyphenated {
        width: 367px;
        margin: 0;
        font: 18.66px/25.75px Georgia, serif;
        text-align: justify;
        hyphens: manual;
      }
      #dropcap-hyphenated::first-letter {
        float: left;
        font-size: 3.85em;
        line-height: 0.74;
        margin: 0.03em 0.08em 0 0;
      }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "dropcap-hyphenated";
    p.textContent =
      "When the people of America reflect that they are now called upon to " +
      "decide a question, which, in its consequences, must prove one of the " +
      "most important that ever engaged their attention, the propriety of " +
      "their taking a very comprehensive, as well as a very serious, view " +
      "of it, will be evident.";
    document.getElementById("host")!.replaceChildren(p);
    const html = p.outerHTML;
    const box = p.getBoundingClientRect();
    const range = document.createRange();
    range.setStart(p.firstChild!, 1);
    range.setEnd(p.firstChild!, p.firstChild!.textContent!.length);
    const nativeLines: Array<{ top: number; left: number }> = [];
    for (const rect of range.getClientRects()) {
      let line = nativeLines.find((candidate) => Math.abs(candidate.top - rect.top) < 10);
      if (line === undefined) {
        line = { top: rect.top, left: rect.left };
        nativeLines.push(line);
      } else {
        line.left = Math.min(line.left, rect.left);
      }
    }
    nativeLines.sort((a, b) => a.top - b.top);
    let nativeIntruded = 0;
    for (const line of nativeLines) {
      if (line.left > box.left + 40) nativeIntruded++;
      else break;
    }
    window.__justif.controller = window.__justif.justify(p, {
      hyphenate: window.__justif.hyphenateEnUS,
    });
    return { html, nativeIntruded };
  });
  await page.evaluate(() => window.__justif.controller!.ready);
  await waitForQuiescence(page, "#dropcap-hyphenated");

  const result = await page.evaluate(() => {
    const p = document.getElementById("dropcap-hyphenated")!;
    const box = p.getBoundingClientRect();
    // Segment/hyphen rects only: the floated source glyph's tall rect
    // would otherwise cluster as its own visual line.
    const lines: Array<{ top: number; left: number; right: number; hyphenEnded: boolean }> = [];
    for (const el of p.querySelectorAll(".justif-seg, .justif-hyphen")) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0) continue;
      const isHyphen = el.classList.contains("justif-hyphen");
      const line = lines.find((candidate) => Math.abs(candidate.top - r.top) < 6);
      if (line === undefined) {
        lines.push({ top: r.top, left: r.left, right: r.right, hyphenEnded: isHyphen });
      } else {
        line.left = Math.min(line.left, r.left);
        if (r.right > line.right) {
          line.right = r.right;
          line.hyphenEnded = isHyphen;
        }
      }
    }
    lines.sort((a, b) => a.top - b.top);
    return {
      enhanced: p.hasAttribute("data-justif"),
      right: box.right,
      lines: lines.map((l) => ({
        left: l.left - box.left,
        right: l.right,
        hyphenEnded: l.hyphenEnded,
      })),
    };
  });
  expect(result.enhanced).toBe(true);
  expect(original.nativeIntruded).toBeGreaterThanOrEqual(2);
  // The enhanced paragraph may keep one more narrow line than the native
  // rendering showed (the scan takes the float-geometry prediction when it
  // exceeds the observed count) — never fewer, and never all of them.
  let enhancedIntruded = 0;
  for (const line of result.lines) {
    if (line.left > 40) enhancedIntruded++;
    else break;
  }
  expect(enhancedIntruded).toBeGreaterThanOrEqual(original.nativeIntruded);
  expect(enhancedIntruded).toBeLessThan(result.lines.length);
  const intruded = result.lines.slice(0, enhancedIntruded);
  // The scenario must actually exercise the hyphen-at-the-boundary path:
  // with these metrics every engine hyphenates at least one intruded line.
  expect(intruded.some((line) => line.hyphenEnded)).toBe(true);
  for (const [i, line] of intruded.entries()) {
    expect
      .soft(line.right, `intruded line ${i + 1} does not overflow`)
      .toBeLessThanOrEqual(result.right + 0.5);
    expect
      .soft(result.right - line.right, `intruded line ${i + 1} remains justified`)
      .toBeLessThan(2);
  }
  // The first line past the float returns to the full measure.
  expect(result.lines[enhancedIntruded]!.left).toBeLessThan(1);

  const restored = await page.evaluate(() => {
    window.__justif.controller!.destroy();
    return document.getElementById("dropcap-hyphenated")!.outerHTML;
  });
  expect(restored).toBe(original.html);
});

test("multi-run first letters retain each source run's inherited styling", async ({ page }) => {
  const original = await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = `
      #dropcap-styled {
        width: 356px;
        margin: 0;
        font: 17.6px/24.3px Georgia, serif;
        text-align: justify;
      }
      #dropcap-styled::first-letter {
        float: left;
        padding-right: 6px;
        font-size: 70px;
        line-height: 0.8;
      }
      #dropcap-styled .opening { color: rgb(180, 0, 0); font-style: italic; }
      #dropcap-styled .initial { color: rgb(0, 0, 180); font-weight: 700; }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "dropcap-styled";
    p.innerHTML =
      '<span class="opening">“</span><span class="initial">A</span>mong the numerous ' +
      "advantages promised by a well constructed Union, none deserves to be more accurately " +
      "developed than its tendency to break and control the violence of faction.";
    document.getElementById("host")!.replaceChildren(p);
    const before = p.outerHTML;
    window.__justif.controller = window.__justif.justify(p);
    return before;
  });
  await page.evaluate(() => window.__justif.controller!.ready);
  await waitForQuiescence(page, "#dropcap-styled");

  const rendered = await page.evaluate(() => {
    const p = document.getElementById("dropcap-styled")!;
    const fragments = [
      ...p.querySelectorAll<HTMLElement>(".justif-float-source > .justif-float-fragment"),
    ];
    return {
      floatText: p.querySelector(".justif-float-source")?.textContent,
      fragments: fragments.map((fragment) => {
        const style = getComputedStyle(fragment);
        return {
          text: fragment.textContent,
          color: style.color,
          fontStyle: style.fontStyle,
          fontWeight: style.fontWeight,
        };
      }),
    };
  });
  expect(rendered.floatText).toBe("“A");
  expect(rendered.fragments.map((fragment) => fragment.text)).toEqual(["“", "A"]);
  expect(rendered.fragments[0]).toMatchObject({
    color: "rgb(180, 0, 0)",
    fontStyle: "italic",
  });
  expect(rendered.fragments[1]).toMatchObject({
    color: "rgb(0, 0, 180)",
    fontWeight: "700",
  });

  const restored = await page.evaluate(() => {
    window.__justif.controller!.destroy();
    return document.getElementById("dropcap-styled")!.outerHTML;
  });
  expect(restored).toBe(original);
});

test("logical drop-cap floats are modeled and unsafe inline first letters stay native", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      #dropcap-logical,
      #first-letter-inline,
      #first-letter-strong {
        width: 356px;
        margin: 0;
        font: 17.6px/24.3px Georgia, serif;
        text-align: justify;
      }
      #dropcap-logical::first-letter {
        float: inline-start;
        padding-inline-end: 6px;
        font-size: 70px;
        line-height: 0.8;
      }
      #first-letter-inline::first-letter { font-size: 4em; }
    `;
    document.head.append(style);
    const prose =
      "Among the numerous advantages promised by a well constructed Union, " +
      "none deserves to be more accurately developed than its tendency to break and control " +
      "the violence of faction.";
    const logical = document.createElement("p");
    logical.id = "dropcap-logical";
    logical.textContent = prose;
    const inline = document.createElement("p");
    inline.id = "first-letter-inline";
    inline.textContent = prose;
    const strong = document.createElement("p");
    strong.id = "first-letter-strong";
    strong.innerHTML = `<strong>Among</strong>${prose.slice("Among".length)}`;
    document.getElementById("host")!.replaceChildren(logical, inline, strong);
    const skipped = new Map<HTMLElement, string>();
    const controller = window.__justif.justify([logical, inline, strong], {
      onSkip(paragraph: HTMLElement, reason: string) {
        skipped.set(paragraph, reason);
      },
    });
    await controller.ready;
    const paragraphRect = logical.getBoundingClientRect();
    const floatRect = logical
      .querySelector<HTMLElement>(".justif-float-source")!
      .getBoundingClientRect();
    const firstLineRect = logical
      .querySelector<HTMLElement>(":scope > .justif-seg")!
      .getBoundingClientRect();
    const out = {
      logical: {
        enhanced: logical.hasAttribute("data-justif"),
        floatText: logical.querySelector(".justif-float-source")?.textContent,
        floatAtStart: floatRect.left < paragraphRect.left + 1,
        textBesideFloat: firstLineRect.left > floatRect.right - 1,
      },
      inline: {
        enhanced: inline.hasAttribute("data-justif"),
        segments: inline.querySelectorAll(".justif-seg").length,
        reason: skipped.get(inline),
      },
      strong: {
        enhanced: strong.hasAttribute("data-justif"),
        reason: skipped.get(strong),
      },
    };
    controller.destroy();
    return out;
  });
  expect(result.logical).toEqual({
    enhanced: true,
    floatText: "A",
    floatAtStart: true,
    textBesideFloat: true,
  });
  expect(result.inline).toEqual({
    enhanced: false,
    segments: 0,
    reason: "layout-changing non-floated ::first-letter",
  });
  // A source inline's own bold font is represented by an ordinary run;
  // it must not be mistaken for pseudo-only first-letter styling.
  expect(result.strong).toEqual({ enhanced: true, reason: undefined });
});

test("refresh re-reads native drop-cap overlap geometry", async ({ page }) => {
  await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      #dropcap-refresh {
        width: 356px;
        margin: 0;
        font: 17.6px/24.3px Georgia, serif;
        text-align: justify;
      }
      #dropcap-refresh::first-letter {
        float: left;
        padding-right: 6px;
        font-size: 70px;
        line-height: 0.6;
      }
      #dropcap-refresh.tall::first-letter {
        font-size: 130px;
        line-height: 1.2;
      }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "dropcap-refresh";
    p.textContent =
      "Among the numerous advantages promised by a well constructed Union, " +
      "none deserves to be more accurately developed than its tendency to break and control " +
      "the violence of faction. The value of accurate native geometry becomes clearest when " +
      "the drop cap itself changes after the initial enhancement.";
    document.getElementById("host")!.replaceChildren(p);
    window.__justif.controller = window.__justif.justify(p);
    await window.__justif.controller.ready;
  });
  await waitForQuiescence(page, "#dropcap-refresh");

  const intrudedLines = () =>
    page.evaluate(() => {
      const p = document.getElementById("dropcap-refresh")!;
      const left = p.getBoundingClientRect().left;
      let count = 0;
      for (const segment of p.querySelectorAll<HTMLElement>(":scope > .justif-seg")) {
        if (segment.getBoundingClientRect().left <= left + 40) break;
        count++;
      }
      return count;
    });
  const before = await intrudedLines();
  await page.evaluate(() => {
    const p = document.getElementById("dropcap-refresh")!;
    p.classList.add("tall");
    window.__justif.controller!.refresh();
  });
  await waitForQuiescence(page, "#dropcap-refresh");
  const after = await intrudedLines();
  expect(before).toBeGreaterThan(0);
  expect(after).toBeGreaterThan(before);
});
