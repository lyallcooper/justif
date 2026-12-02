import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearMeasureCache,
  collectDomMeasurements,
  type FontSpec,
  fontSpecOf,
  measureWidth,
} from "../src/dom/measure.js";

/**
 * Just enough DOM for measure.ts to run in Node: a canvas whose advances are
 * 7px per code unit, and probe elements whose rendered width is 10px per code
 * unit, so a test can tell which path produced a cached width.
 */
const CANVAS_PX = 7;
const DOM_PX = 10;

class FakeStyle {
  [property: string]: unknown;
  cssText = "";
  setProperty(name: string, value: string): void {
    this[name] = value;
  }
  getPropertyValue(name: string): string {
    const value = this[name];
    return typeof value === "string" ? value : "";
  }
}

class FakeElement {
  style = new FakeStyle();
  textContent = "";
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }
  remove(): void {
    if (this.parent === null) return;
    this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  getBoundingClientRect(): { width: number } {
    return { width: this.textContent.length * DOM_PX };
  }
  getContext(): unknown {
    const ctx: Record<string, unknown> = {
      font: "",
      direction: "ltr",
      letterSpacing: "0px",
      wordSpacing: "0px",
      fontKerning: "auto",
      fontVariantCaps: "normal",
      measureText: (text: string) => ({ width: text.length * CANVAS_PX }),
    };
    return ctx;
  }
}

const fakeDocument = {
  body: new FakeElement(),
  createElement: () => new FakeElement(),
};

function specWith(properties: Record<string, string> = {}): FontSpec {
  const style: Record<string, string> = {
    fontStyle: "normal",
    fontWeight: "400",
    fontSize: "16px",
    fontFamily: "Test",
    letterSpacing: "normal",
    wordSpacing: "0px",
    fontStretch: "100%",
    fontVariationSettings: "normal",
    hyphens: "manual",
    direction: "ltr",
    textTransform: "none",
  };
  const computed: Record<string, string> = { ...properties };
  return fontSpecOf({
    ...style,
    getPropertyValue: (name: string) => computed[name] ?? "",
  } as unknown as CSSStyleDeclaration);
}

/** The cache's global ceiling, mirrored from measure.ts. */
const MAX_CACHED_WIDTHS = 150_000;

beforeAll(() => {
  vi.stubGlobal("document", fakeDocument);
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  clearMeasureCache();
});

describe("width cache trimming", () => {
  it("survives crossing the cap in the middle of a DOM-probe flush", () => {
    const plain = specWith();
    const caps = specWith({ "font-variant-caps": "small-caps" });
    const oldstyle = specWith({ "font-variant-numeric": "oldstyle-nums" });
    // Land the counter a few entries short of the cap so that the flush's own
    // writes are what cross it, whatever the discovery pass caches on the way.
    for (let short = 0; short <= 6; short++) {
      clearMeasureCache();
      for (let i = 0; i < MAX_CACHED_WIDTHS - short; i++) measureWidth(`w${i}`, plain);
      expect(() =>
        collectDomMeasurements(() => {
          measureWidth("alpha", caps);
          measureWidth("be", caps);
          measureWidth("gamma", oldstyle);
          measureWidth("de", oldstyle);
        }),
      ).not.toThrow();
      // Every probed width is the DOM's, not a canvas estimate.
      expect(measureWidth("alpha", caps)).toBe(5 * DOM_PX);
      expect(measureWidth("gamma", oldstyle)).toBe(5 * DOM_PX);
      expect(measureWidth("de", oldstyle)).toBe(2 * DOM_PX);
    }
  });
});
