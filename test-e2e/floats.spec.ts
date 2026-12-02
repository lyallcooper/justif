import { expect, type Page, test } from "@playwright/test";
import { openFixture } from "./helpers/fixture.js";

/**
 * Paragraphs set beside a leading floated element, as their geometry moves
 * after enhancement: the paragraph resizes, and the float with it.
 *
 * The `window.__justif` and `window.__justifLines` types are declared once for
 * every spec, in helpers/fixture.ts.
 */

declare global {
  interface Window {
    /** Everything wrong with how `p`'s lines sit around its float right now,
     * one message per fault; empty when the layout honours the float. */
    __floatFaults: (p: HTMLElement, tolerance: number) => string[];
  }
}

/** Puts `window.__floatFaults` on the open fixture. */
async function installFloatFaults(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.__floatFaults = (p, tolerance) => {
      const float = p.querySelector<HTMLElement>(".float")!;
      const rect = float.getBoundingClientRect();
      const fs = getComputedStyle(float);
      const left = fs.float === "left";
      // The edge of the float's margin box that lines beside it start (or end)
      // at.
      const edge = left
        ? rect.right + parseFloat(fs.marginRight)
        : rect.left - parseFloat(fs.marginLeft);
      const bottom = rect.bottom + parseFloat(fs.marginBottom);
      const ps = getComputedStyle(p);
      const box = p.getBoundingClientRect();
      const contentLeft = box.left + parseFloat(ps.borderLeftWidth) + parseFloat(ps.paddingLeft);
      const lineHeight = parseFloat(ps.lineHeight);
      const { contentRight, lines } = window.__justifLines(p);
      const faults: string[] = [];
      const top = box.top + parseFloat(ps.borderTopWidth) + parseFloat(ps.paddingTop);
      // A line pushed out from beside the float leaves a band with no text in
      // it: above the first line, or between two lines.
      let previous = top - lineHeight;
      for (const line of lines) {
        const text = line.texts.join(" ").slice(0, 30);
        if (line.top - previous > lineHeight * 1.5) faults.push(`hole above "${text}"`);
        previous = line.top;
        if (line.top < bottom - 1) {
          const into = left ? edge - line.left : line.right - edge;
          if (into > tolerance) faults.push(`"${text}" runs ${into.toFixed(1)}px into the float`);
        }
        const over = Math.max(line.right - contentRight, contentLeft - line.left);
        if (over > tolerance) faults.push(`"${text}" overflows by ${over.toFixed(1)}px`);
      }
      return faults;
    };
  });
}

test.beforeEach(async ({ page }) => {
  await openFixture(page);
  await installFloatFaults(page);
});

/** A paragraph opening with a box floated to `--side`, `--float-width` wide. */
const CSS = `
  #pf { width: 356px; margin: 0; font: 17.6px/24px Georgia, serif; text-align: justify; }
  #pf > .float {
    float: var(--side); box-sizing: border-box; width: var(--float-width, 25%);
    height: 76px; margin: 0 var(--float-margin, 8px); background: #ddd;
  }
`;
const PROSE =
  "Among the numerous advantages promised by a well constructed Union, none " +
  "deserves to be more accurately developed than its tendency to break and " +
  "control the violence of faction. The careful setting of every line makes " +
  "the relationship visible.";

interface ResizeRun {
  enhanced: boolean;
  skips: string[];
  /** Faults in the settled layout after each width step, and how many
   * re-layouts the step was announced with. */
  steps: Array<{ width: number; faults: string[]; relayouts: number }>;
  /** Faults in a frame that was painted mid-resize. */
  painted: Array<{ width: number; faults: string[] }>;
}

/**
 * Enhance the float paragraph, then resize it through `widths`, one step per
 * frame-aligned change, letting the resize handling settle after each.
 *
 * Every frame is checked as it starts, before the frame changes anything, so
 * what it reads is what the previous frame painted: a re-break that sets its
 * lines beside the wrong float shows up there even when a later frame
 * repairs it.
 */
