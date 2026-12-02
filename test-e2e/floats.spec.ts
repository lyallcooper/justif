import { expect, type Page, test } from "@playwright/test";

/**
 * Paragraphs set beside a leading floated element, as their geometry moves
 * after enhancement: the paragraph resizes, and the float with it.
 *
 * The `window.__justif` and `window.__justifLines` types are declared once for
 * every spec, in justif.spec.ts.
 */

declare global {
  interface Window {
    /** Everything wrong with how `p`'s lines sit around its float right now,
     * one message per fault; empty when the layout honours the float. */
    __floatFaults: (p: HTMLElement, tolerance: number) => string[];
  }
}

async function openFixture(page: Page): Promise<void> {
  await page.goto("/test-e2e/fixture.html");
  await page.waitForFunction(() => window.__ready === true);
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
  /** Faults in the settled layout after each width step. */
  steps: Array<{ width: number; faults: string[] }>;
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
      const c = window.__justif.justify([p], {
        ...options,
        onSkip: (_p: HTMLElement, why: string) => skips.push(why),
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
        await new Promise((r) => setTimeout(r, 120));
        steps.push({ width: next, faults: window.__floatFaults(p, tolerance) });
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
}
