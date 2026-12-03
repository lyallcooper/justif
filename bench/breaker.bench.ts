/**
 * Deterministic line-breaker benchmarks. Run with `npm run bench`.
 *
 * Each test registers its cases with `context.bench` and runs them together
 * through `bench.compare`, so every test prints as one comparison table.
 */
import { test } from "vitest";
import { bundled } from "./bundled.js";

// Bundled as shipped rather than imported from the sources: see bundled.ts.
const {
  breakParagraph,
  buildItems,
  defaultBreakOptions,
  defaultBuildOptions,
  frogKing,
  hyphenateEnUS,
  mockMeasure,
  mockRun,
  resolveOptions,
} = bundled;

const WIDTH = 640;
const buildOptions = { ...defaultBuildOptions, hyphenate: hyphenateEnUS };

const textOf = (copies: number): string => Array.from({ length: copies }, () => frogKing).join(" ");

test("breakParagraph", async ({ bench }) => {
  const cases = [];
  for (const copies of [1, 4, 40]) {
    const text = textOf(copies);
    const paragraph = buildItems([{ text, run: 0 }], [mockRun()], buildOptions, mockMeasure);

    cases.push(
      bench(`${text.split(/\s+/).length} words`, () => {
        breakParagraph(paragraph, WIDTH, defaultBreakOptions);
      }),
    );
  }
  await bench.compare(...cases);
});

/**
 * Item building runs per paragraph on every re-layout, before any breaking,
 * so it is benchmarked on its own: plain prose with hyphenation, the same
 * prose under the shipped microtypography (protrusion with hanging marks,
 * expansion, letterfit), prose split over several runs with nowrap and
 * padded inline elements, and CJK text, whose per-cluster boxes take a
 * different path through the tokenizer.
 */
test("buildItems", async ({ bench }) => {
  const { buildOpts: shipped } = resolveOptions({ hyphenate: hyphenateEnUS });
  const runs = [mockRun(), mockRun({ familyKey: "mono", noHyphens: true })];
  const cases = [];
  for (const copies of [1, 4]) {
    const text = textOf(copies);
    const words = text.split(/\s+/).length;
    cases.push(
      bench(`${words} words, hyphenation`, () => {
        buildItems([{ text, run: 0 }], runs, buildOptions, mockMeasure);
      }),
      bench(`${words} words, shipped microtypography`, () => {
        buildItems([{ text, run: 0 }], runs, shipped, mockMeasure);
      }),
    );
    // Every fifth word in a nowrap code run with padded edges, the shape of
    // prose dotted with inline code.
    const pieces = text.split(" ").map((word, i) =>
      i % 5 === 4
        ? {
            text: `${word} `,
            run: 1,
            atomicKey: i,
            startEdge: { advancePx: 3, protrusionPx: 1 },
            endEdge: { advancePx: 3, protrusionPx: 1 },
          }
        : { text: `${word} `, run: 0 },
    );
    cases.push(
      bench(`${words} words in ${pieces.length} pieces, shipped microtypography`, () => {
        buildItems(pieces, runs, shipped, mockMeasure);
      }),
    );
  }
  const cjk =
    "吾輩は猫である。名前はまだ無い。どこで生れたかとんと見当がつかぬ。" +
    "何でも薄暗いじめじめした所でニャーニャー泣いていた事だけは記憶している。";
  const cjkText = Array.from({ length: 8 }, () => cjk).join("");
  cases.push(
    bench(`${cjkText.length} CJK characters`, () => {
      buildItems([{ text: cjkText, run: 0 }], runs, shipped, mockMeasure);
    }),
  );
  await bench.compare(...cases);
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
  test(`breakParagraph, ${label}`, async ({ bench }) => {
    const { buildOpts, breakOpts } = resolveOptions({
      hyphenate: hyphenateEnUS,
      lastLineMinWidth,
    });
    const cases = [];
    for (const copies of [1, 4, 40]) {
      const text = textOf(copies);
      const paragraph = buildItems([{ text, run: 0 }], [mockRun()], buildOpts, mockMeasure);
      const words = text.split(/\s+/).length;
      for (const width of copies === 40 ? [WIDTH] : [300, 450, WIDTH]) {
        cases.push(
          bench(`${words} words at ${width}px`, () => {
            breakParagraph(paragraph, width, breakOpts);
          }),
        );
      }
    }
    await bench.compare(...cases);
  });
}
