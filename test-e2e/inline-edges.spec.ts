import { expect, test } from "@playwright/test";

/**
 * Inline boundaries whose padding sits on whitespace-only text. A painted
 * inline inside a padded one, with spaces between the two, gives the reader
 * runs that hold nothing but a space and the outer element's padding. That
 * padding belongs to the painted inline's edge, and must be counted there
 * once: counted again on the space, every line holding the chip was set as
 * if it were wider than it renders, and came out short of the measure.
 */

interface Probe {
  enhanced: boolean;
  skips: string[];
  /** Distance from each line's last glyph to the content edge, set lines only. */
  shortfalls: number[];
  texts: string[];
}

const SENTENCE = "Words before a CHIP and words after it, ";

const VARIANTS = {
  "spaces inside the padded inline": '<span class="pad"> <b class="paint">chip</b> </span>',
  "a space closing the painted inline after its own child": '<b class="paint pad"><i>chip</i> </b>',
} as const;

test.beforeEach(async ({ page }) => {
  await page.goto("/test-e2e/fixture.html");
  await page.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready === true);
});

for (const [name, chip] of Object.entries(VARIANTS)) {
  test(`lines holding ${name} meet the measure`, async ({ page }) => {
    const probes = await page.evaluate(
      async ({ html }) => {
        type Lines = { contentRight: number; lines: { right: number; texts: string[] }[] };
        const w = window as unknown as {
          __justif: {
            justify: (
              targets: Element[],
              options: object,
            ) => { ready: Promise<void>; destroy(): void };
          };
          __justifLines: (root: Element) => Lines;
        };
        const style = document.createElement("style");
        style.textContent = `
        #inline-edges p { font: 17px/1.45 Georgia, serif; text-align: justify; margin: 0; }
        #inline-edges .pad { padding: 0 6px; }
        #inline-edges .paint { background: #fd0; }
      `;
        document.head.append(style);
        const host = document.createElement("div");
        host.id = "inline-edges";
        document.body.append(host);
        const out: Record<number, Probe> = {};
        for (const width of [240, 300, 360]) {
          const p = document.createElement("p");
          p.innerHTML = html;
          p.style.width = `${width}px`;
          host.replaceChildren(p);
          const skips: string[] = [];
          const controller = w.__justif.justify([p], {
            onSkip: (_p: HTMLElement, reason: string) => skips.push(reason),
          });
          await controller.ready;
          await document.fonts.ready;
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
          const { contentRight, lines } = w.__justifLines(p);
          out[width] = {
            enhanced: p.hasAttribute("data-justif"),
            skips,
            shortfalls: lines.slice(0, -1).map((line) => contentRight - line.right),
            texts: lines.map((line) => line.texts.join(" ")),
          };
          controller.destroy();
        }
        host.remove();
        style.remove();
        return out;
      },
      { html: SENTENCE.replace("CHIP", chip).repeat(8) },
    );
    for (const [width, probe] of Object.entries(probes)) {
      expect(probe.skips, `${width}px`).toEqual([]);
      expect(probe.enhanced, `${width}px`).toBe(true);
      expect(probe.shortfalls.length, `${width}px`).toBeGreaterThan(2);
      for (const [i, shortfall] of probe.shortfalls.entries()) {
        // A hanging glyph may end past the edge; none may stop short of it.
        expect(shortfall, `${width}px line ${i + 1}: ${probe.texts[i]}`).toBeLessThan(1);
      }
    }
  });
}
