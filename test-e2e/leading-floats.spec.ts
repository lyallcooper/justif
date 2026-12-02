import { expect, test } from "@playwright/test";
import { openFixture, waitForQuiescence } from "./helpers/fixture.js";

/**
 * Paragraphs that open with a floated element: how the lines beside the float
 * are narrowed, which physical edge each float side excludes, and what happens
 * when the float hides, resizes or stops floating. floats.spec.ts sweeps the
 * same arrangement through widths, transforms and zoom after enhancement.
 */

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

test("one leading floated element is cloned opaquely and narrows overlapping lines", async ({
  page,
}) => {
  const original = await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = `
      #leading-element-float {
        --float-height: 76px;
        width: 356px;
        margin: 0;
        font: 17.6px/24px Georgia, serif;
        text-align: justify;
      }
      #leading-element-float > .marker {
        float: left;
        box-sizing: border-box;
        width: 25%;
        height: var(--float-height);
        margin-right: 8px;
        padding: 4px;
        background: #ddd;
      }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "leading-element-float";
    p.innerHTML = ` \n<!--leading--><span class="marker" id="opaque-marker"><strong>Art&nbsp;</strong><svg width="12" height="12" aria-label="ornament"><circle cx="6" cy="6" r="5"></circle></svg></span>Among the numerous advantages promised by a well constructed Union, none deserves to be more accurately developed than its tendency to break and control the violence of faction. The careful setting of every line makes the relationship visible.`;
    document.getElementById("host")!.replaceChildren(p);
    const source = p.querySelector(".marker")!;
    (window as unknown as { __leadingFloatSource: Element }).__leadingFloatSource = source;
    const html = p.innerHTML;
    const text = p.textContent;
    window.__justif.controller = window.__justif.justify([p], {
      onSkip: (_paragraph: HTMLElement, reason: string) => {
        p.dataset.skipReason = reason;
      },
    });
    return { html, text, sourceWasConnected: source.isConnected };
  });
  await page.evaluate(() => window.__justif.controller!.ready);
  await waitForQuiescence(page, "#leading-element-float");

  const before = await page.evaluate(() => {
    const p = document.getElementById("leading-element-float")!;
    const marker = p.querySelector<HTMLElement>(":scope > .marker")!;
    const box = p.getBoundingClientRect();
    const lines = [...p.querySelectorAll<HTMLElement>(":scope > .justif-seg")].map((el) => {
      const rect = el.getBoundingClientRect();
      return { left: rect.left, right: rect.right };
    });
    return {
      enhanced: p.hasAttribute("data-justif"),
      skipReason: p.dataset.skipReason,
      dropcap: p.hasAttribute("data-justif-dropcap"),
      text: p.textContent,
      firstNodeText: p.firstChild?.nodeValue,
      comment: p.childNodes[1]?.nodeType,
      markerWidth: marker.getBoundingClientRect().width,
      markerHtml: marker.innerHTML,
      left: box.left,
      right: box.right,
      lines,
    };
  });
  expect(original.sourceWasConnected).toBe(false);
  expect(before.skipReason).toBeUndefined();
  expect(before.enhanced).toBe(true);
  expect(before.dropcap).toBe(false);
  expect(before.text).toBe(original.text);
  expect(before.firstNodeText).toBe(" \n");
  expect(before.comment).toBe(8);
  expect(before.markerHtml).toContain("<strong>Art&nbsp;</strong>");
  expect(before.markerHtml).toContain("<svg");
  expect(before.lines.length).toBeGreaterThan(4);
  expect(before.lines[0]!.left).toBeGreaterThan(before.left + before.markerWidth * 0.8);
  expect(before.lines[1]!.left).toBeGreaterThan(before.left + before.markerWidth * 0.8);
  expect(before.lines[4]!.left).toBeLessThan(before.left + 1);
  for (const line of before.lines.slice(0, -1)) {
    expect(line.right).toBeLessThanOrEqual(before.right + 1);
  }
  const copied = await page.evaluate(() => {
    const p = document.getElementById("leading-element-float")!;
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
    return event.clipboardData!.getData("text/plain");
  });
  expect(copied).toContain("Art\u00A0");
  expect(copied).toContain("Among the numerous advantages");

  await page.evaluate(() => {
    const p = document.getElementById("leading-element-float")!;
    p.style.setProperty("--float-height", "124px");
    p.style.width = "300px";
  });
  await waitForQuiescence(page, "#leading-element-float");
  const resized = await page.evaluate(() => {
    const p = document.getElementById("leading-element-float")!;
    const marker = p.querySelector<HTMLElement>(":scope > .marker")!;
    const left = p.getBoundingClientRect().left;
    return {
      markerWidth: marker.getBoundingClientRect().width,
      intruded: [...p.querySelectorAll<HTMLElement>(":scope > .justif-seg")].filter(
        (el) => el.getBoundingClientRect().left > left + 20,
      ).length,
    };
  });
  expect(resized.markerWidth).toBeLessThan(before.markerWidth);
  expect(resized.intruded).toBeGreaterThanOrEqual(5);

  const rescanned = await page.evaluate(() => {
    const p = document.getElementById("leading-element-float")!;
    const source = (window as unknown as { __leadingFloatSource: Element }).__leadingFloatSource;
    source.setAttribute("data-author-state", "updated");
    const changed = window.__justif.controller!.rescan([p]);
    const clonedState = p.querySelector(":scope > .marker")?.getAttribute("data-author-state");
    source.removeAttribute("data-author-state");
    const reverted = window.__justif.controller!.rescan([p]);
    return {
      changed: changed.length,
      clonedState,
      reverted: reverted.length,
    };
  });
  expect(rescanned).toEqual({ changed: 1, clonedState: "updated", reverted: 1 });

  const restored = await page.evaluate(() => {
    const p = document.getElementById("leading-element-float")!;
    window.__justif.controller!.destroy();
    return p.innerHTML;
  });
  expect(restored).toBe(original.html);
});

test("lines stay beside the float as the band moves under them", async ({ page }) => {
  await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = `
      #float-band {
        --float-width: 108px;
        width: 574px;
        margin: 0;
        font: 18.66px/27px Georgia, serif;
        text-align: justify;
      }
      #float-band > .initial {
        float: left;
        width: var(--float-width);
        height: 104px;
        background: #ddd;
      }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "float-band";
    p.innerHTML =
      '<span class="initial"></span>The extraordinarily complicated development of ' +
      "unquestionably international typographical conventions demonstrates considerable " +
      "responsibility throughout contemporary civilization, and the compositor who sets " +
      "them must reckon with the measure before anything else at all. Every line that " +
      "stands beside a floated initial answers to a narrower column than the lines below.";
    document.getElementById("host")!.replaceChildren(p);
    // Resize observation off, so the sweep below moves the band WITHOUT
    // rebuilding the model: what is under test is whether the engine keeps
    // the lines justif already set beside the float there. A live page
    // reaches the same state whenever the band changes ahead of the model —
    // a deferred re-justify, a parked correction, a float that resizes with
    // a webfont — and once a line drops it stays down, since its measured
    // correction then finds a line already the width its narrow band asked
    // for.
    window.__justif.controller = window.__justif.justify([p], { observeResize: false });
  });
  await page.evaluate(() => window.__justif.controller!.ready);
  await waitForQuiescence(page, "#float-band");

  const sweep = await page.evaluate(() => {
    const p = document.getElementById("float-band")!;
    const besideCount = (): number => {
      const left = p.getBoundingClientRect().left;
      return [...p.querySelectorAll<HTMLElement>(":scope > .justif-seg")].filter(
        (el) => el.getBoundingClientRect().left > left + 20,
      ).length;
    };
    const baseline = besideCount();
    const dropped: Array<{ width: number; beside: number }> = [];
    // Only ever WIDENS the band: every line that fit at the justified width
    // must still fit in more room, so any shortfall is the engine refusing
    // one. The range covers slack from the safety pad out past one space
    // advance, where the refusal window sits.
    for (let step = 1; step <= 72; step++) {
      const width = 108 - step / 16;
      p.style.setProperty("--float-width", `${width}px`);
      const beside = besideCount();
      if (beside < baseline) dropped.push({ width, beside });
    }
    p.style.removeProperty("--float-width");
    return { baseline, dropped };
  });

  expect(sweep.baseline).toBeGreaterThanOrEqual(3);
  expect(sweep.dropped).toEqual([]);

  await page.evaluate(() => window.__justif.controller!.destroy());
});

