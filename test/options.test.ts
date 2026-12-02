import { describe, expect, it } from "vitest";
import { hangingCharacters } from "../src/core/protrusion.js";
import { defaultBreakOptions } from "../src/core/types.js";
import { type JustifyOptions, layoutDefaults, resolveOptions } from "../src/options.js";

/** Options as an untyped caller (plain JavaScript, a config file) can pass them. */
function resolve(options: Record<string, unknown>) {
  return resolveOptions(options as JustifyOptions);
}

describe("option resolution", () => {
  it("never throws, whatever the value", () => {
    const hostile = [null, "x", 7, true, false, Number.NaN, {}, []];
    const keys = [
      "tolerance",
      "pretolerance",
      "hyphenPenalty",
      "exHyphenPenalty",
      "linePenalty",
      "adjDemerits",
      "doubleHyphenDemerits",
      "finalHyphenDemerits",
      "emergencyStretch",
      "lastLineMinWidth",
      "lastLineFit",
      "protrusion",
      "hangingPunctuation",
      "expansion",
      "spacing",
      "tracking",
    ];
    for (const key of keys) {
      for (const value of hostile) {
        expect(() => resolve({ [key]: value }), `${key}: ${String(value)}`).not.toThrow();
      }
    }
    for (const group of ["expansion", "spacing", "tracking"]) {
      for (const field of ["max", "shrink", "step", "stretch", "pull", "boundaryShrink"]) {
        for (const value of hostile) {
          expect(
            () => resolve({ [group]: { [field]: value } }),
            `${group}.${field}: ${String(value)}`,
          ).not.toThrow();
        }
      }
    }
    expect(() => resolve({ hangingPunctuation: { edges: null, characters: null } })).not.toThrow();
  });

  it("falls back to the default for a value of the wrong type or NaN", () => {
    const resolved = resolve({
      tolerance: Number.NaN,
      linePenalty: "10",
      emergencyStretch: "wide",
      lastLineMinWidth: Number.NaN,
      lastLineFit: "1",
      expansion: { max: Number.NaN, shrink: null, step: "0.01" },
      spacing: { stretch: Number.NaN, shrink: "1", pull: null, boundaryShrink: {} },
      tracking: { max: Number.NaN, shrink: "0.1" },
    });
    expect(resolved.breakOpts.tolerance).toBe(defaultBreakOptions.tolerance);
    expect(resolved.breakOpts.linePenalty).toBe(defaultBreakOptions.linePenalty);
    expect(resolved.breakOpts.emergencyStretch).toBe("auto");
    expect(resolved.lastLineMinWidth).toBe(layoutDefaults.lastLineMinWidth);
    expect(resolved.breakOpts.lastLineMinWidth).toBe(layoutDefaults.lastLineMinWidth);
    expect(resolved.buildOpts.lastLineFit).toBe(layoutDefaults.lastLineFit);
    expect(resolved.expansion).toEqual(layoutDefaults.expansion);
    expect(resolved.spacing).toEqual(layoutDefaults.spacing);
    expect(resolved.buildOpts.boundaryShrink).toBe(layoutDefaults.spacing.boundaryShrink);
    expect(resolved.buildOpts.tracking).toEqual(layoutDefaults.tracking);
  });

  it("treats a group of the wrong type as left out", () => {
    const resolved = resolve({ expansion: null, spacing: 3, tracking: null, protrusion: null });
    expect(resolved.expansion).toEqual(layoutDefaults.expansion);
    expect(resolved.spacing).toEqual(layoutDefaults.spacing);
    expect(resolved.buildOpts.tracking).toEqual(layoutDefaults.tracking);
    expect(resolved.protrusionCtx.model).toBe(true);
    expect(resolved.protrusionCtx.measured).toBe(true);
    expect(resolved.protrusionCtx.user).toBeNull();
  });

  it("clamps a number outside its range into it", () => {
    const resolved = resolve({
      hyphenPenalty: Number.POSITIVE_INFINITY,
      exHyphenPenalty: -1e9,
      emergencyStretch: -4,
      lastLineMinWidth: 3,
      lastLineFit: -1,
      expansion: { max: 2, shrink: 0.9 },
      spacing: { stretch: -1, shrink: 2, pull: -0.5, boundaryShrink: 7 },
      tracking: { max: -1, shrink: 4 },
    });
    // TeX's infinite penalty: forbidden and forced breaks keep their meaning.
    expect(resolved.buildOpts.hyphenPenalty).toBe(10000);
    expect(resolved.buildOpts.exHyphenPenalty).toBe(-10000);
    expect(resolved.breakOpts.emergencyStretch).toBe(0);
    expect(resolved.lastLineMinWidth).toBe(1);
    expect(resolved.buildOpts.lastLineFit).toBe(0);
    // font-stretch spans 50% to 200%.
    expect(resolved.expansion).toMatchObject({ max: 1, shrink: 0.5 });
    expect(resolved.spacing).toEqual({ stretch: 0, shrink: 1, pull: 0, boundaryShrink: 1 });
    expect(resolved.buildOpts.boundaryShrink).toBe(1);
    expect(resolved.buildOpts.tracking).toEqual({ max: 0, shrink: 1 });
  });

  it("falls back to the default for an infinity with no bound to clamp to", () => {
    const resolved = resolve({
      linePenalty: Number.POSITIVE_INFINITY,
      emergencyStretch: Number.POSITIVE_INFINITY,
      spacing: { stretch: Number.POSITIVE_INFINITY },
      tracking: { max: Number.POSITIVE_INFINITY },
    });
    expect(resolved.breakOpts.linePenalty).toBe(defaultBreakOptions.linePenalty);
    expect(resolved.breakOpts.emergencyStretch).toBe("auto");
    expect(resolved.spacing.stretch).toBe(layoutDefaults.spacing.stretch);
    expect(resolved.buildOpts.tracking).toMatchObject({ max: layoutDefaults.tracking.max });
  });

  it("passes usable values through untouched", () => {
    const resolved = resolve({
      tolerance: 9999,
      pretolerance: -1,
      hyphenPenalty: 50,
      adjDemerits: -200,
      emergencyStretch: 24,
      lastLineMinWidth: 0.5,
      lastLineFit: 0.25,
      expansion: { max: 0.04, shrink: 0.01, step: 0.0025 },
      spacing: { stretch: 3, shrink: 0.2, pull: 1, boundaryShrink: 0.5 },
      tracking: { max: 0.05, shrink: 0 },
    });
    expect(resolved.breakOpts).toMatchObject({
      tolerance: 9999,
      pretolerance: -1,
      adjDemerits: -200,
      emergencyStretch: 24,
      lastLineMinWidth: 0.5,
    });
    expect(resolved.buildOpts.hyphenPenalty).toBe(50);
    expect(resolved.buildOpts.lastLineFit).toBe(0.25);
    expect(resolved.expansion).toEqual({ max: 0.04, shrink: 0.01, step: 0.0025 });
    expect(resolved.spacing).toEqual({ stretch: 3, shrink: 0.2, pull: 1, boundaryShrink: 0.5 });
    expect(resolved.buildOpts.tracking).toEqual({ max: 0.05, shrink: 0 });
    // Infinite tolerances are ceilings that never bind, not unusable values.
    const open = resolve({ tolerance: Number.POSITIVE_INFINITY, pretolerance: -Infinity });
    expect(open.breakOpts.tolerance).toBe(Number.POSITIVE_INFINITY);
    expect(open.breakOpts.pretolerance).toBe(Number.NEGATIVE_INFINITY);
  });

  it("keeps a continuous expansion step and bounds a quantized one", () => {
    expect(resolve({ expansion: { step: 0 } }).expansion).toMatchObject({ step: 0 });
    // Every quantized step is sampled per run, so a vanishing one would mean
    // millions of measurements.
    expect(resolve({ expansion: { step: 1e-9 } }).expansion).toMatchObject({ step: 0.001 });
    // A negative step would walk the quantized search away from its target.
    expect(resolve({ expansion: { step: -0.005 } }).expansion).toMatchObject({ step: 0 });
    expect(resolve({ expansion: { step: 5 } }).expansion).toMatchObject({ step: 1 });
    expect(resolve({ expansion: { step: Number.POSITIVE_INFINITY } }).expansion).toMatchObject({
      step: 1,
    });
  });

  it("rejects a hanging-punctuation mode it does not know", () => {
    for (const mode of ["line-ends", "First-line", "", "true"]) {
      expect(resolve({ hangingPunctuation: mode }).protrusionCtx.hang, mode).toBe("line-end-only");
      expect(
        resolve({ hangingPunctuation: { edges: mode } }).protrusionCtx.hang,
        `edges: ${mode}`,
      ).toBe("line-end-only");
    }
    expect(resolve({ hangingPunctuation: null }).protrusionCtx.hang).toBe("line-end-only");
    // Every documented spelling still resolves.
    expect(resolve({ hangingPunctuation: false }).protrusionCtx.hang).toBe("none");
    expect(resolve({ hangingPunctuation: "none" }).protrusionCtx.hang).toBe("none");
    expect(resolve({ hangingPunctuation: "first-line" }).protrusionCtx.hang).toBe(
      "first-line-and-line-ends",
    );
    expect(resolve({ hangingPunctuation: "all-lines" }).protrusionCtx.hang).toBe(
      "all-line-edges",
    );
    expect(
      resolve({ hangingPunctuation: { edges: "all-line-edges" } }).protrusionCtx.hang,
    ).toBe("all-line-edges");
  });

  it("keeps the default characters for a side that is not a string", () => {
    const resolved = resolve({ hangingPunctuation: { characters: { start: 7, end: "." } } });
    expect(resolved.protrusionCtx.characters).toEqual({
      start: hangingCharacters.start,
      end: ".",
    });
    expect(
      resolve({ hangingPunctuation: { characters: null } }).protrusionCtx.characters,
    ).toEqual(hangingCharacters);
  });

  it("freezes the defaults all the way down", () => {
    expect(Object.isFrozen(layoutDefaults)).toBe(true);
    expect(Object.isFrozen(layoutDefaults.expansion)).toBe(true);
    expect(Object.isFrozen(layoutDefaults.spacing)).toBe(true);
    expect(Object.isFrozen(layoutDefaults.tracking)).toBe(true);
  });
});