async function resizeThrough(
  page: Page,
  vars: Record<string, string>,
  widths: readonly number[],
  options: object = {},
): Promise<ResizeRun> {
  return page.evaluate(
    async ([css, prose, vars, widths, options]) => {
      const style = document.createElement("style");
      style.textContent = css;
      document.head.append(style);
      const p = document.createElement("p");
      p.id = "pf";
      for (const [name, value] of Object.entries(vars)) p.style.setProperty(name, value);
      p.innerHTML = `<span class="float"></span>${prose}`;
      document.getElementById("host")!.replaceChildren(p);
      const skips: string[] = [];
      const tolerance = 1.5;
      let relayouts = 0;
      const c = window.__justif.justify([p], {
        ...options,
        onSkip: (_p: HTMLElement, why: string) => skips.push(why),
        onRelayout: () => relayouts++,
      });
      await c.ready;
      await new Promise((r) => setTimeout(r, 200));
      const steps: ResizeRun["steps"] = [];
      const painted: ResizeRun["painted"] = [];
      let width = 356;
      let due: number | null = null;
      let running = true;
      const frame = () => {
        if (!running) return;
        if (p.hasAttribute("data-justif")) {
          const faults = window.__floatFaults(p, tolerance);
          if (faults.length > 0) painted.push({ width, faults });
        }
        if (due !== null) {
          width = due;
          p.style.width = `${due}px`;
          due = null;
        }
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
      for (const next of widths) {
        due = next;
        const before = relayouts;
        await new Promise((r) => setTimeout(r, 120));
        steps.push({
          width: next,
          faults: window.__floatFaults(p, tolerance),
          relayouts: relayouts - before,
        });
      }
      running = false;
      await new Promise((r) => setTimeout(r, 200));
      const enhanced = p.hasAttribute("data-justif");
      c.destroy();
      style.remove();
      return { enhanced, skips, steps, painted };
    },
    [CSS, PROSE, vars, widths, options] as const,
  );
}

/** The optical features hang glyphs past the measure on purpose; with them off
 * a line that honours the float sits on its edge to within rounding. */
const PLAIN = { protrusion: false, hangingPunctuation: "none" };

const SWEEP: number[] = [];
for (let width = 300; width <= 420; width += 7) SWEEP.push(width);

for (const side of ["left", "right"]) {
  test(`a paragraph beside a ${side} percentage-width float stays enhanced through 340, 320, 350`, async ({
    page,
  }) => {
    // The float is a quarter of the paragraph, so it resizes with every step:
    // 85px, 80px, then 87.5px. Growing back to 350 is the step that used to
    // set the lines beside the 80px float, and so too wide for the space the
    // 87.5px one leaves.
    const run = await resizeThrough(page, { "--side": side }, [340, 320, 350]);
    expect(run.skips).toEqual([]);
    expect(run.enhanced).toBe(true);
    // Default options: a hanging period may cross either edge by its advance.
    const run2 = await resizeThrough(page, { "--side": side }, [340, 320, 350], PLAIN);
    expect(run2.skips).toEqual([]);
    expect(run2.enhanced).toBe(true);
    for (const step of run2.steps) expect.soft(step.faults, `at ${step.width}px`).toEqual([]);
    expect(run2.painted).toEqual([]);
  });

  test(`a paragraph beside a ${side} percentage-width float honours it across a width sweep`, async ({
    page,
  }) => {
    const run = await resizeThrough(
      page,
      { "--side": side },
      [...SWEEP, ...[...SWEEP].reverse()],
      PLAIN,
    );
    expect(run.skips).toEqual([]);
    expect(run.enhanced).toBe(true);
    for (const step of run.steps) expect.soft(step.faults, `at ${step.width}px`).toEqual([]);
    expect(run.painted).toEqual([]);
  });

  test(`a paragraph beside a ${side} float with percentage margins stays enhanced as it resizes`, async ({
    page,
  }) => {
    // A fixed-width float whose margins are a percentage of the paragraph:
    // its content box never changes, so its resize observer never fires, and
    // only the post-patch verification can see that it takes more or less
    // room than the lines were broken beside.
    const vars = { "--side": side, "--float-width": "89px", "--float-margin": "3%" };
    const run = await resizeThrough(page, vars, [340, 320, 350, 420, 300], PLAIN);
    expect(run.skips).toEqual([]);
    expect(run.enhanced).toBe(true);
    for (const step of run.steps) expect.soft(step.faults, `at ${step.width}px`).toEqual([]);
  });

  test(`a paragraph beside a ${side} float with percentage margins re-breaks once per width, beside its new margins`, async ({
    page,
  }) => {
    // Nothing observes the float's margins, so the paragraph's own width
    // change is the only notice that they moved: a re-break that took the
    // float's size on record would set every line beside the previous
    // width's margin, paint that for a frame, then re-break again.
    const vars = { "--side": side, "--float-width": "89px", "--float-margin": "3%" };
    const run = await resizeThrough(page, vars, [...SWEEP, ...[...SWEEP].reverse()], PLAIN);
    expect(run.skips).toEqual([]);
    expect(run.enhanced).toBe(true);
    for (const step of run.steps) {
      expect.soft(step.faults, `at ${step.width}px`).toEqual([]);
      expect.soft(step.relayouts, `re-layouts at ${step.width}px`).toBeLessThanOrEqual(1);
    }
    expect(run.painted).toEqual([]);
  });
}

// ---------------------------------------------------------------------------
// Transforms that arrive after enhancement
// ---------------------------------------------------------------------------

/** Ancestor styling applied after enhancement, by class. */
const LATE_TRANSFORM_CSS = `
  #late-wrap.scaled { transform: scale(1.5); transform-origin: 0 0; }
  #late-wrap.zoomed { zoom: 1.5; }
  #late-wrap.mirrored { transform: scale(-1, 1); }
  #late-wrap.turned { transform: rotate(180deg); }
  #late { width: 356px; margin: 0; font: 17.6px/24px Georgia, serif; text-align: justify; }
  #late > .float { float: left; width: 89px; height: 76px; margin-right: 8px; background: #ddd; }
  #late.cap::first-letter { float: left; padding-right: 6px; font-size: 70px; line-height: 0.8; }
`;
/** Emphasis splits lines into several segments, so a line's painted end is
 * not also its start: what a mirror swaps. */
const LATE_PROSE =
  "Among the <em>numerous</em> advantages promised by a well <em>constructed</em> Union, " +
  "none deserves to be <em>more</em> accurately developed than its tendency to " +
  "<em>break</em> and control the violence of <em>faction</em>. The careful setting " +
  "of every <em>line</em> makes the relationship <em>visible</em>.";

interface LateRun {
  /** Whether the paragraph's DOM was left exactly as it was by the class
   * change alone, with no re-layout announced. */
  untouched: boolean;
  enhanced: boolean;
  skips: string[];
  /** Word spacing on every segment after the trigger, for comparison with a
   * paragraph that was never transformed. */
  spacing: string[];
}

/**
 * Enhance a paragraph (`kind`: an element float, a `::first-letter` drop cap,
 * or neither), give its wrapper `cls`, let a frame pass, then run `trigger`:
 * nothing, `refresh()`, a resize, or `rescan()`.
 */
async function lateTransform(
  page: Page,
  kind: "element" | "cap" | "plain",
  cls: string,
  trigger: "none" | "refresh" | "resize" | "rescan",
): Promise<LateRun> {
  return page.evaluate(
    async ([css, prose, kind, cls, trigger]) => {
      const style = document.createElement("style");
      style.textContent = css;
      document.head.append(style);
      const wrap = document.createElement("div");
      wrap.id = "late-wrap";
      const p = document.createElement("p");
      p.id = "late";
      if (kind === "cap") p.className = "cap";
      p.innerHTML = (kind === "element" ? `<span class="float"></span>` : "") + prose;
      wrap.append(p);
      document.getElementById("host")!.replaceChildren(wrap);
      const skips: string[] = [];
      let relayouts = 0;
      const c = window.__justif.justify([p], {
        protrusion: false,
        hangingPunctuation: "none",
        onSkip: (_p: HTMLElement, why: string) => skips.push(why),
        onRelayout: () => relayouts++,
      });
      await c.ready;
      await new Promise((r) => setTimeout(r, 200));
      const before = p.innerHTML;
      relayouts = 0;
      if (cls !== "") wrap.classList.add(cls);
      await new Promise((r) => setTimeout(r, 200));
      const untouched = p.innerHTML === before && relayouts === 0;
      if (trigger === "refresh") c.refresh();
      if (trigger === "resize") p.style.width = "340px";
      if (trigger === "rescan") c.rescan();
      await new Promise((r) => setTimeout(r, 300));
      const spacing = [...p.querySelectorAll<HTMLElement>(".justif-seg")].map(
        (seg) => seg.style.wordSpacing,
      );
      const enhanced = p.hasAttribute("data-justif");
      c.destroy();
      style.remove();
      return { untouched, enhanced, skips, spacing };
    },
    [LATE_TRANSFORM_CSS, LATE_PROSE, kind, cls, trigger] as const,
  );
}

for (const kind of ["element", "cap"] as const) {
  for (const cls of ["scaled", "zoomed"]) {
    // Only an element float is re-read by rescan(): its float was part of the
    // decision. A drop cap's styling key is unchanged, so rescan leaves it be.
    const triggers =
      kind === "element"
        ? (["refresh", "resize", "rescan"] as const)
        : (["refresh", "resize"] as const);
    for (const trigger of triggers) {
      test(`a ${kind} float paragraph ${cls} after enhancement goes native on ${trigger}`, async ({
        page,
      }) => {
        // The scan declines a float in a scaled paragraph: its geometry is read
        // in client rects, and the line widths are CSS pixels. Arriving later,
        // the scale reaches the same mix at the next re-read. Measured before
        // this was checked there: refresh() re-counted a 76px float as
        // overlapping two lines instead of four, at 1.5x, and set the third
        // line full width, which the engine pushed below the float.
        const run = await lateTransform(page, kind, cls, trigger);
        // Nothing observes a transform, and nothing needs to: the browser
        // scales the rendering it already has, which stays right.
        expect(run.untouched).toBe(true);
        expect(run.enhanced).toBe(false);
        expect(run.skips).toEqual(["float in a scaled or zoomed paragraph"]);
      });
    }
  }
}

test("a paragraph without a float scaled after enhancement stays set in its own pixels", async ({
  page,
}) => {
  const control = await lateTransform(page, "plain", "", "refresh");
  expect(control.enhanced).toBe(true);
  for (const cls of ["scaled", "zoomed"]) {
    const run = await lateTransform(page, "plain", cls, "refresh");
    expect(run.untouched, cls).toBe(true);
    expect(run.enhanced, cls).toBe(true);
    expect(run.skips, cls).toEqual([]);
    // The same corrections as a paragraph that was never scaled: the pass
    // read its client rects in its own CSS pixels. Zoom lays text out at the
    // zoomed size, so its rects round a few thousandths of a pixel apart.
    expect(run.spacing.length, cls).toBe(control.spacing.length);
    run.spacing.forEach((value, i) =>
      expect
        .soft(parseFloat(value || "0"), `${cls} segment ${i}`)
        .toBeCloseTo(parseFloat(control.spacing[i] || "0"), 1),
    );
  }
});

for (const kind of ["element", "cap", "plain"] as const) {
  const what = kind === "plain" ? "paragraph" : `${kind} float paragraph`;
  test(`a ${what} mirrored or turned after enhancement goes native on re-layout`, async ({
    page,
  }) => {
    for (const cls of ["mirrored", "turned"]) {
      for (const trigger of ["refresh", "resize"] as const) {
        const run = await lateTransform(page, kind, cls, trigger);
        expect(run.untouched, `${cls} ${trigger}`).toBe(true);
        expect(run.enhanced, `${cls} ${trigger}`).toBe(false);
        expect(run.skips, `${cls} ${trigger}`).toEqual([
          "rotated, skewed or unevenly scaled by a transform",
        ]);
      }
    }
  });
}

test("a mirrored, turned or flipped paragraph stays native", async ({ page }) => {
  // A mirror or a half turn leaves the box exactly as wide as its layout, so
  // its width alone says nothing; but every rect in it runs the other way,
  // and the correction pass reads a line's painted end from the wrong side.
  // Measured in both engines before these were declined: a segment of the
  // mirrored paragraph corrected to 58px of word spacing, where the same
  // paragraph unmirrored needs under 3px. A vertical flip sets its lines
  // correctly, but float geometry is counted down from the paragraph's top,
  // and the transform check makes no exception for it.
  const r = await page.evaluate(
    async ([prose]) => {
      const host = document.getElementById("host")!;
      const transforms = [
        "none",
        "scale(-1, 1)",
        "rotate(180deg)",
        "rotateY(180deg)",
        "none; scale: -1 1",
        "none; rotate: 180deg",
        "scale(1, -1)",
      ];
      host.innerHTML = transforms
        .map(
          (t) =>
            `<div style="transform: ${t}"><p data-case="${t}" style="width: 356px; margin: 0; ` +
            `padding-left: 40px; font: 17.6px/24px Georgia, serif; text-align: justify">` +
            `${prose}</p></div>`,
        )
        .join("");
      const cases = [...host.querySelectorAll<HTMLElement>("[data-case]")];
      const reasons: Record<string, string> = {};
      const c = window.__justif.justify(cases, {
        onSkip: (p: HTMLElement, why: string) => {
          reasons[p.dataset.case!] = why;
        },
      });
      await c.ready;
      const out = Object.fromEntries(
        cases.map((p) => {
          const name = p.dataset.case!;
          return [name, p.hasAttribute("data-justif") ? "enhanced" : reasons[name]];
        }),
      );
      c.destroy();
      return out;
    },
    [LATE_PROSE] as const,
  );
  const declined = "rotated, skewed or unevenly scaled by a transform";
  expect(r).toEqual({
    none: "enhanced",
    "scale(-1, 1)": declined,
    "rotate(180deg)": declined,
    "rotateY(180deg)": declined,
    "none; scale: -1 1": declined,
    "none; rotate: 180deg": declined,
    "scale(1, -1)": declined,
  });
});