test("a hidden and re-shown leading float keeps its justified rendering", async ({ page }) => {
  await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = `
      #hidden-float-panel { width: 340px; }
      #hidden-float {
        margin: 0;
        font: 17px/24px Georgia, serif;
        text-align: justify;
      }
      #hidden-float > .marker { float: left; width: 76px; height: 72px; margin-right: 8px; }
    `;
    document.head.append(style);
    const panel = document.createElement("div");
    panel.id = "hidden-float-panel";
    const p = document.createElement("p");
    p.id = "hidden-float";
    // No width or height on the <img> itself: its computed values go back to
    // `auto` the moment the panel stops being rendered, which is what the
    // resize notification would otherwise try to measure a float from.
    p.innerHTML = `<img class="marker" alt="" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='76' height='72'%3E%3C/svg%3E">Among the numerous advantages promised by a well constructed Union, none deserves to be more accurately developed than its tendency to break and control the violence of faction. The careful setting of every line makes the relationship visible.`;
    panel.append(p);
    document.getElementById("host")!.replaceChildren(panel);
    window.__justif.controller = window.__justif.justify([p], {
      onSkip: (_paragraph: HTMLElement, reason: string) => {
        p.dataset.skipReason = reason;
      },
    });
  });
  await page.evaluate(() => window.__justif.controller!.ready);
  await waitForQuiescence(page, "#hidden-float");

  const read = () =>
    page.evaluate(() => {
      const p = document.getElementById("hidden-float")!;
      const left = p.getBoundingClientRect().left;
      return {
        enhanced: p.hasAttribute("data-justif"),
        skipReason: p.dataset.skipReason,
        segments: p.querySelectorAll(":scope > .justif-seg").length,
        intruded: [...p.querySelectorAll<HTMLElement>(":scope > .justif-seg")].filter(
          (el) => el.getBoundingClientRect().left > left + 20,
        ).length,
      };
    });

  const before = await read();
  expect(before.skipReason).toBeUndefined();
  expect(before.enhanced).toBe(true);
  expect(before.segments).toBeGreaterThan(4);
  expect(before.intruded).toBeGreaterThanOrEqual(2);

  // Hiding an ancestor gives the float no box at all: the observer must sit
  // that notification out rather than tear the enhancement down, or showing
  // the panel again would leave the paragraph natively rendered for good
  // (the recovery notification carries the geometry already on record, so
  // nothing would re-queue it).
  await page.evaluate(async () => {
    document.getElementById("hidden-float-panel")!.style.display = "none";
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
    await new Promise((r) => setTimeout(r, 120));
    document.getElementById("hidden-float-panel")!.style.display = "";
  });
  await waitForQuiescence(page, "#hidden-float");

  const after = await read();
  expect(after.skipReason).toBeUndefined();
  expect(after.enhanced).toBe(true);
  expect(after.segments).toBe(before.segments);
  expect(after.intruded).toBe(before.intruded);
});

