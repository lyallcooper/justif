import type { Page } from "@playwright/test";

/**
 * Visual lines of the fixture paragraphs, reconstructed on the page by
 * window.__justifLines (defined in fixture.html — see its doc comment for
 * the sub-pixel-top / left-ordering lesson and the content-edge math).
 */
export interface LineGeometry {
  paragraph: string;
  contentRight: number;
  lines: Array<{ right: number; text: string; last: boolean }>;
}

export async function readGeometry(page: Page): Promise<LineGeometry[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("#host p")].map((p) => {
      const g = window.__justifLines(p);
      return {
        paragraph: p.id,
        contentRight: g.contentRight,
        lines: g.lines.map((l, i) => ({
          right: l.right,
          text: l.texts.join(" "),
          last: i === g.lines.length - 1,
        })),
      };
    }),
  );
}
