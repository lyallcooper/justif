import type { Page } from "@playwright/test";

/**
 * The page every DOM spec opens, test-e2e/fixture.html, and the few
 * operations most of them share. The `declare global` block types what the
 * fixture puts on `window`; it is ambient, so it covers every file under
 * test-e2e/, including those that import nothing from here.
 */

/** The controller surface these tests drive, mirroring `JustifyController`. */
export interface TestController {
  ready: Promise<void>;
  refresh(): void;
  rescan(targets?: Iterable<Element>): readonly HTMLElement[];
  applyLayoutOptions(config: object): void;
  destroy(): void;
  readonly managed: readonly Element[];
}

declare global {
  interface Window {
    __justif: {
      justify: (t: Iterable<Element> | Element, o?: object) => TestController;
      unjustify: (t: Iterable<Element>) => void;
      hyphenateEnUS: (w: string) => string[];
      /** The hanging-punctuation protrusion table object. */
      hangingPunctuation: Readonly<Record<string, unknown>>;
      /** The same characters as the set the table is derived from. */
      hangingCharacters: { readonly start: string; readonly end: string };
      /** Measured protrusion for a font, or undefined when unmeasurable. */
      opticalProtrusion: (spec: {
        family: string;
        style?: string;
        weight?: string;
        variantCaps?: string;
      }) => Record<string, { l?: number; r?: number }> | undefined;
      controller: TestController | null;
    };
    /**
     * Fixture-defined line reader (see fixture.html): reconstructs visual
     * lines from rendered word rects + .justif-hyphen rects. Each line's
     * `texts` are ordered by left position — rect tops carry sub-pixel
     * noise (WebKit reports a line's first word ~0.006px lower than its
     * siblings), so top order is not reading order. `contentRight` is the
     * true content edge (border-box right minus padding/border). Hyphen
     * entries appear in `texts` as "-".
     */
    __justifLines: (root: Element) => {
      contentRight: number;
      lines: Array<{ top: number; left: number; right: number; texts: string[] }>;
    };
    /**
     * Lines of a paragraph containing ATOMIC OBJECTS, read from the rendered
     * segments instead of from word rects (see fixture.html): an object's own
     * text sits at tops of its own, and its box is taller than the text
     * beside it, so the word reader's top clustering stops finding lines.
     */
    __justifObjectLines: (root: Element) => {
      contentRight: number;
      lines: Array<{
        left: number;
        right: number;
        objects: number;
        segments: number;
        /** A segment of this MODEL line started back at the margin: the
         * engine broke where justif did not. */
        fragmented: boolean;
      }>;
      objects: Array<{ width: number; line: number }>;
    };
    __ready: boolean;
    /** Nonstandard find-in-page (all three engines implement it). */
    find(
      needle: string,
      caseSensitive?: boolean,
      backwards?: boolean,
      wrap?: boolean,
    ): boolean;
  }
}

export async function openFixture(page: Page): Promise<void> {
  await page.goto("/test-e2e/fixture.html");
  await page.waitForFunction(() => window.__ready === true);
}

export async function enhance(page: Page, options: object, selector = "#host p"): Promise<void> {
  await page.evaluate(
    async ([opts, sel]) => {
      const j = window.__justif;
      j.controller?.destroy();
      j.controller = j.justify(document.querySelectorAll(sel as string), {
        ...(opts as object),
        hyphenate: (opts as { hyphenate?: boolean }).hyphenate ? j.hyphenateEnUS : undefined,
        protrusion:
          (opts as { protrusion?: unknown }).protrusion === "hanging"
            ? j.hangingPunctuation
            : (opts as { protrusion?: boolean }).protrusion,
      });
      await j.controller.ready;
    },
    [options, selector] as const,
  );
}

/**
 * Resolve once `selector`'s subtree has stopped mutating: its innerHTML is
 * unchanged across two samples ~120ms apart. The measured wrap-guarantee
 * corrections queued by resizes or off-screen content land in trailing rAF
 * slices, so "settled" is a fact about the DOM, not a fixed delay. Bounded:
 * proceeds after ~2s even if the DOM never goes quiet — the assertions that
 * follow then judge whatever state it is in.
 */
export async function waitForQuiescence(page: Page, selector = "#host"): Promise<void> {
  await page.evaluate(async (sel) => {
    const el = document.querySelector(sel);
    if (el === null) return;
    // Two frames head start: lets already-queued observer/rAF slices begin,
    // so the first sample doesn't read a pre-correction DOM as "settled".
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
    const deadline = performance.now() + 2000;
    let prev = el.innerHTML;
    while (performance.now() < deadline) {
      await new Promise((r) => setTimeout(r, 120));
      const cur = el.innerHTML;
      if (cur === prev) return;
      prev = cur;
    }
  }, selector);
}