test("right and logical leading floats exclude the correct physical edge", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      .sided-element-float { width: 340px; margin: 0; font: 17px/24px Georgia, serif; text-align: justify; }
      .sided-element-float > .marker { box-sizing: border-box; width: 72px; height: 68px; padding: 4px; }
      #right-element-float > .marker { float: right; margin-left: 7px; }
      #logical-element-float > .marker { float: inline-end; margin-inline-start: 7px; }
    `;
    document.head.append(style);
    const right = document.createElement("p");
    right.id = "right-element-float";
    right.className = "sided-element-float";
    right.innerHTML = `<span class="marker">R</span>Among the numerous advantages promised by careful typography, none deserves more attention than consistent spacing across every line of prose. A longer passage also proves that ordinary full-width lines resume beneath the floated ornament without retaining its exclusion.`;
    const logical = document.createElement("p");
    logical.id = "logical-element-float";
    logical.className = "sided-element-float";
    logical.dir = "rtl";
    logical.innerHTML = `<span class="marker">ز</span>في قديم الزمان كانت الكلمات المرتبة بعناية تتدفق حول الحرف المزخرف وتحافظ على مسافات متوازنة في كل سطر من الفقرة العربية الطويلة. وكانت الحكاية تستمر بكلمات واضحة موزعة بهدوء حتى نهاية الفقرة. ثم عادت الشخصيات إلى الطريق القديم وهي تتحدث عن جمال الحروف وانتظام السطور في الكتاب. وظلت القصة تتقدم على مهل حتى اكتملت الصفحة الأخيرة.`;
    document.getElementById("host")!.replaceChildren(right, logical);
    const ctl = window.__justif.justify([right, logical]);
    await ctl.ready;
    const geometry = (p: HTMLElement) => {
      const box = p.getBoundingClientRect();
      const float = p.querySelector<HTMLElement>(":scope > .marker")!.getBoundingClientRect();
      const lines = [...p.querySelectorAll<HTMLElement>(":scope > .justif-seg")].map((el) => {
        const rect = el.getBoundingClientRect();
        return { left: rect.left, right: rect.right };
      });
      return {
        enhanced: p.hasAttribute("data-justif"),
        box: { left: box.left, right: box.right },
        float: { left: float.left, width: float.width },
        lines,
      };
    };
    const output = { right: geometry(right), logical: geometry(logical) };
    ctl.destroy();
    return output;
  });
  expect(result.right.enhanced).toBe(true);
  expect(result.right.lines[0]!.right).toBeLessThan(
    result.right.box.right - result.right.float.width * 0.8,
  );
  expect(
    result.right.lines.slice(3, -1).some((line) => line.right > result.right.box.right - 1),
  ).toBe(true);
  expect(result.logical.enhanced).toBe(true);
  expect(result.logical.float.left).toBeLessThan(result.logical.box.left + 1);
  expect(result.logical.lines[0]!.left).toBeGreaterThan(
    result.logical.box.left + result.logical.float.width * 0.8,
  );
  expect(result.logical.lines.length).toBeGreaterThan(6);
  expect(
    result.logical.lines.slice(4, -1).some((line) => line.left < result.logical.box.left + 1),
  ).toBe(true);
});

test("a naturally short last line is not counted as right-float overlap", async ({ page }) => {
  // The failing shape: the float's intruded lines run right up to the
  // paragraph's final line, which is naturally short (ragged) at the same
  // edge the float occupies. Its shortfall must read as "last line", not as
  // float overlap, or the last line is set to the narrowed measure and
  // gains a spurious wrap.
  const result = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      #ragged-after-float { width: 340px; margin: 0; font: 17px/24px Georgia, serif; text-align: justify; }
      #ragged-after-float > .marker { float: right; width: 200px; height: 40px; margin: 0; }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "ragged-after-float";
    p.innerHTML =
      '<span class="marker"></span>Tiny words sit by the box and the tale then ends on one line.';
    document.getElementById("host")!.replaceChildren(p);
    const native = window.__justifLines(p);
    const contentLeft = p.getBoundingClientRect().left;
    const ctl = window.__justif.justify([p]);
    await ctl.ready;
    const enhanced = window.__justifLines(p);
    const output = {
      native,
      enhanced,
      contentLeft,
      segments: p.querySelectorAll(":scope > .justif-seg").length,
      enhancedAttr: p.hasAttribute("data-justif"),
    };
    ctl.destroy();
    return output;
  });
  expect(result.enhancedAttr).toBe(true);
  // Shape guards, so metric drift fails loudly instead of skipping the bug
  // path: every native line before the last sets beside the 200px float,
  // and the native last line is ragged by more than half the float width
  // yet wider than the beside-float measure.
  const nativeLast = result.native.lines[result.native.lines.length - 1]!;
  for (const line of result.native.lines.slice(0, -1)) {
    expect(line.right).toBeLessThan(result.native.contentRight - 150);
  }
  expect(result.native.contentRight - nativeLast.right).toBeGreaterThan(100);
  expect(nativeLast.right - result.contentLeft).toBeGreaterThan(150);
  // The breaker sets the same number of lines the native layout had: the
  // last line was measured at the full measure, not squeezed beside a float
  // it never touches. (A phantom narrowed line self-heals visually — the
  // extra segment reflows onto the previous line once the float ends above
  // it — so the segment count is the observable, not the visual line
  // count.)
  expect(result.segments).toBe(result.native.lines.length);
  expect(result.enhanced.lines.length).toBe(result.native.lines.length);
});

test("width changes beside a tall leading float never strand a hole in the text", async ({
  page,
}) => {
  // Regression: during a width drag the engine reflows the PREVIOUS width's
  // segments before justif re-breaks, pushing the ones that no longer fit
  // beside the float under it. A float remeasure that trusted that
  // transitional layout recorded a collapsed intrusion (observed 0 lines,
  // vertical prediction anchored on the displaced first line), and the next
  // patch rendered one narrowed line with a float-sized hole beside the
  // ornament.
  const result = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      #dropcap-resize { margin: 0; font: 17px/24px Georgia, serif; text-align: justify; }
      #dropcap-resize > .cap { float: left; width: 120px; height: 120px; margin: 0 10px 0 0; }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "dropcap-resize";
    p.style.width = "440px";
    p.innerHTML =
      '<span class="cap"></span>Many of us toil away in large git repositories, spending countless seconds every day waiting for git status to return to us its precious information deep from within the bowels of the git tree itself. The tale continues with more prose so the paragraph runs well past the ornament and settles into full measure lines beneath it, line after line, until the story finally ends.';
    document.getElementById("host")!.replaceChildren(p);
    const ctl = window.__justif.justify([p], { hyphenate: window.__justif.hyphenateEnUS });
    await ctl.ready;

    const raf = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const settle = async (frames: number) => {
      for (let i = 0; i < frames; i++) await raf();
    };
    const maxLineGap = () => {
      const range = document.createRange();
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      const tops = new Set<number>();
      for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
        const re = /\S+/g;
        let m;
        while ((m = re.exec(n.nodeValue ?? "")) !== null) {
          range.setStart(n, m.index);
          range.setEnd(n, m.index + m[0].length);
          const r = range.getClientRects()[0];
          if (r !== undefined && r.width > 0) tops.add(Math.round(r.top / 4) * 4);
        }
      }
      const sorted = [...tops].sort((a, b) => a - b);
      let gap = 0;
      for (let i = 1; i < sorted.length; i++) gap = Math.max(gap, sorted[i]! - sorted[i - 1]!);
      return gap;
    };

    const gaps: Array<{ width: number; gap: number }> = [];
    const widths = [
      430, 420, 410, 400, 390, 380, 370, 360, 350, 340, 330, 320, 310, 300, 320, 340, 360, 380, 400,
      420, 440, 300, 440,
    ];
    for (const w of widths) {
      p.style.width = `${w}px`;
      await settle(4);
      const gap = maxLineGap();
      if (gap > 24 * 1.8) gaps.push({ width: w, gap });
    }
    await settle(12);
    const finalGap = maxLineGap();
    const enhanced = p.hasAttribute("data-justif");
    ctl.destroy();
    return { gaps, finalGap, enhanced };
  });
  expect(result.enhanced).toBe(true);
  expect(result.gaps).toEqual([]);
  expect(result.finalGap).toBeLessThan(24 * 1.8);
});

/**
 * The float's OWN size moving, with the paragraph's measure untouched. Nothing
 * else notices this: the paragraph's width observer is silent (its box did not
 * change), and no patch runs, so the post-patch verification never gets a turn
 * either. Only the float's own ResizeObserver can report it — and if it does
 * not, the segments keep the widths they were broken to, no longer fit beside
 * the wider float, and the engine drops the prose below it, leaving a
 * float-sized hole where the first lines should be.
 */
test("a float that resizes under a paragraph re-breaks it", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      #float-grow { margin: 0; width: 440px; font: 17px/24px Georgia, serif; text-align: justify; }
      #float-grow .cap { float: left; width: 80px; height: 96px; margin: 0 10px 0 0; }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "float-grow";
    p.innerHTML =
      '<span class="cap"></span>Many of us toil away in large git repositories, spending countless seconds every day waiting for git status to return to us its precious information deep from within the bowels of the git tree itself. The tale continues with more prose so the paragraph runs well past the ornament and settles into full measure lines beneath it, line after line, until the story finally ends.';
    document.getElementById("host")!.replaceChildren(p);
    const ctl = window.__justif.justify([p], { hyphenate: window.__justif.hyphenateEnUS });
    await ctl.ready;

    const settle = async (frames: number) => {
      for (let i = 0; i < frames; i++) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    };
    /**
     * Where the first rendered line sits relative to the float. Enhancement
     * replaces the paragraph's contents, so the LIVE float is a clone of the
     * authored one — it has to be re-queried, and resized through the
     * stylesheet rather than through the detached original.
     */
    const firstLine = () => {
      const cap = p.querySelector<HTMLElement>(".cap")!.getBoundingClientRect();
      const seg = p.querySelector<HTMLElement>(".justif-seg")!.getBoundingClientRect();
      return {
        floatWidth: Math.round(cap.width),
        // Positive: the line starts at or after the float's right edge, so it
        // sets beside the ornament. Negative: it was pushed under it.
        clearance: Math.round(seg.left - cap.right),
        segWidth: Math.round(seg.width),
      };
    };

    await settle(4);
    const before = firstLine();
    // Only the ornament changes; the paragraph's own box is exactly as it was.
    const paragraphWidth = p.getBoundingClientRect().width;
    style.textContent = style.textContent!.replace("width: 80px", "width: 220px");
    await settle(10);
    const after = firstLine();
    const enhanced = p.hasAttribute("data-justif");
    const widthHeld = p.getBoundingClientRect().width === paragraphWidth;
    ctl.destroy();
    return { before, after, enhanced, widthHeld };
  });

  expect(result.widthHeld).toBe(true);
  expect(result.enhanced).toBe(true);
  expect(result.before.floatWidth).toBe(80);
  expect(result.after.floatWidth).toBe(220);
  // Beside the ornament before, and still beside it after: re-broken to the
  // measure the wider float leaves, not thrown underneath it.
  expect(result.before.clearance).toBeGreaterThanOrEqual(0);
  expect(result.after.clearance).toBeGreaterThanOrEqual(0);
  // And re-broken means genuinely narrower lines, not merely shifted.
  expect(result.after.segWidth).toBeLessThan(result.before.segWidth);
});

/**
 * A responsive breakpoint that stops floating a leading ornament. The float's
 * own observer reports it, but the box it reports is the trap: an element the
 * author has un-floated collapses to nothing exactly like one an ancestor has
 * hidden, and those two need opposite answers — wait for the second, give up
 * on the first. Read as "not rendered just now", the paragraph keeps line
 * widths measured around a float that is no longer there and its text runs
 * past the measure.
 */
test("a leading float that stops being floated hands the paragraph back", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      #unfloat { margin: 0; width: 440px; font: 17px/24px Georgia, serif; text-align: justify; }
      #unfloat .cap { float: left; width: 90px; height: 96px; margin: 0 10px 0 0; }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "unfloat";
    p.innerHTML =
      '<span class="cap"></span>Many of us toil away in large git repositories, spending countless seconds every day waiting for git status to return to us its precious information deep from within the bowels of the git tree itself. The tale continues with more prose so the paragraph runs well past the ornament and settles into full measure lines beneath it, line after line, until the story finally ends.';
    document.getElementById("host")!.replaceChildren(p);
    const skips: string[] = [];
    const ctl = window.__justif.justify([p], {
      hyphenate: window.__justif.hyphenateEnUS,
      onSkip: (_el: HTMLElement, reason: string) => skips.push(reason),
    });
    await ctl.ready;

    const settle = async (frames: number) => {
      for (let i = 0; i < frames; i++) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    };
    /** How far the first rendered line stops short of the content edge. A
     * justified line beside a float still reaches it; one broken around a
     * float that has since gone leaves the float's width standing empty. */
    const firstLineShortfall = () => {
      const seg = p.querySelector<HTMLElement>(".justif-seg");
      if (seg === null) return null;
      return Math.round(p.getBoundingClientRect().right - seg.getBoundingClientRect().right);
    };

    await settle(4);
    const before = { enhanced: p.hasAttribute("data-justif"), shortfall: firstLineShortfall() };
    // The ornament stops being a float, gutter and all — what a breakpoint
    // that drops the drop cap actually writes. Nothing else about the page
    // moves; the paragraph's own measure is untouched.
    style.textContent = style.textContent!.replace(
      "float: left; width: 90px; height: 96px; margin: 0 10px 0 0;",
      "float: none;",
    );
    await settle(20);
    const after = {
      enhanced: p.hasAttribute("data-justif"),
      shortfall: firstLineShortfall(),
      skips: [...skips],
    };
    // A re-read is the documented way back: the float was part of the
    // decision, so rescan() always reconsiders this paragraph.
    ctl.rescan();
    await settle(8);
    const rescanned = p.hasAttribute("data-justif");
    ctl.destroy();
    p.remove();
    style.remove();
    return { before, after, rescanned };
  });

  // Beside the ornament, the first line reaches the measure like any other
  // (a beside-float line keeps a little physical spare, never the ornament's
  // 90px — which is what it would be left standing if the float went
  // unnoticed).
  expect(result.before.enhanced).toBe(true);
  expect(result.before.shortfall!).toBeLessThan(10);
  // Handed back rather than left set around a float that is gone — which
  // would leave the ornament's width standing empty at the end of line one.
  expect(result.after.enhanced).toBe(false);
  expect(result.after.shortfall).toBeNull();
  expect(result.after.skips).toContain("leading floated element is no longer floated");
  // And re-enhanceable once the page has settled into its new shape.
  expect(result.rescanned).toBe(true);
});

test("hang-span segments with edge-trimmed spaces measure without crashing", async ({ page }) => {
  // Regression: a segment that ends in a hanging cluster renders as
  // [text, span.justif-hanging-end, text], but the edge-trim branch of the
  // correction measurement addressed it as a single text node. A paragraph
  // whose breaks produced both features on one segment (fixed-width or
  // no-break space runs make this likely) threw IndexSizeError from
  // measureCorrections, which aborted the whole commit: every paragraph in
  // the batch kept its provisional pads, the beside-float fit compensation
  // never landed, and Chromium pushed the prose out from beside the float.
  const result = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      .has-dropcap { margin: 0 0 2em; width: 480px; font: 17px/1.55 Georgia, serif; text-align: justify; display: flow-root; }
      .has-dropcap .dropcap-group { float: left; text-transform: uppercase; margin: .14em .02em -.17em 0; font-size: 7em; line-height: .85; position: relative; }
      .has-dropcap .smallcaps { font-variant-caps: all-small-caps; }
    `;
    document.head.append(style);
    const make = (id: string, run: string) => {
      const p = document.createElement("p");
      p.id = id;
      p.className = "has-dropcap";
      p.innerHTML =
        '<span class="dropcap-group"><span class="dropcap">M</span></span><span class="smallcaps">any</span> of us have watched justified text fall apart into Wide ' +
        run +
        " gaps between words, rivers running down the page, and lines that never quite settle. The manifesto continues with several more sentences of ordinary prose so that the paragraph wraps well past the ornament and fills the remaining measure with quiet, even lines of text until it finally ends.";
      return p;
    };
    const variants = [
      make("hang-trim-em", "\u2003\u2003\u2003"),
      make("hang-trim-sp", "   "),
      make("hang-trim-nb", "\u00A0\u00A0\u00A0"),
    ];
    document.getElementById("host")!.replaceChildren(...variants);
    let error: string | null = null;
    let ctl: { destroy(): void } | null = null;
    try {
      const c = window.__justif.justify(variants, {
        hyphenate: window.__justif.hyphenateEnUS,
      });
      ctl = c;
      await (c as unknown as { ready: Promise<void> }).ready;
    } catch (thrown) {
      error = String(thrown);
    }
    const report = variants.map((p) => {
      const float = [...p.querySelectorAll(".dropcap-group")]
        .map((el) => el.getBoundingClientRect())
        .reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
      const range = document.createRange();
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      let besideFloat = 0;
      for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
        if ((n.parentElement as HTMLElement).closest(".dropcap-group") !== null) continue;
        const re = /\S+/g;
        let m;
        while ((m = re.exec(n.nodeValue ?? "")) !== null) {
          range.setStart(n, m.index);
          range.setEnd(n, m.index + m[0].length);
          const r = range.getClientRects()[0];
          if (
            r !== undefined &&
            r.width > 0 &&
            r.top < float.bottom - 4 &&
            r.left > float.right - 4
          ) {
            besideFloat++;
          }
        }
      }
      return { id: p.id, enhanced: p.hasAttribute("data-justif"), besideFloat };
    });
    ctl?.destroy();
    return { error, report };
  });
  expect(result.error).toBeNull();
  for (const p of result.report) {
    expect(p.enhanced, p.id).toBe(true);
    // The prose wraps beside the drop cap: many words sit to its right,
    // above its bottom edge.
    expect(p.besideFloat, p.id).toBeGreaterThan(20);
  }
});

