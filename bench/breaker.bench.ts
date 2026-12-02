/** Deterministic line-breaker benchmarks. Run with `npm run bench`. */
import { bench, describe } from "vitest";
import { breakParagraph } from "../src/core/breaker.js";
import { buildItems } from "../src/core/items.js";
import { defaultBreakOptions, defaultBuildOptions } from "../src/core/types.js";
import { hyphenateEnUS } from "../src/hyphenation/en-us.js";
import { resolveOptions } from "../src/options.js";
import { frogKing } from "../test/fixtures/frogKing.js";
import { mockMeasure, mockRun } from "../test/helpers/mock.js";

const WIDTH = 640;
const buildOptions = { ...defaultBuildOptions, hyphenate: hyphenateEnUS };

const textOf = (copies: number): string =>
  Array.from({ length: copies }, () => frogKing).join(" ");

describe("breakParagraph", () => {
  for (const copies of [1, 4, 40]) {
    const text = textOf(copies);
    const paragraph = buildItems([{ text, run: 0 }], [mockRun()], buildOptions, mockMeasure);

    bench(`${text.split(/\s+/).length} words`, () => {
      breakParagraph(paragraph, WIDTH, defaultBreakOptions);
    });
  }
});

/**
 * What the public API runs by default: protrusion with line-end hanging,
 * expansion, letterfit tracking and the 0.33 ending floor (resolved by the
 * same code the controller uses, so the cases follow the defaults if they
 * change), plus `lastLineMinWidth: 1`, the rectangle hunt that
 * `text-align: justify-all` selects. Several widths, because the hunt's cost
 * depends on how far each measure's natural ending falls from the threshold.
 */
for (const [label, lastLineMinWidth] of [
  ["shipped defaults", undefined],
  ["lastLineMinWidth 1", 1],
] as const) {
  const { buildOpts, breakOpts } = resolveOptions({
    hyphenate: hyphenateEnUS,
    lastLineMinWidth,
  });
  describe(`breakParagraph, ${label}`, () => {
    for (const copies of [1, 4, 40]) {
      const text = textOf(copies);
      const paragraph = buildItems([{ text, run: 0 }], [mockRun()], buildOpts, mockMeasure);
      const words = text.split(/\s+/).length;
      for (const width of copies === 40 ? [WIDTH] : [300, 450, WIDTH]) {
        bench(`${words} words at ${width}px`, () => {
          breakParagraph(paragraph, width, breakOpts);
        });
      }
    }
  });
}
