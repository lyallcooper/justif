/** Everything the benchmarks call, bundled as one module by bundled.ts. */
export { breakParagraph } from "../src/core/breaker.js";
export { buildItems } from "../src/core/items.js";
export { defaultBreakOptions, defaultBuildOptions } from "../src/core/types.js";
export { hyphenateEnUS } from "../src/hyphenation/en-us.js";
export { resolveOptions } from "../src/options.js";
export { frogKing } from "../test/fixtures/frogKing.js";
export { mockMeasure, mockRun } from "../test/helpers/mock.js";