test("a width change re-breaks a float paragraph before the frame paints", async ({ page }) => {
  // Regression: width notifications were coalesced through
  // requestAnimationFrame, one frame after the ResizeObserver delivery. The
  // resize frame itself then painted the engine's reflow of the stale
  // nowrap segments — for a float paragraph, prose thrown below the drop
  // cap — before the next frame's patch replaced it. Dragging a window edge
  // showed one such invalid frame per width step. Delivery now happens
  // inside the ResizeObserver callback, after layout and before paint, so
  // the two-frame probe below must never observe an un-re-broken layout.
  const result = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      #dropcap-drag { margin: 0; font: 17px/24px Georgia, serif; text-align: justify; }
      #dropcap-drag > .cap { float: left; width: 120px; height: 120px; margin: 0 10px 0 0; }
    `;
    document.head.append(style);
    const p = document.createElement("p");
    p.id = "dropcap-drag";
    p.style.width = "440px";
    p.innerHTML =
      '<span class="cap"></span>Many of us toil away in large git repositories, spending countless seconds every day waiting for git status to return to us its precious information deep from within the bowels of the git tree itself. The tale continues with more prose so the paragraph runs well past the ornament and settles into full measure lines beneath it, line after line, until the story finally ends.';
    document.getElementById("host")!.replaceChildren(p);
    const ctl = window.__justif.justify([p], { hyphenate: window.__justif.hyphenateEnUS });
    await ctl.ready;

    const raf = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const snapshot = () => {
      const float = p.querySelector(".cap")!.getBoundingClientRect();
      const range = document.createRange();
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      const tops: number[] = [];
      for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
        const re = /\S+/g;
        let m;
        while ((m = re.exec(n.nodeValue ?? "")) !== null) {
          range.setStart(n, m.index);
          range.setEnd(n, m.index + m[0].length);
          const r = range.getClientRects()[0];
          if (r !== undefined && r.width > 0) tops.push(r.top);
        }
      }
      const lineTops = [...new Set(tops.map((t) => Math.round(t / 4) * 4))].sort((a, b) => a - b);
      let maxGap = 0;
      for (let i = 1; i < lineTops.length; i++) {
        maxGap = Math.max(maxGap, lineTops[i]! - lineTops[i - 1]!);
      }
      return {
        textBelowFloat: (lineTops[0] ?? 0) >= float.bottom - 4,
        maxGap,
      };
    };

    const violations: Array<{ width: number; belowFloat: boolean; maxGap: number }> = [];
    const widths = [430, 410, 390, 370, 350, 330, 310, 290, 310, 330, 350, 370, 390, 410, 430, 440];
    for (const w of widths) {
      p.style.width = `${w}px`;
      // Two frames: the first rendering update after the change lays out,
      // delivers the ResizeObserver, and paints; this read at the second
      // update's rAF (registered before any deferred flush could be) sees
      // exactly the layout that first frame painted.
      await raf();
      await raf();
      const snap = snapshot();
      if (snap.textBelowFloat || snap.maxGap > 24 * 1.8) {
        violations.push({ width: w, belowFloat: snap.textBelowFloat, maxGap: snap.maxGap });
      }
    }
    ctl.destroy();
    return violations;
  });
  expect(result).toEqual([]);
});

test("unsupported leading-element float arrangements stay native with specific reasons", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = `
      .float-rejection { width: 340px; font: 17px/24px Georgia, serif; text-align: justify; }
      .float-rejection .floated { float: left; width: 64px; height: 72px; }
      #float-shaped .floated { shape-outside: circle(50%); }
      #float-cleared .floated { clear: both; }
      #float-conflict::first-letter { float: left; font-size: 50px; }
    `;
    document.head.append(style);
    const prose =
      "Among the numerous advantages promised by careful typography, none deserves more attention.";
    const fixtures = new Map<string, string>([
      ["float-mid", `<span>Before </span><span class="floated">F</span>${prose}`],
      ["float-multiple", `<span class="floated">F</span><span class="floated">G</span>${prose}`],
      ["float-shaped", `<span class="floated">F</span>${prose}`],
      ["float-cleared", `<span class="floated">F</span>${prose}`],
      ["float-unsafe", `<span class="floated"><input value="F"></span>${prose}`],
      ["float-conflict", `<span class="floated">F</span>${prose}`],
    ]);
    const reasons = new Map<string, string>();
    const originals = new Map<string, string>();
    const paragraphs = [...fixtures].map(([id, html]) => {
      const p = document.createElement("p");
      p.id = id;
      p.className = "float-rejection";
      p.innerHTML = html;
      originals.set(id, p.innerHTML);
      return p;
    });
    document.getElementById("host")!.replaceChildren(...paragraphs);
    const ctl = window.__justif.justify(paragraphs, {
      onSkip: (p: HTMLElement, reason: string) => reasons.set(p.id, reason),
    });
    await ctl.ready;
    const output = Object.fromEntries(
      paragraphs.map((p) => [
        p.id,
        {
          enhanced: p.hasAttribute("data-justif"),
          unchanged: p.innerHTML === originals.get(p.id),
          reason: reasons.get(p.id),
        },
      ]),
    );
    ctl.destroy();
    return output;
  });

  expect(result["float-mid"]).toMatchObject({
    enhanced: false,
    unchanged: true,
    reason: "floated element is not a leading direct child",
  });
  expect(result["float-multiple"]?.reason).toContain("multiple floated elements");
  expect(result["float-shaped"]?.reason).toContain("shape-outside");
  expect(result["float-cleared"]?.reason).toContain("clear:");
  expect(result["float-unsafe"]?.reason).toContain("unsafe <input>");
  expect(result["float-conflict"]?.reason).toContain("conflicts with ::first-letter");
  for (const value of Object.values(result)) {
    expect(value.enhanced).toBe(false);
    expect(value.unchanged).toBe(true);
  }
});
