import { expect, type Page, test } from "@playwright/test";

/**
 * Load the demo as a first-time visitor would, after the caller has cleared
 * the saved parameters. It must be a NAVIGATION and not a reload: Firefox
 * restores form control state across a reload, while fresh responsive
 * defaults must start from the authored controls rather than a prior visit.
 */
async function freshVisit(page: Page): Promise<void> {
  await page.goto("/demo/");
  await page.waitForFunction(() => !document.documentElement.classList.contains("fonts-loading"));
}

/**
 * Add a stylesheet once the document is parsed but before the demo's module
 * script runs (readyState turns "interactive" ahead of deferred scripts), so
 * the page starts up under it as it would under a user or platform setting.
 */
async function addStyleBeforeScripts(page: Page, css: string): Promise<void> {
  await page.addInitScript((text) => {
    document.addEventListener("readystatechange", () => {
      if (document.readyState !== "interactive") return;
      const style = document.createElement("style");
      style.textContent = text;
      document.head.append(style);
    });
  }, css);
}

/**
 * Choose a sample from the menu and wait until the columns show it. Each
 * text is a module of its own that the page fetches on demand, so the swap
 * lands after a network round trip rather than within the change event.
 */
async function selectSample(page: Page, sample: string): Promise<void> {
  const module = new URL(`../demo/samples/${sample}.js`, import.meta.url).href;
  const html: string = (await import(module)).default;
  await page.selectOption("#sample", sample);
  await page.waitForFunction((markup) => {
    const expected = document.createElement("div");
    expected.innerHTML = markup;
    return document.getElementById("native")!.textContent === expected.textContent;
  }, html);
}

interface DemoFace {
  family: string;
  file: string;
  style: string;
  weight: string;
}

/** Every face the demo serves, from the manifest the font build writes. */
async function fontFaces(): Promise<DemoFace[]> {
  const module = new URL("../demo/fonts/manifest.js", import.meta.url).href;
  const { FAMILIES } = (await import(module)) as { FAMILIES: Array<{ faces: DemoFace[] }> };
  return FAMILIES.flatMap((family) => family.faces);
}

test.describe("without JavaScript", () => {
  test.use({ javaScriptEnabled: false });

  test("explains that the demo requires JavaScript", async ({ page }) => {
    await page.goto("/demo/");

    await expect(page.getByRole("alert")).toContainText("Hello!");
  });
});

test("favicon SVG adapts to the preferred color scheme", async ({ page }) => {
  await page.goto("/demo/");
  const icon = page.locator('link[rel="icon"]');
  await expect(icon).toHaveCount(1);
  await expect(icon).toHaveAttribute("href", "./favicon.svg?v=2");

  const renderedColors = () =>
    page.evaluate(() => ({
      background: getComputedStyle(document.getElementById("Rounded-Rectangle")!).fill,
      mark: getComputedStyle(document.getElementById("J")!).fill,
    }));

  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/demo/favicon.svg?v=2");
  expect(await renderedColors()).toEqual({
    background: "rgb(255, 255, 255)",
    mark: "rgb(0, 0, 0)",
  });

  await page.emulateMedia({ colorScheme: "dark" });
  await page.reload();
  expect(await renderedColors()).toEqual({
    background: "rgb(0, 0, 0)",
    mark: "rgb(255, 255, 255)",
  });
});

test("appearance control supports system, light, and dark modes", async ({ page }) => {
  const root = page.locator("html");
  const background = () => root.evaluate((el) => getComputedStyle(el).backgroundColor);

  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/demo/");
  await expect(root).toHaveAttribute("data-theme", "system");
  expect(await background()).toBe("rgb(18, 18, 16)");

  await page.click("#dock-toggle");
  await expect(page.locator("#theme-system")).toHaveAttribute("aria-pressed", "true");
  await page.click("#theme-light");
  await expect(root).toHaveAttribute("data-theme", "light");
  expect(await background()).toBe("rgb(255, 255, 255)");

  await page.reload();
  await expect(root).toHaveAttribute("data-theme", "light");
  expect(await background()).toBe("rgb(255, 255, 255)");

  await page.click("#dock-toggle");
  await page.click("#theme-dark");
  await expect(root).toHaveAttribute("data-theme", "dark");
  expect(await background()).toBe("rgb(18, 18, 16)");

  await page.click("#theme-system");
  await page.emulateMedia({ colorScheme: "light" });
  expect(await background()).toBe("rgb(255, 255, 255)");
  await page.emulateMedia({ colorScheme: "dark" });
  expect(await background()).toBe("rgb(18, 18, 16)");
});

test("the browser's theme colour matches the page in every appearance", async ({ page }) => {
  // The colour a browser would tint its chrome with, next to the page's own.
  const colours = () =>
    page.evaluate(() => {
      const active = [
        ...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'),
      ].filter((meta) => matchMedia(meta.media || "all").matches);
      const probe = document.createElement("i");
      document.body.append(probe);
      const resolved = active.map((meta) => {
        probe.style.color = meta.content;
        return getComputedStyle(probe).color;
      });
      probe.remove();
      return { theme: resolved, page: getComputedStyle(document.documentElement).backgroundColor };
    });
  const expectMatch = () =>
    expect
      .poll(async () => {
        const { theme, page: background } = await colours();
        return theme.length === 1 && theme[0] === background
          ? "match"
          : JSON.stringify({ theme, background });
      })
      .toBe("match");

  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/demo/");
  await expectMatch();
  await page.emulateMedia({ colorScheme: "dark" });
  await expectMatch();

  await page.click("#dock-toggle");
  await page.click("#theme-light");
  await expectMatch();
  await page.emulateMedia({ colorScheme: "light" });
  await page.click("#theme-dark");
  await expectMatch();
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expectMatch();
  await page.click("#dock-toggle");
  await page.click("#theme-system");
  await expectMatch();
});

test("drawer controls form compact responsive rows", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/demo/");
  await page.click("#dock-toggle");

  const layout = await page.evaluate(() => {
    const rect = (selector: string) => {
      const element = document.querySelector(selector)!;
      const label = element.closest("label") ?? element;
      const { left, right, top, bottom } = label.getBoundingClientRect();
      return { left, right, top, bottom };
    };
    return {
      sample: rect("#sample"),
      typeface: rect("#font"),
      width: rect("#measure"),
      hyphenation: rect("#hyphenate"),
      protrusion: rect("#protrusion"),
      hanging: rect("#hangpunct"),
      pretty: rect("#pretty"),
      blur: rect("#blur"),
    };
  });

  expect(Math.abs(layout.sample.top - layout.typeface.top)).toBeLessThan(1);
  expect(layout.sample.right).toBeLessThan(layout.typeface.left);
  expect(layout.width.top).toBeGreaterThan(layout.sample.bottom);
  expect(Math.abs(layout.width.left - layout.sample.left)).toBeLessThan(1);
  expect(Math.abs(layout.width.right - layout.typeface.right)).toBeLessThan(1);
  expect(Math.abs(layout.protrusion.top - layout.hyphenation.top)).toBeLessThan(1);
  expect(layout.hanging.top).toBeGreaterThan(layout.hyphenation.bottom);
  expect(Math.abs(layout.pretty.top - layout.blur.top)).toBeLessThan(1);
});

test("open drawer leaves the bottom of the sample scrollable", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/demo/");
  await page.click("#dock-toggle");
  await selectSample(page, "frankenstein");

  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  const geometry = await page.evaluate(() => ({
    articleBottom: document.querySelector("#enhanced")!.getBoundingClientRect().bottom,
    dockTop: document.querySelector("#dock")!.getBoundingClientRect().top,
    scrollable: document.documentElement.scrollHeight > window.innerHeight,
  }));

  expect(geometry.scrollable).toBe(true);
  expect(geometry.articleBottom).toBeLessThan(geometry.dockTop);
});

test("opening the drawer preserves the current sample viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/demo/");
  await page.click("#dock-toggle");
  await selectSample(page, "frankenstein");
  await page.click("#dock-toggle");
  await page.evaluate(() => window.scrollTo(0, 360));

  const viewportBefore = await page.evaluate(() => {
    const paragraph = [...document.querySelectorAll("#enhanced > p")].find((element) => {
      const { top } = element.getBoundingClientRect();
      return top >= 0 && top < innerHeight;
    });
    return {
      scrollY: window.scrollY,
      paragraphTop: paragraph?.getBoundingClientRect().top ?? null,
    };
  });

  await page.click("#dock-toggle");
  await page.waitForTimeout(250);
  const viewportAfter = await page.evaluate(() => {
    const paragraph = [...document.querySelectorAll("#enhanced > p")].find((element) => {
      const { top } = element.getBoundingClientRect();
      return top >= 0 && top < innerHeight;
    });
    return {
      scrollY: window.scrollY,
      paragraphTop: paragraph?.getBoundingClientRect().top ?? null,
    };
  });

  expect(viewportAfter.scrollY).toBe(viewportBefore.scrollY);
  expect(viewportAfter.paragraphTop).toBeCloseTo(viewportBefore.paragraphTop!, 1);
});

test("specimen sample sets its opening lines beside the drop cap", async ({ page }) => {
  await page.goto("/demo/");
  await page.click("#dock-toggle");
  await selectSample(page, "specimen");

  // The drop-cap paragraph is enhanced, not declined: the leading-element
  // float path accepts it.
  const para = page.locator("#enhanced > p.has-dropcap");
  await expect(para).toHaveCount(1);
  await expect(para).toHaveAttribute("data-justif", "", { timeout: 15_000 });

  // The ornament is drawn by the inline SVG rather than set as text, so what
  // guards against a bare fallback letter is the art itself: a real path,
  // covering the group's box, over a letter painted transparent.
  const art = await para.evaluate((p) => {
    const svg = p.querySelector<SVGSVGElement>(".dropcap-group svg.dropcap-art");
    if (svg === null) return null;
    return {
      pathLength: svg.querySelector("path")?.getAttribute("d")?.length ?? 0,
      letterColor: getComputedStyle(p.querySelector(".dropcap")!).color,
    };
  });
  expect(art).not.toBeNull();
  expect(art!.pathLength).toBeGreaterThan(1000);
  expect(art!.letterColor).toBe("rgba(0, 0, 0, 0)");

  const geometry = await para.evaluate((p) => {
    const float = p.querySelector(".dropcap-group")!.getBoundingClientRect();
    const range = document.createRange();
    const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    let besideFloat = 0;
    let belowFloatAtMargin = 0;
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
      if ((n.parentElement as HTMLElement).closest(".dropcap-group") !== null) continue;
      const re = /\S+/g;
      let m;
      while ((m = re.exec(n.nodeValue ?? "")) !== null) {
        range.setStart(n, m.index);
        range.setEnd(n, m.index + m[0].length);
        const r = range.getClientRects()[0];
        if (r === undefined || r.width <= 0) continue;
        if (r.top < float.bottom - 4 && r.left > float.right - 4) besideFloat++;
        else if (r.top >= float.bottom - 4 && r.left < float.left + float.width * 0.5) {
          belowFloatAtMargin++;
        }
      }
    }
    return { besideFloat, belowFloatAtMargin };
  });
  // Opening lines set beside the initial; the paragraph resumes at the
  // margin once the float ends.
  expect(geometry.besideFloat).toBeGreaterThan(8);
  expect(geometry.belowFloatAtMargin).toBeGreaterThan(4);

  // The initial fills its box exactly. This used to rest on the face's
  // metrics (ascent 80%, descent 0) plus a strut fallback pinning the
  // baseline, because engines disagreed about which font struts the line.
  // The art is sized and positioned against the box itself now, so the fit
  // is pure geometry and no half-leading can shift it inside the plate.
  const fit = await para.evaluate((p) => {
    const group = p.querySelector(".dropcap-group")!;
    const art = group.querySelector("svg.dropcap-art")!;
    const g = group.getBoundingClientRect();
    const a = art.getBoundingClientRect();
    return {
      dxLeft: a.left - g.left,
      dyTop: a.top - g.top,
      dxRight: g.right - a.right,
      dyBottom: g.bottom - a.bottom,
    };
  });
  expect(Math.abs(fit.dxLeft)).toBeLessThan(1);
  expect(Math.abs(fit.dyTop)).toBeLessThan(1);
  expect(Math.abs(fit.dxRight)).toBeLessThan(1);
  expect(Math.abs(fit.dyBottom)).toBeLessThan(1);

  // The native column shows the same structure for comparison.
  await expect(page.locator("#native > p.has-dropcap .dropcap")).toHaveText("T");
});

test("the drop cap sinks three to five lines with the measure", async ({ page }) => {
  await page.goto("/demo/");
  await page.click("#dock-toggle");
  await selectSample(page, "specimen");

  // Lines of paragraph text set beside the initial, counted from the float's
  // own box rather than the requested size, so this measures what the reader
  // sees. The drop cap scales off the measure alone, so the native pane is
  // enough and there is no justification pass to wait on.
  const linesBeside = async (measureEm: number) => {
    await page.locator("#measure").fill(String(measureEm));
    return page.locator("#native > p.has-dropcap").evaluate((p) => {
      const group = p.querySelector(".dropcap-group")!;
      const ink = group.getBoundingClientRect();
      const tops = new Set<number>();
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
        if ((n.parentElement as HTMLElement).closest(".dropcap-group") !== null) continue;
        const range = document.createRange();
        range.selectNodeContents(n);
        for (const rect of range.getClientRects()) {
          if (rect.width > 0) tops.add(Math.round(rect.top));
        }
      }
      return [...tops].filter((top) => top < ink.bottom - 2).length;
    });
  };

  // Sampled inside each band rather than at its edge, so retuning the
  // thresholds does not have to mean retuning the test.
  expect(await linesBeside(14)).toBe(3);
  expect(await linesBeside(20)).toBe(4);
  expect(await linesBeside(30)).toBe(5);
});

test("the drop cap keeps its step when the text is re-justified", async ({ page }) => {
  await page.goto("/demo/");
  await page.waitForFunction(() => !document.documentElement.classList.contains("fonts-loading"));
  await page.click("#dock-toggle");
  // Install the sample at the five-line step, then step DOWN to three: the
  // justified column renders a CLONE of the authored float, so the narrower
  // step reaches only the clone, and the re-justify below rebuilds that clone
  // from an original still carrying the wide one.
  await page.locator("#measure").fill("30");
  await selectSample(page, "specimen");
  await page.locator("#measure").fill("14");

  const dropCapHeight = (pane: string) =>
    page
      .locator(`#${pane} > p.has-dropcap .dropcap-group`)
      .evaluate((el) => Math.round(el.getBoundingClientRect().height));

  // Both panes read the same measure, so their initials are the same size —
  // and the browser pane, which nothing rewrites, is the reference.
  const authored = await dropCapHeight("native");
  await expect.poll(() => dropCapHeight("enhanced")).toBe(authored);

  // Toggling any layout feature re-justifies; so does changing the typeface.
  await page.click("#protrusion");
  await expect.poll(() => dropCapHeight("enhanced")).toBe(authored);
  await page.selectOption("#font", "'Coelacanth'");
  await expect.poll(() => dropCapHeight("enhanced")).toBe(authored);
});

test("short Alice excerpt is available as a sample", async ({ page }) => {
  await page.goto("/demo/");
  await page.click("#dock-toggle");
  await selectSample(page, "aliceExcerpt");

  await expect(page.locator("#native > p")).toHaveCount(3);
  await expect(page.locator("#enhanced > p")).toHaveCount(3);
  await expect(page.locator("#native > p").first()).toContainText(
    "“Perhaps it doesn’t understand English,”",
  );
});

test("long-paragraph stress sample is one very long paragraph", async ({ page }) => {
  await page.goto("/demo/");
  await page.click("#dock-toggle");
  await selectSample(page, "longParagraph");

  await expect(page.locator("#native > p")).toHaveCount(1);
  await expect(page.locator("#enhanced > p")).toHaveCount(1);
  await expect(page.locator("#enhanced > p")).toHaveAttribute("data-justif", "", {
    timeout: 15_000,
  });
  await expect(page.locator("#native br")).toHaveCount(0);
  await expect(page.locator("#native > p")).toContainText("theyre all so different Boylan");
  expect(
    await page
      .locator("#native")
      .evaluate((element) => (element.textContent ?? "").trim().split(/\s+/).length),
  ).toBe(4_401);
});

test("flicker mode places the fleuron below both text layers", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto("/demo/");
  await page.click("#dock-toggle");
  await selectSample(page, "longParagraph");
  await expect(page.locator("#enhanced > p")).toHaveAttribute("data-justif", "", {
    timeout: 15_000,
  });
  await page.click("#view-flicker");

  const geometry = await page.evaluate(() => {
    const panes = [...document.querySelectorAll<HTMLElement>(".pane")];
    const ornament = document.querySelector<HTMLElement>(".ornament")!;
    const [browserPane, justifPane] = panes;
    if (!browserPane || !justifPane) {
      throw new Error(`Expected two panes, found ${panes.length}`);
    }
    return {
      browserBottom: browserPane.getBoundingClientRect().bottom,
      justifBottom: justifPane.getBoundingClientRect().bottom,
      fleuronTop: ornament.getBoundingClientRect().top,
    };
  });
  expect(
    geometry.fleuronTop - Math.max(geometry.browserBottom, geometry.justifBottom),
    JSON.stringify(geometry),
  ).toBeGreaterThan(0);

  await page.click("#view-side");
  expect(
    await page.locator(".panes").evaluate((element: HTMLElement) => element.style.minHeight),
  ).toBe("");
});

test("each sample's text is fetched only when it is shown", async ({ page }) => {
  const fetched: string[] = [];
  page.on("request", (request) => {
    const match = /\/demo\/samples\/([^/]+)\.js$/.exec(new URL(request.url()).pathname);
    if (match) fetched.push(match[1]!);
  });
  await freshVisit(page);
  expect(fetched).toEqual(["aliceExcerpt"]);

  await page.click("#dock-toggle");
  await selectSample(page, "tale");
  expect(fetched).toEqual(["aliceExcerpt", "tale"]);

  // A returning visitor's saved sample is fetched in place of the default.
  fetched.length = 0;
  await freshVisit(page);
  await expect(page.locator("#sample")).toHaveValue("tale");
  expect(fetched).toEqual(["tale"]);
});

test("a sample that cannot be fetched leaves the shown one in place", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await freshVisit(page);
  await page.route("**/demo/samples/tale.js", (route) => route.abort());
  await page.click("#dock-toggle");

  await page.selectOption("#sample", "tale");
  await expect(page.locator("#sample")).toHaveValue("aliceExcerpt");
  await expect(page.locator("#native > p").first()).toContainText(
    "Perhaps it doesn’t understand English",
  );
  await expect(page.locator("#enhanced > p").first()).toContainText(
    "Perhaps it doesn’t understand English",
  );
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem("justif-demo-params")!).sample),
  ).toBe("aliceExcerpt");
  expect(errors.length).toBeGreaterThan(0);
});

test("a saved sample that cannot be fetched opens the default one", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("justif-demo-params", JSON.stringify({ sample: "tale" }));
  });
  await page.route("**/demo/samples/tale.js", (route) => route.abort());
  await freshVisit(page);

  await expect(page.locator("#sample")).toHaveValue("aliceExcerpt");
  await expect(page.locator("#enhanced > p").first()).toHaveAttribute("data-justif", "");
  await expect(page.locator("#enhanced > p").first()).toContainText(
    "Perhaps it doesn’t understand English",
  );
  // The saved choice is kept for a visit that can fetch it.
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem("justif-demo-params")!).sample),
  ).toBe("tale");
});

test("Frankenstein excerpt is available as a sample", async ({ page }) => {
  await page.goto("/demo/");
  await page.click("#dock-toggle");

  await selectSample(page, "frankenstein");
  await expect(page.locator("#native > p")).toHaveCount(6);
  await expect(page.locator("#enhanced > p")).toHaveCount(6);
  await expect(page.locator("#native > p").first()).toContainText(
    "It was on a dreary night of November",
  );
});

test("RFC 2324 is available as a quoted technical sample", async ({ page }) => {
  await page.goto("/demo/");
  await page.click("#dock-toggle");

  await selectSample(page, "rfc2324");
  await expect(page.locator("#native > p")).toHaveCount(7);
  await expect(page.locator("#enhanced > p")).toHaveCount(7);
  await expect(page.locator("#native > p").first()).toContainText(
    "“There is coffee all over the world",
  );
  await expect(page.locator("#native")).toContainText("418 I’m a teapot");
  await expect(page.locator("#native code")).toHaveCount(2);
  await expect(page.locator("#native .smcp").filter({ hasText: "htcpcp" })).not.toHaveCount(0);
  await expect(page.locator("#native .smcp").filter({ hasText: "http" })).not.toHaveCount(0);
});

test("sample menu groups entries by type", async ({ page }) => {
  await page.goto("/demo/");

  expect(
    await page
      .locator("#sample optgroup")
      .evaluateAll((groups) => groups.map((group) => group.getAttribute("label"))),
  ).toEqual(["Prose", "Technical", "Typography", "Other scripts"]);
  await expect(page.locator('#sample optgroup[label="Prose"] option')).toHaveCount(5);
  await expect(page.locator('#sample optgroup[label="Technical"] option')).toHaveCount(3);
  await expect(page.locator('#sample optgroup[label="Typography"] option')).toHaveCount(1);
});

test("feature showcase combines floats and inline objects", async ({ page }) => {
  await page.goto("/demo/");
  await page.click("#dock-toggle");
  await selectSample(page, "showcase");

  await expect(page.locator("#enhanced > p")).toHaveCount(3);
  await expect(page.locator("#enhanced > p[data-justif]")).toHaveCount(3);
  await expect(page.locator("#enhanced .float-card-start")).toHaveCSS("float", "inline-start");
  await expect(page.locator("#enhanced .float-card-end")).toHaveCSS("float", "inline-end");
  await expect(page.locator("#enhanced .float-card-start")).toHaveCSS(
    "margin-inline-end",
    /^[1-9]/,
  );
  await expect(page.locator("#enhanced .float-card-end")).toHaveCSS(
    "margin-inline-start",
    /^[1-9]/,
  );
  await expect(page.locator("#enhanced math")).toHaveCount(2);
  await expect(page.locator("#enhanced .object-chip")).toHaveCount(2);
  await expect(page.locator("#enhanced .object-chip").first()).toHaveCSS("display", "inline-block");

  const sweep = await page.evaluate(async () => {
    const measure = document.getElementById("measure") as HTMLInputElement;
    const paragraph = document.querySelector<HTMLElement>("#enhanced > p:nth-child(2)")!;
    const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const widths = [12.5, 16, 20, 21.5, 24, 26.5, 27.5, 30];
    let minimum = { gap: Infinity, width: 0, pair: "", segments: ["", ""] };
    let narrowCardFontSize = 0;
    let wideCardFontSize = 0;
    const unstable: number[] = [];
    const trappedBelowFloat: Array<{
      width: number;
      shortfall: number;
      floatBottom: number;
      lines: Array<{ top: number; right: number }>;
    }> = [];
    for (const width of widths) {
      measure.value = String(width);
      measure.dispatchEvent(new Event("input", { bubbles: true }));
      for (let i = 0; i < 12; i++) await frame();
      const first = paragraph.innerHTML;
      for (let i = 0; i < 8; i++) await frame();
      if (paragraph.innerHTML !== first) unstable.push(width);
      const cardFontSize = parseFloat(
        getComputedStyle(paragraph.querySelector(".float-card-end")!).fontSize,
      );
      if (width === 12.5) narrowCardFontSize = cardFontSize;
      if (width === 16) wideCardFontSize = cardFontSize;
      const float = paragraph.querySelector<HTMLElement>(".float-card-end")!;
      const floatStyle = getComputedStyle(float);
      const floatBottom =
        float.getBoundingClientRect().bottom + (parseFloat(floatStyle.marginBottom) || 0);
      for (const segment of paragraph.querySelectorAll<HTMLElement>(".justif-seg")) {
        const walker = document.createTreeWalker(segment, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          const text = node.nodeValue ?? "";
          for (let i = 1; i + 1 < text.length; i++) {
            if (text[i] !== " ") continue;
            const before = document.createRange();
            before.setStart(node, i - 1);
            before.setEnd(node, i);
            const after = document.createRange();
            after.setStart(node, i + 1);
            after.setEnd(node, i + 2);
            const beforeRect = before.getBoundingClientRect();
            const afterRect = after.getBoundingClientRect();
            if (Math.abs(beforeRect.top - afterRect.top) >= 0.5) continue;
            const gap = afterRect.left - beforeRect.right;
            if (gap >= minimum.gap) continue;
            minimum = {
              gap,
              width,
              pair: text.slice(Math.max(0, i - 12), Math.min(text.length, i + 13)),
              segments: [segment.getAttribute("style") ?? "", segment.getAttribute("style") ?? ""],
            };
          }
        }
      }
      const paragraphRect = paragraph.getBoundingClientRect();
      const style = getComputedStyle(paragraph);
      const contentRight =
        paragraphRect.right -
        (parseFloat(style.borderRightWidth) || 0) -
        (parseFloat(style.paddingRight) || 0);
      const lines: Array<{ top: number; right: number }> = [];
      for (const segment of paragraph.querySelectorAll<HTMLElement>(".justif-seg")) {
        const rect = segment.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        let line = lines.find((candidate) => Math.abs(candidate.top - rect.top) < 1);
        if (line === undefined) {
          line = { top: rect.top, right: rect.right };
          lines.push(line);
        } else line.right = Math.max(line.right, rect.right);
      }
      lines.sort((a, b) => a.top - b.top);
      const fullLinesBelow = lines.filter(
        (line, index) => line.top >= floatBottom + 0.5 && index < lines.length - 1,
      );
      const shortfall = Math.max(0, ...fullLinesBelow.map((line) => contentRight - line.right));
      if (shortfall > 10) {
        trappedBelowFloat.push({
          width,
          shortfall,
          floatBottom,
          lines: fullLinesBelow,
        });
      }
    }
    return { minimum, unstable, trappedBelowFloat, narrowCardFontSize, wideCardFontSize };
  });
  expect(sweep.unstable).toEqual([]);
  expect(sweep.trappedBelowFloat).toEqual([]);
  expect(sweep.narrowCardFontSize).toBeLessThan(sweep.wideCardFontSize * 0.8);
  expect(sweep.minimum.gap, JSON.stringify(sweep)).toBeGreaterThan(1.9);
});

test("technical and specimen samples preserve their showcase markup", async ({ page }) => {
  await page.goto("/demo/");
  await page.click("#dock-toggle");

  await selectSample(page, "tech");
  await expect(page.locator("#native > p")).toHaveCount(3);
  await expect(page.locator("#enhanced > pre")).toHaveCount(1);
  await expect(page.locator("#enhanced > pre")).not.toHaveAttribute("data-justif");
  await expect(page.locator("#native")).toContainText("getBoundingClientRect()");

  await selectSample(page, "specimen");
  await expect(page.locator("#native > p")).toHaveCount(4);
  await expect(page.locator("#native .smcp")).toHaveCount(3);
  await expect(page.locator("#native em")).toHaveCount(1);
  await expect(page.locator("#native strong")).toHaveCount(1);
  await expect(page.locator("#native a")).toHaveCount(1);
  await expect(page.locator("#native")).toContainText("Fig. 7");
  await expect(page.locator("#native")).toContainText("un­com­pro­mis­ing");
});

test("gap highlights use a symmetric grayscale ramp", async ({ page }) => {
  await page.goto("/demo/");
  await page.click("#dock-toggle");

  // Loose and tight spaces share one mark; only its opacity varies.
  const palette = () =>
    page.evaluate(() => {
      const swatch = document.createElement("span");
      swatch.className = "gapmark";
      document.body.append(swatch);
      const background = getComputedStyle(swatch, "::after").backgroundColor;
      swatch.remove();
      return background;
    });

  await page.click("#theme-light");
  expect(await palette()).toBe("rgb(0, 0, 0)");

  await page.check("#deviation");
  await page.locator(".gapmark").first().waitFor();
  const ramp = await page
    .locator(".gapmark")
    .first()
    .evaluate((mark: HTMLElement) => ({
      opacity: Number(mark.style.opacity),
      deviation: Number(mark.title.match(/([+-]?\d+)%/)![1]) / 100,
      hostHeight: mark.getBoundingClientRect().height,
      boxHeight: parseFloat(getComputedStyle(mark, "::after").height),
      boxTop: parseFloat(getComputedStyle(mark, "::after").top),
    }));
  const ratio = 1 + ramp.deviation;
  const magnitude = ratio > 0 ? Math.max(ratio, 1 / ratio) : Infinity;
  const expectedOpacity = Math.min(1, (magnitude - 1.3) / (3 - 1.3));
  expect(Math.abs(ramp.opacity - expectedOpacity)).toBeLessThan(0.02);

  const intensity = (widthRatio: number) =>
    Math.min(1, (Math.max(widthRatio, 1 / widthRatio) - 1.3) / (3 - 1.3));
  expect(intensity(3)).toBe(1);
  expect(intensity(1 / 3)).toBe(1);
  expect(intensity(2.41)).toBeLessThan(1);
  expect(ramp.boxHeight / ramp.hostHeight).toBeCloseTo(0.7, 2);
  expect(ramp.boxTop / ramp.hostHeight).toBeCloseTo(0.5, 2);

  await page.click("#theme-dark");
  expect(await palette()).toBe("rgb(255, 255, 255)");
});

test("metrics read the drop cap as neither a word space nor a line", async ({ page }) => {
  await page.goto("/demo/");
  await page.click("#dock-toggle");
  await selectSample(page, "specimen");
  await page.check("#deviation");

  const rows = page.locator("#metrics table").nth(1).locator("tbody tr");
  const loosest = rows.nth(3).locator("td").nth(1);
  await expect(rows.nth(3).locator("th")).toHaveText("loosest space");
  // The float is 0.8em of a 6.75em initial wide — the better part of the
  // measure. Counted as a space it dwarfs every real one (it reported around
  // +2300%, in both columns at once), so any plausible word space is proof
  // enough that the initial is not one. Polled: the row holds a placeholder
  // until the first analysis lands.
  await expect
    .poll(async () => Number((await loosest.textContent())!.match(/\d+/)?.[0] ?? NaN), {
      timeout: 15_000,
    })
    .toBeLessThan(500);

  // Nor does the drop cap collect a deviation mark of its own.
  const marksOverFloat = await page.locator("#enhanced").evaluate((article) => {
    const float = article.querySelector(".dropcap-group")!.getBoundingClientRect();
    return [...article.querySelectorAll(".gapmark")].filter((mark) => {
      const r = mark.getBoundingClientRect();
      return (
        r.right > float.left + 1 &&
        r.left < float.right - 1 &&
        r.bottom > float.top + 1 &&
        r.top < float.bottom - 1
      );
    }).length;
  });
  expect(marksOverFloat).toBe(0);

  // The initial and its hanging quote sit outside the flow, so neither adds
  // a line to the count: it matches the body lines a reader can count.
  // Retried until it holds: the table is re-analysed a moment after the text
  // changes, and until then it still describes the sample shown before.
  await expect(async () => {
    const counts = await page.evaluate(() => {
      const bodyLines = (article: Element) => {
        const range = document.createRange();
        let total = 0;
        for (const p of article.querySelectorAll("p")) {
          const tops: number[] = [];
          const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
          for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
            const parent = n.parentElement!;
            if (parent.closest(".dropcap-group") !== null) continue;
            const re = /\S+/g;
            let m;
            while ((m = re.exec(n.nodeValue ?? "")) !== null) {
              range.setStart(n, m.index);
              range.setEnd(n, m.index + m[0].length);
              for (const r of range.getClientRects()) {
                if (r.width > 0) tops.push(r.top);
              }
            }
          }
          tops.sort((a, b) => a - b);
          total += tops.filter((top, i) => i === 0 || top - tops[i - 1]! >= 10).length;
        }
        return total;
      };
      const reported = document
        .querySelector("#metrics table")!
        .querySelector("tbody tr")!
        .querySelectorAll("td");
      return {
        native: {
          measured: bodyLines(document.getElementById("native")!),
          reported: parseFloat(reported[0]!.textContent ?? ""),
        },
        enhanced: {
          measured: bodyLines(document.getElementById("enhanced")!),
          reported: parseFloat(reported[1]!.textContent ?? ""),
        },
      };
    });
    expect(counts.native.reported).toBe(counts.native.measured);
    expect(counts.enhanced.reported).toBe(counts.enhanced.measured);
  }).toPass({ timeout: 15_000 });
});

test("metrics that do not apply to unspaced text are left out and unranked", async ({ page }) => {
  await page.goto("/demo/");
  await page.click("#dock-toggle");
  await selectSample(page, "soseki");

  // The line count is measured for every text; wait for it to land.
  const lineCount = page.locator("#metrics table").first().locator("tbody tr").first();
  await expect(lineCount.locator("td").first()).toHaveText(/^\d+/, { timeout: 15_000 });
  // Japanese has no word spaces to measure and breaks lines between
  // characters, so the spacing, river and hyphenation rows have no value.
  const rows = page.locator("#metrics tbody tr").filter({
    has: page.getByRole("rowheader", {
      name: /^(hyphenated breaks|rivers|mean space|avg deviation|spread|loosest)/,
    }),
  });
  await expect(rows).toHaveCount(6);
  for (const cell of await rows.locator("td").all()) {
    await expect(cell).toHaveText("–");
    await expect(cell).not.toHaveClass(/better|worse/);
  }
});

test("the rivers row counts rivers, not the spaces inside them", async ({ page }) => {
  await freshVisit(page);
  await page.click("#dock-toggle");
  const row = page.locator("#metrics tbody tr").filter({
    has: page.getByRole("rowheader", { name: "rivers", exact: true }),
  });
  const browserCell = row.locator("td").first();
  await expect(browserCell).toHaveText(/^\d+/, { timeout: 15_000 });

  // Monospace lines with fixed breaks put every word space in a known cell.
  // Two channels run through four lines (eight spaces in all); the last
  // two lines share a gap, which is too short to be a river.
  await page.evaluate(() => {
    const paragraph = document.createElement("p");
    paragraph.style.cssText =
      "font-family: monospace; white-space: pre; text-align: left; hyphens: none";
    paragraph.textContent = [
      "aaa bbb ccc",
      "aaa bbb ccc",
      "aaa bbb ccc",
      "aaa bbb ccc",
      "ddddddddddd",
      "eeeee fffff",
      "eeeee fffff",
    ].join("\n");
    document.getElementById("native")!.replaceChildren(paragraph);
  });
  // Toggling the overlay re-runs the analysis without re-rendering the text.
  await page.locator("#deviation").check();

  // The cell may also carry the hidden word that marks the better column.
  await expect(browserCell).toHaveText(/^2(?!\d)/);
});

test("hyphenated breaks count lines ending in a hyphen, alike in both columns", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 800 });
  await freshVisit(page);
  await page.click("#dock-toggle");
  await selectSample(page, "aliceExcerpt");
  const row = page.locator("#metrics tbody tr").filter({
    has: page.getByRole("rowheader", { name: "hyphenated breaks" }),
  });
  await expect(row.locator("td").first()).toHaveText(/^\d+/, { timeout: 15_000 });
  await page.waitForTimeout(300);

  // Breaks justif made, plus breaks after a hyphen already in the text: a
  // segment ending in one whose successor starts a new line.
  const expected = await page.evaluate(() => {
    const column = document.getElementById("enhanced")!;
    let existing = 0;
    for (const p of column.querySelectorAll("p")) {
      const segs = [...p.querySelectorAll(".justif-seg")];
      segs.forEach((seg, i) => {
        const next = segs[i + 1];
        if (next === undefined || !/[-‐­]$/.test(seg.textContent ?? "")) return;
        if (next.getBoundingClientRect().top > seg.getBoundingClientRect().top + 10) existing++;
      });
    }
    return column.querySelectorAll(".justif-hyphen").length + existing;
  });
  expect(parseFloat((await row.locator("td").nth(1).textContent()) ?? "")).toBe(expected);

  // The browser column, on text whose every break is known: one after an
  // existing hyphen and one at a soft hyphen end lines in a hyphen; the one
  // after the dash does not.
  await page.evaluate(() => {
    document.getElementById("native")!.innerHTML =
      '<p style="width: 1px; hyphens: manual; -webkit-hyphens: manual">' +
      "aaaa-bbbb cccc—dddd ex­am</p>";
    // Any overlay toggle re-runs the analysis.
    document.getElementById("rulers")!.click();
  });
  await expect(row.locator("td").first()).toHaveText(/^2\b/);
});

test("comparison controls stay stable and explain flicker once", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/demo/");
  await page.waitForFunction(() => !document.documentElement.classList.contains("fonts-loading"));

  await expect(page.locator("#dock-bar > .view-toggle")).toBeVisible();
  await expect(page.locator("#dock-body")).toBeHidden();
  const centerBefore = await page.locator("#dock-toggle").evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return rect.left + rect.width / 2;
  });
  const viewsBefore = await page.locator(".view-toggle").evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return { left: rect.left, right: rect.right };
  });
  await page.click("#view-flicker");
  await expect(page.locator("body")).toHaveClass(/flicker-mode/);
  await expect(page.locator("#flicker-hint")).toBeVisible();
  await expect(page.locator("#flicker-hint .pointer-action")).toBeVisible();
  await expect(page.locator("#flicker-hint .touch-action")).toBeHidden();

  const edges = await page.evaluate(() => {
    const views = document.querySelector(".view-toggle")!.getBoundingClientRect();
    const dock = document.getElementById("dock")!.getBoundingClientRect();
    const label = document.getElementById("dock-toggle")!.getBoundingClientRect();
    const hint = document.getElementById("flicker-hint")!.getBoundingClientRect();
    return {
      left: views.left,
      viewsRight: views.right,
      labelLeft: label.left,
      labelCenter: label.left + label.width / 2,
      hintLeft: hint.left,
      hintRight: hint.right,
      hintCenter: hint.left + hint.width / 2,
      hintBottom: hint.bottom,
      dockTop: dock.top,
      viewport: document.documentElement.clientWidth,
    };
  });
  expect(edges.left).toBeGreaterThanOrEqual(0);
  expect(edges.viewsRight).toBeLessThanOrEqual(edges.labelLeft);
  expect(edges.hintLeft).toBeGreaterThanOrEqual(0);
  expect(edges.hintRight).toBeLessThanOrEqual(edges.viewport);
  expect(Math.abs(edges.hintCenter - edges.viewport / 2)).toBeLessThan(1);
  expect(edges.hintBottom).toBeLessThan(edges.dockTop);
  expect(Math.abs(edges.left - viewsBefore.left)).toBeLessThan(0.01);
  expect(Math.abs(edges.viewsRight - viewsBefore.right)).toBeLessThan(0.01);
  expect(Math.abs(edges.labelCenter - centerBefore)).toBeLessThan(0.01);

  await page.click("#dock-toggle");
  await expect(page.locator("#dock-body")).toBeVisible();
  await expect(page.locator("#dock-bar > .view-toggle")).toBeVisible();
  const expandedEdges = await page.evaluate(() => {
    const dock = document.getElementById("dock")!.getBoundingClientRect();
    const hint = document.getElementById("flicker-hint")!.getBoundingClientRect();
    return { dockTop: dock.top, hintBottom: hint.bottom };
  });
  expect(expandedEdges.hintBottom).toBeLessThan(expandedEdges.dockTop);

  const text = page.locator("#enhanced .justif-seg").first();
  await text.dispatchEvent("pointerdown", { button: 0 });
  await expect(page.locator("body")).toHaveClass(/show-browser/);
  await text.dispatchEvent("pointerup", { button: 0 });
  await expect(page.locator("body")).not.toHaveClass(/show-browser/);

  // The masthead github link is normal navigation, not part of the
  // comparison: pressing it must not swap layers.
  const ghLink = page.getByRole("link", { name: "learn more on github" });
  await ghLink.dispatchEvent("pointerdown", { button: 0 });
  await expect(page.locator("body")).not.toHaveClass(/show-browser/);
  await ghLink.dispatchEvent("pointerup", { button: 0 });

  await page.waitForFunction(
    () => !document.getElementById("flicker-hint")!.hasAttribute("data-visible"),
    undefined,
    { timeout: 6000 },
  );
  expect(
    await page.locator("#flicker-hint").evaluate((el) => getComputedStyle(el).visibility),
  ).toBe("visible");
  await expect(page.locator("#flicker-hint")).toBeHidden({ timeout: 500 });
  await page.click("#view-side");
  await page.click("#view-flicker");
  await expect(page.locator("#flicker-hint")).toBeHidden();
});

test("flicker toast uses touch wording on coarse pointers", async ({ browser }) => {
  const context = await browser.newContext({
    hasTouch: true,
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  await page.goto("/demo/");
  await page.click("#view-flicker");
  await expect(page.locator("#flicker-hint .pointer-action")).toBeHidden();
  await expect(page.locator("#flicker-hint .touch-action")).toBeVisible();
  await context.close();
});

test("narrow windows use Alice in the flicker view", async ({ page }) => {
  await page.setViewportSize({ width: 455, height: 844 });
  await page.goto("/demo/");
  await page.waitForFunction(() => !document.documentElement.classList.contains("fonts-loading"));

  const sample = page.locator("#sample");
  const measure = page.locator("#measure");
  await expect(sample).toHaveValue("aliceExcerpt");
  await expect(measure).toHaveValue("19");
  await expect(page.locator("body")).toHaveClass(/flicker-mode/);
  await expect(page.locator("#view-flicker")).toHaveAttribute("aria-pressed", "true");

  await page.click("#dock-toggle");
  await selectSample(page, "tale");
  await measure.evaluate((element: HTMLInputElement) => {
    element.value = "11";
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.click("#reset");
  await expect(sample).toHaveValue("aliceExcerpt");
  await expect(measure).toHaveValue("19");
  await expect(page.locator("body")).toHaveClass(/flicker-mode/);

  await selectSample(page, "tale");
  await measure.evaluate((element: HTMLInputElement) => {
    element.value = "11";
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.reload();
  await expect(sample).toHaveValue("tale");
  await expect(measure).toHaveValue("11");

  await page.evaluate(() => localStorage.removeItem("justif-demo-params"));
  await page.setViewportSize({ width: 456, height: 844 });
  await freshVisit(page);
  await expect(sample).toHaveValue("aliceExcerpt");
  await expect(measure).toHaveValue("12");
  await expect(page.locator("body")).not.toHaveClass(/flicker-mode/);
});

test("comparison views retain independent widths", async ({ page }) => {
  await page.setViewportSize({ width: 500, height: 844 });
  await page.goto("/demo/");
  await page.waitForFunction(() => !document.documentElement.classList.contains("fonts-loading"));

  const measure = page.locator("#measure");
  const setMeasure = (value: string) =>
    measure.evaluate((el: HTMLInputElement, next) => {
      el.value = next;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }, value);

  await expect(measure).toHaveValue("13");
  await page.click("#view-flicker");
  await expect(measure).toHaveValue("19");
  await setMeasure("18");

  await page.click("#view-side");
  await expect(measure).toHaveValue("13");
  await setMeasure("15");
  await page.click("#view-flicker");
  await expect(measure).toHaveValue("18");
  await page.click("#view-side");
  await expect(measure).toHaveValue("15");

  expect(
    await page.evaluate(() => {
      const saved = JSON.parse(localStorage.getItem("justif-demo-params")!);
      return saved.measureByView;
    }),
  ).toEqual({ side: 15, flicker: 18 });

  await page.reload();
  await expect(measure).toHaveValue("15");
  await page.click("#view-flicker");
  await expect(measure).toHaveValue("18");

  await page.evaluate(() => localStorage.removeItem("justif-demo-params"));
  await page.setViewportSize({ width: 1280, height: 844 });
  await freshVisit(page);
  await expect(measure).toHaveValue("13");
  await page.click("#view-flicker");
  await expect(measure).toHaveValue("19");
});

test("line-start inline code halo protrudes while its text aligns to the measure", async ({
  page,
}) => {
  await page.goto("/demo/");
  await page.waitForFunction(() => !document.documentElement.classList.contains("fonts-loading"));
  await page.click("#dock-toggle");
  await selectSample(page, "tech");
  await page.locator("#measure").evaluate((el: HTMLInputElement) => {
    el.value = "10";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

  await page.waitForFunction(() =>
    [...document.querySelectorAll<HTMLElement>("#enhanced p")].some(
      (p) =>
        p.textContent?.trim().startsWith("justify()") === true &&
        p.querySelector("code .justif-seg") !== null,
    ),
  );

  const geometry = await page.evaluate(() => {
    const p = [...document.querySelectorAll<HTMLElement>("#enhanced p")].find((candidate) =>
      candidate.textContent?.trim().startsWith("justify()"),
    )!;
    const code = p.querySelector<HTMLElement>("code")!;
    const seg = code.querySelector<HTMLElement>(".justif-seg")!;
    const paragraphStyle = getComputedStyle(p);
    const codeStyle = getComputedStyle(code);
    const contentLeft =
      p.getBoundingClientRect().left +
      parseFloat(paragraphStyle.paddingLeft) +
      parseFloat(paragraphStyle.borderLeftWidth);
    const firstHaloRect = [...code.getClientRects()].sort(
      (a, b) => a.top - b.top || a.left - b.left,
    )[0]!;
    const range = document.createRange();
    range.selectNodeContents(seg);
    return {
      contentLeft,
      haloLeft: firstHaloRect.left,
      glyphLeft: range.getBoundingClientRect().left,
      inset: parseFloat(codeStyle.paddingLeft) + parseFloat(codeStyle.borderLeftWidth),
      cloneMargin: parseFloat(code.style.marginInlineStart),
      segmentBackground: getComputedStyle(seg).backgroundColor,
    };
  });

  expect(geometry.inset).toBeGreaterThan(3);
  expect(geometry.cloneMargin).toBeCloseTo(-geometry.inset, 1);
  expect(geometry.contentLeft - geometry.haloLeft).toBeCloseTo(geometry.inset, 0);
  expect(Math.abs(geometry.glyphLeft - geometry.contentLeft)).toBeLessThan(0.5);
  expect(geometry.segmentBackground).not.toBe("rgba(0, 0, 0, 0)");
});

test("punctuation protrudes at an internal slice of the technical code halo", async ({
  page,
  browserName,
}) => {
  await page.goto("/demo/");
  await page.waitForFunction(() => !document.documentElement.classList.contains("fonts-loading"));
  await page.click("#dock-toggle");
  await selectSample(page, "tech");
  await page.locator("#measure").evaluate((el: HTMLInputElement) => {
    el.value = "26";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

  // Wait for the paragraph to stop changing, then measure in the SAME
  // evaluation. Two separate races otherwise: the width control patches
  // paragraphs asynchronously and more than one patch can land (a read after
  // a bare geometry gate measured this segment mid-line on WebKit under load,
  // a -210px overhang), and the deferred wrap correction lands a frame or two
  // after the first plausible geometry — so an earlier read reports the
  // provisional pre-correction hang, which is 1.5px of wrap-safety pad away
  // from what actually ships.
  const geometry = await page.evaluate(async () => {
    const find = () => {
      const paragraph = [...document.querySelectorAll<HTMLElement>("#enhanced p")].find(
        (candidate) => candidate.textContent?.includes("above supplies"),
      );
      const seg = paragraph
        ? [...paragraph.querySelectorAll<HTMLElement>("code .justif-seg")].find(
            (candidate) => candidate.textContent === "{ hyphenate:",
          )
        : undefined;
      return paragraph === undefined || seg === undefined ? null : { paragraph, seg };
    };
    // Two frames head start: lets already-queued observer/rAF slices begin,
    // so the first sample doesn't read a pre-correction DOM as "settled".
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
    const deadline = performance.now() + 2000;
    let previous: string | null = null;
    for (;;) {
      await new Promise((r) => setTimeout(r, 120));
      const found = find();
      const html = found?.paragraph.innerHTML ?? null;
      if (found !== null && html === previous) {
        const paragraphStyle = getComputedStyle(found.paragraph);
        const contentRight =
          found.paragraph.getBoundingClientRect().right -
          parseFloat(paragraphStyle.paddingRight) -
          parseFloat(paragraphStyle.borderRightWidth);
        return {
          overhang: found.seg.getBoundingClientRect().right - contentRight,
          background: getComputedStyle(found.seg).backgroundColor,
        };
      }
      previous = html;
      if (performance.now() > deadline) return null;
    }
  });

  expect(geometry, "paragraph settled within 2s").not.toBeNull();
  // Settled values, not the provisional ones: the colon hangs about half its
  // advance in Chromium (3.55) and Firefox (2.48). WebKit's corrective DOM
  // measurement absorbs this Courier Prime colon's modeled credit entirely
  // (0.002px), so all that can be required there is that correcting the line
  // never pulls the punctuation back inside the measure. The cross-font
  // fixture in inline-elements.spec verifies material internal-slice hangs in every
  // engine.
  expect(geometry!.overhang).toBeGreaterThan(browserName === "webkit" ? -0.5 : 2);
  expect(geometry!.background).not.toBe("rgba(0, 0, 0, 0)");
});

test("protrusion off keeps the technical sample's 13em code halo inside", async ({ page }) => {
  await page.goto("/demo/");
  await page.waitForFunction(() => !document.documentElement.classList.contains("fonts-loading"));
  await page.click("#dock-toggle");
  await selectSample(page, "tech");
  await page.locator("#measure").evaluate((el: HTMLInputElement) => {
    el.value = "13";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // Hanging punctuation is independent of protrusion, so switching protrusion
  // off no longer implies flush line ends: this test wants every optical margin
  // effect off, which is now two controls.
  await page.selectOption("#hangpunct", "none");
  await page.locator("#protrusion").uncheck();
  await page.waitForFunction(() => {
    const code = [...document.querySelectorAll<HTMLElement>("#enhanced code")].find((el) =>
      el.textContent?.includes("getBoundingClientRect()"),
    );
    return (
      code !== undefined &&
      code.querySelector(".justif-seg") !== null &&
      (parseFloat(code.style.marginInlineStart) || 0) === 0
    );
  });

  const geometry = await page.evaluate(() => {
    const p = [...document.querySelectorAll<HTMLElement>("#enhanced p")].find((candidate) =>
      candidate.textContent?.includes("getBoundingClientRect()"),
    )!;
    const code = [...p.querySelectorAll<HTMLElement>("code")].find((candidate) =>
      candidate.textContent?.includes("getBoundingClientRect()"),
    )!;
    const paragraphStyle = getComputedStyle(p);
    const contentLeft =
      p.getBoundingClientRect().left +
      parseFloat(paragraphStyle.paddingLeft) +
      parseFloat(paragraphStyle.borderLeftWidth);
    const contentRight =
      p.getBoundingClientRect().right -
      parseFloat(paragraphStyle.paddingRight) -
      parseFloat(paragraphStyle.borderRightWidth);
    const halo = code.getBoundingClientRect();
    return {
      contentLeft,
      contentRight,
      haloLeft: halo.left,
      haloRight: halo.right,
      codeMarginStart: parseFloat(code.style.marginInlineStart) || 0,
    };
  });

  expect(geometry.codeMarginStart).toBe(0);
  expect(geometry.haloLeft).toBeGreaterThanOrEqual(geometry.contentLeft - 0.5);
  expect(geometry.haloRight - geometry.contentRight, JSON.stringify(geometry)).toBeLessThanOrEqual(
    0.5,
  );
});

test("a code chip continuing across a line repaints its internal slice edge", async ({ page }) => {
  await page.goto("/demo/");
  await page.waitForFunction(() => !document.documentElement.classList.contains("fonts-loading"));
  await page.click("#dock-toggle");
  await selectSample(page, "rfc2324");
  await page.locator("#measure").evaluate((el: HTMLInputElement) => {
    el.value = "10";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

  await page.waitForFunction(() => {
    const code = [...document.querySelectorAll<HTMLElement>("#enhanced code")].find((el) =>
      el.textContent?.includes("418 I’m a teapot"),
    );
    if (code === undefined) return false;
    const tops = [...code.querySelectorAll<HTMLElement>(".justif-seg")].map(
      (seg) => seg.getBoundingClientRect().top,
    );
    return tops.some((top) => Math.abs(top - tops[0]!) > 5);
  });

  const paint = await page.evaluate(() => {
    const code = [...document.querySelectorAll<HTMLElement>("#enhanced code")].find((el) =>
      el.textContent?.includes("418 I’m a teapot"),
    )!;
    const segments = [...code.querySelectorAll<HTMLElement>(".justif-seg")];
    const finalTop = segments[segments.length - 1]!.getBoundingClientRect().top;
    // The correction pass may legitimately settle this slice's end margin
    // at zero or above when the rendered line underfills the model. Its
    // earlier line position—not the transient correction sign—is what
    // proves this is an internal slice.
    const sliced = segments.find((seg) => seg.getBoundingClientRect().top < finalTop - 5)!;
    return {
      hasInternalSlice: sliced !== undefined,
      codeBackground: getComputedStyle(code).backgroundColor,
      sliceBackground: sliced === undefined ? "" : getComputedStyle(sliced).backgroundColor,
    };
  });

  expect(paint.hasInternalSlice).toBe(true);
  expect(paint.sliceBackground).toBe(paint.codeBackground);
});

test("a touch scroll in flicker view never reveals the browser rendering", async ({
  browser,
  browserName,
}) => {
  const context = await browser.newContext({
    hasTouch: true,
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  await freshVisit(page);
  await expect(page.locator("body")).toHaveClass(/flicker-mode/);
  await page.evaluate(() => {
    const w = window as unknown as { revealed: number };
    w.revealed = 0;
    new MutationObserver(() => {
      if (document.body.classList.contains("show-browser")) w.revealed++;
    }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
  });
  const revealed = () => page.evaluate(() => (window as unknown as { revealed: number }).revealed);

  // The pointer stream a scroll produces: a touch that moves straight away and
  // is then cancelled when the browser takes over the pan.
  await page.evaluate(async () => {
    const target = document.querySelector("#enhanced p")!;
    const fire = (type: string, y: number) =>
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerType: "touch",
          pointerId: 7,
          isPrimary: true,
          button: type === "pointermove" ? -1 : 0,
          clientX: 200,
          clientY: y,
        }),
      );
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    fire("pointerdown", 500);
    for (let y = 490; y >= 440; y -= 10) {
      await wait(8);
      fire("pointermove", y);
    }
    await wait(30);
    fire("pointercancel", 440);
    await wait(200);
  });
  expect(await revealed()).toBe(0);

  if (browserName === "chromium") {
    // And a real one, through the browser's own gesture handling.
    const cdp = await context.newCDPSession(page);
    let y = 600;
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: 200, y }],
    });
    for (let i = 0; i < 10; i++) {
      y -= 25;
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: 200, y }],
      });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    expect(await revealed()).toBe(0);
  }

  // A deliberate press still reveals it, and releasing restores justif.
  await page.evaluate(() => {
    document.querySelector("#enhanced p")!.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        pointerType: "touch",
        pointerId: 8,
        isPrimary: true,
        button: 0,
        clientX: 200,
        clientY: 400,
      }),
    );
  });
  await expect(page.locator("body")).toHaveClass(/show-browser/, { timeout: 1000 });
  await page.evaluate(() => {
    window.dispatchEvent(new PointerEvent("pointerup", { pointerType: "touch", pointerId: 8 }));
  });
  await expect(page.locator("body")).not.toHaveClass(/show-browser/);
  await context.close();
});

test("the flicker reveal works from the keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  await freshVisit(page);
  const body = page.locator("body");
  const flicker = page.locator("#view-flicker");

  await expect(flicker).toHaveAccessibleName(/^Flicker view/);
  await flicker.focus();
  await page.keyboard.press("Enter");
  await expect(body).toHaveClass(/flicker-mode/);
  await expect(body).not.toHaveClass(/show-browser/);

  for (const key of ["Space", "Enter"]) {
    await page.keyboard.down(key);
    await expect(body).toHaveClass(/show-browser/);
    await page.keyboard.up(key);
    await expect(body).not.toHaveClass(/show-browser/);
    await expect(body).toHaveClass(/flicker-mode/);
    await expect(flicker).toHaveAttribute("aria-pressed", "true");
  }

  // Focus leaving mid-hold ends it.
  await page.keyboard.down("Space");
  await expect(body).toHaveClass(/show-browser/);
  await page.locator("#view-side").focus();
  await expect(body).not.toHaveClass(/show-browser/);
  await page.keyboard.up("Space");
});

test("info popovers are placed beside their button before they first paint", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await freshVisit(page);
  await page.click("#dock-toggle");
  await expect(page.locator("#width-info")).toBeVisible();

  // Read synchronously after the click: the popover is already in the top
  // layer then, and whatever box it has is what the next frame paints.
  const placement = await page.evaluate(() => {
    const button = document.getElementById("width-info")!;
    const popover = document.getElementById("width-note")!;
    button.click();
    const pop = popover.getBoundingClientRect();
    const btn = button.getBoundingClientRect();
    return {
      open: popover.matches(":popover-open"),
      gapAbove: btn.top - pop.bottom,
      left: pop.left,
      right: pop.right,
      viewport: document.documentElement.clientWidth,
    };
  });
  expect(placement.open).toBe(true);
  expect(placement.gapAbove).toBeCloseTo(8, 0);
  expect(placement.left).toBeGreaterThanOrEqual(8);
  expect(placement.right).toBeLessThanOrEqual(placement.viewport - 8 + 0.5);
});

test("reset restores the default appearance and leaves nothing saved", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1280, height: 844 });
  await freshVisit(page);
  const root = page.locator("html");

  await page.click("#dock-toggle");
  await page.click("#theme-dark");
  await page.click("#view-flicker");
  await selectSample(page, "tale");
  await expect(root).toHaveAttribute("data-theme", "dark");

  await page.click("#reset");
  await expect(root).toHaveAttribute("data-theme", "system");
  await expect(page.locator("#theme-system")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#theme-dark")).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("#view-side")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#sample")).toHaveValue("aliceExcerpt");
  await expect(page.locator("#enhanced > p").first()).toHaveAttribute("data-justif", "");
  expect(await page.evaluate(() => localStorage.getItem("justif-demo-params"))).toBeNull();

  // What the screen shows is what a reload shows.
  await page.reload();
  await expect(root).toHaveAttribute("data-theme", "system");

  // And a choice made after reset is saved again.
  await page.click("#dock-toggle");
  await page.click("#theme-dark");
  await page.reload();
  await expect(root).toHaveAttribute("data-theme", "dark");
});

test("a failed re-justification is reported, not left unhandled", async ({ page }) => {
  await freshVisit(page);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.evaluate(() => {
    window.addEventListener("unhandledrejection", (event) => {
      throw new Error(`unhandled: ${String(event.reason)}`);
    });
    // Recorded here because a console event's text does not carry a logged
    // Error's message in every engine.
    const logged: string[] = [];
    (window as unknown as { __loggedErrors: string[] }).__loggedErrors = logged;
    const error = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(" "));
      error(...args);
    };
    // The next controller fails while attaching its observers, which the
    // library reports through `ready`.
    window.ResizeObserver = class {
      constructor() {
        throw new Error("observer unavailable");
      }
    } as unknown as typeof ResizeObserver;
  });
  const outcome = Promise.race([
    page
      .waitForFunction(() =>
        (window as unknown as { __loggedErrors: string[] }).__loggedErrors.some((message) =>
          message.includes("observer unavailable"),
        ),
      )
      .then(() => "logged"),
    page.waitForEvent("pageerror").then((error) => error.message),
  ]);
  await page.click("#dock-toggle");
  await page.selectOption("#font", "'Coelacanth'");
  expect(await outcome).toBe("logged");
  await page.waitForTimeout(300);
  expect(errors).toEqual([]);
});

test("with classic scrollbars the page does not scroll sideways", async ({
  browserName,
  playwright,
  baseURL,
}) => {
  test.skip(browserName !== "chromium", "only Chromium can be given classic scrollbars here");
  // Playwright hides Chromium's scrollbars by default.
  const browser = await playwright.chromium.launch({ ignoreDefaultArgs: ["--hide-scrollbars"] });
  try {
    for (const width of [390, 1024, 1440]) {
      const page = await browser.newPage({ baseURL, viewport: { width, height: 800 } });
      // A styled scrollbar always takes layout space, as on Windows, Linux,
      // or macOS set to always show scroll bars.
      await addStyleBeforeScripts(page, "::-webkit-scrollbar { width: 15px; height: 15px; }");
      await freshVisit(page);
      for (const view of ["side", "flicker"]) {
        await page.click(`#view-${view}`);
        const metrics = await page.evaluate(() => ({
          client: document.documentElement.clientWidth,
          inner: window.innerWidth,
          scroll: document.documentElement.scrollWidth,
        }));
        expect(metrics.inner - metrics.client, "scrollbar takes space").toBe(15);
        expect(metrics.scroll, `${view} view at ${width}px`).toBeLessThanOrEqual(metrics.client);
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
});

test("width limits follow the browser's font size", async ({ page }) => {
  // A larger default font size, as set in the browser's settings.
  await addStyleBeforeScripts(page, "html { font-size: 24px; }");
  await page.setViewportSize({ width: 600, height: 800 });
  await freshVisit(page);
  // The article clamp is 100vw − 2.75rem in 16px article ems:
  // (600 − 66) / 16 = 33.4, in half-em steps.
  await expect(page.locator("#measure")).toHaveAttribute("max", "33");

  // Side-by-side needs 2 × 12em plus 3rem of padding and a 1.5rem gap,
  // which at 24px per rem no longer fits in 480px.
  await page.evaluate(() => localStorage.clear());
  await page.setViewportSize({ width: 480, height: 800 });
  await freshVisit(page);
  await expect(page.locator("body")).toHaveClass(/flicker-mode/);
});

test("landmarks, groups and controls have clean accessible names", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 800 });
  await freshVisit(page);

  await expect(page.getByRole("main")).toHaveCount(1);
  await expect(page.getByRole("main").locator("#enhanced")).toHaveCount(1);
  const toggle = page.locator("#dock-toggle");
  await expect(toggle).toHaveAccessibleName("controls & metrics");
  await expect(toggle).toHaveAttribute("aria-controls", "dock-body");
  await expect(page.getByRole("complementary", { name: "controls & metrics" })).toHaveCount(1);

  await toggle.click();
  await expect(toggle).toHaveAccessibleName("controls & metrics");
  for (const name of ["text", "features", "compare", "display"]) {
    await expect(page.getByRole("group", { name, exact: true })).toHaveCount(1);
  }
  await expect(page.getByRole("group", { name: "features" }).locator("#expansion")).toHaveCount(1);

  const width = page.getByRole("slider", { name: "width", exact: true });
  await width.fill("13");
  await expect(width).toHaveAttribute("aria-valuetext", "13 em");
  const lastLine = page.getByRole("slider", { name: "min. last-line width", exact: true });
  await expect(lastLine).toHaveAttribute("aria-valuetext", "0.33");
  await lastLine.fill("0");
  await expect(lastLine).toHaveAttribute("aria-valuetext", "off");

  const spacing = page.getByRole("table", { name: "spacing" });
  await expect(page.getByRole("table", { name: "lines" })).toHaveCount(1);
  await expect(spacing.getByRole("rowheader", { name: "loosest space" })).toHaveCount(1);
  // Bold alone marks the better value; each one also says so in words.
  await expect
    .poll(() => page.locator("#metrics td.better").count(), { timeout: 15_000 })
    .toBeGreaterThan(0);
  const unspoken = await page
    .locator("#metrics td.better")
    .evaluateAll(
      (cells) => cells.filter((cell) => !/\(better\)$/.test(cell.textContent ?? "")).length,
    );
  expect(unspoken).toBe(0);

  await expect(page.locator('#sample option[value="soseki"]')).toHaveAttribute("lang", "ja");
  await selectSample(page, "aliceExcerpt");
  await expect(page.locator('#enhanced [lang="fr"]')).toHaveText("Où est ma chatte?");
});

test("an unavailable expansion keeps its info button at full strength", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 800 });
  await freshVisit(page);
  await page.click("#dock-toggle");
  await page.selectOption("#font", "'Courier Prime'");
  await expect(page.locator("#expansion")).toBeDisabled();
  const info = page.locator("#expansion-info");
  await expect(info).toBeVisible();

  const opacity = await info.evaluate((el) => {
    let product = 1;
    for (let node: Element | null = el; node; node = node.parentElement) {
      product *= Number(getComputedStyle(node).opacity);
    }
    return product;
  });
  expect(opacity).toBe(1);
  // The button is not part of the checkbox's label, so clicking it never
  // reaches the checkbox.
  expect(await info.evaluate((el) => el.closest("label"))).toBeNull();
});

test("info buttons offer a 24px target", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 800 });
  await freshVisit(page);
  await page.click("#dock-toggle");
  await page.selectOption("#font", "'Courier Prime'");
  for (const id of ["width-info", "expansion-info"]) {
    if (id === "width-info") {
      // The width note appears once the slider reaches its limit.
      await page.setViewportSize({ width: 390, height: 800 });
    }
    const button = page.locator("#" + id);
    await expect(button).toBeVisible();
    const missed = await button.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      return [
        [-11.5, 0],
        [11.5, 0],
        [0, -11.5],
        [0, 11.5],
      ].filter(([dx, dy]) => document.elementFromPoint(cx + dx!, cy + dy!) !== el).length;
    });
    expect(missed, id).toBe(0);
  }
});

test("forced colours keep pressed toggles and uneven spaces visible", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await page.setViewportSize({ width: 1024, height: 800 });
  await freshVisit(page);
  test.skip(
    !(await page.evaluate(() => matchMedia("(forced-colors: active)").matches)),
    "this engine cannot emulate forced colours",
  );
  await page.click("#dock-toggle");
  await page.check("#deviation");
  await expect(page.locator("#enhanced .gapmark").first()).toBeAttached({ timeout: 15_000 });

  // Each fill as painted over the page: a forced Canvas background (or a
  // transparent one) reads the same as no fill at all.
  const fills = await page.evaluate(() => {
    const probe = document.createElement("div");
    probe.style.background = "Canvas";
    document.body.append(probe);
    const canvas = getComputedStyle(probe).backgroundColor;
    probe.remove();
    const opaque = (color: string) => color.replace(/^rgba?\(([^,]+,[^,]+,[^,)]+).*$/, "rgb($1)");
    const painted = (el: Element, pseudo?: string) => {
      const color = getComputedStyle(el, pseudo).backgroundColor;
      return opaque(/^rgba\(.*, 0\)$|^transparent$/.test(color) ? canvas : color);
    };
    return {
      canvas: opaque(canvas),
      pressedView: painted(document.getElementById("view-side")!),
      pressedTheme: painted(document.getElementById("theme-system")!),
      gap: painted(document.querySelector("#enhanced .gapmark")!, "::after"),
    };
  });
  expect(fills.pressedView).not.toBe(fills.canvas);
  expect(fills.pressedTheme).not.toBe(fills.canvas);
  expect(fills.gap).not.toBe(fills.canvas);
});

test("the flicker hint is announced and stays on a short screen", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 256 });
  await page.goto("/demo/");
  const hint = page.locator("#flicker-hint");
  const status = page.locator("#flicker-status");
  await expect(hint).toHaveAttribute("aria-hidden", "true");
  await expect(hint).not.toHaveAttribute("role", /.*/);
  await expect(status).toHaveAttribute("role", "status");

  // Narrow windows open in the flicker view, which shows the hint at once.
  await expect(page.locator("body")).toHaveClass(/flicker-mode/);
  await expect(hint).toBeVisible();
  await expect(status).toHaveText("Click & hold anywhere to reveal the browser rendering");
  await page.click("#dock-toggle");
  await expect(page.locator("#dock-body")).toBeVisible();
  const box = await hint.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, height: innerHeight };
  });
  expect(box.top).toBeGreaterThanOrEqual(0);
  expect(box.bottom).toBeLessThanOrEqual(box.height);

  await expect(hint).toBeHidden({ timeout: 7000 });
  await expect(status).toHaveText("");
});

test("keyboard focus is not hidden behind the open dock", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 1024, height: 800 });
  await freshVisit(page);
  await page.click("#dock-toggle");
  await selectSample(page, "specimen");
  await expect(page.locator("#enhanced a")).toBeAttached();
  // Park the link just behind the dock, with focus on the native column's
  // copy of it, so the next Tab lands on a link the dock covers.
  await page.evaluate(() => {
    const link = document.querySelector<HTMLElement>("#enhanced a")!;
    const dockTop = document.getElementById("dock")!.getBoundingClientRect().top;
    window.scrollBy(0, link.getBoundingClientRect().top - dockTop - 10);
    document.querySelector<HTMLElement>("#native a")!.focus({ preventScroll: true });
  });
  // WebKit on macOS moves focus to links only with Option held.
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  const placement = await page.evaluate(() => {
    const focused = document.activeElement!;
    return {
      inEnhanced: focused.closest("#enhanced") !== null,
      bottom: focused.getBoundingClientRect().bottom,
      dockTop: document.getElementById("dock")!.getBoundingClientRect().top,
    };
  });
  expect(placement.inEnhanced).toBe(true);
  expect(placement.bottom).toBeLessThanOrEqual(placement.dockTop);
});

/** The justified column's markup once it has stopped changing. */
async function settledColumn(page: Page): Promise<string> {
  let previous = "";
  for (;;) {
    const current = await page.evaluate(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const column = document.getElementById("enhanced")!;
      // Ignore the overlays the demo draws over the text.
      return [...column.querySelectorAll("p")].map((p) => p.outerHTML).join("\n");
    });
    if (current === previous && current.includes("justif-seg")) return current;
    previous = current;
    await page.waitForTimeout(150);
  }
}

test("layout controls re-lay out exactly as a fresh justify would", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1024, height: 800 });
  await freshVisit(page);
  await page.click("#dock-toggle");
  await selectSample(page, "showcase");
  await settledColumn(page);

  const steps: Array<[string, () => Promise<void>]> = [
    ["protrusion off", () => page.uncheck("#protrusion")],
    ["protrusion on", () => page.check("#protrusion")],
    ["hang none", async () => void (await page.selectOption("#hangpunct", "none"))],
    [
      "hang first line",
      async () => void (await page.selectOption("#hangpunct", "first-line-and-line-ends")),
    ],
    ["hang all edges", async () => void (await page.selectOption("#hangpunct", "all-line-edges"))],
    ["hang line ends", async () => void (await page.selectOption("#hangpunct", "line-end-only"))],
    ["expansion off", () => page.uncheck("#expansion")],
    ["expansion on", () => page.check("#expansion")],
    ["tracking off", () => page.uncheck("#tracking")],
    ["tracking on", () => page.check("#tracking")],
    ["last-line fit on", () => page.check("#lastlinefit")],
    ["last-line fit off", () => page.uncheck("#lastlinefit")],
    ["last line off", () => page.locator("#lastline").fill("0")],
    ["last line full", () => page.locator("#lastline").fill("1")],
    ["last line default", () => page.locator("#lastline").fill("0.33")],
  ];
  for (const [name, step] of steps) {
    await step();
    const relaid = await settledColumn(page);
    // Rebuild from scratch under the same settings: a typeface change
    // destroys the controller and justifies the restored markup again.
    await page.evaluate(() => {
      for (const seg of document.querySelectorAll("#enhanced .justif-seg")) {
        seg.setAttribute("data-stale", "");
      }
      document.getElementById("font")!.dispatchEvent(new Event("change"));
    });
    await page.waitForFunction(() => document.querySelector("#enhanced [data-stale]") === null);
    const rebuilt = await settledColumn(page);
    expect(relaid, name).toBe(rebuilt);
  }
});

test("inline code fonts are ready before any sample with code is justified", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 800 });
  await freshVisit(page);
  await page.click("#dock-toggle");
  for (const sample of ["rfc2324", "showcase", "tech"]) {
    // Record the code face's state at the moment the new text is enhanced.
    const status = page.evaluate(
      () =>
        new Promise<string>((resolve) => {
          const column = document.getElementById("enhanced")!;
          const observer = new MutationObserver(() => {
            if (column.querySelector("code .justif-seg") === null) return;
            observer.disconnect();
            const face = [...document.fonts].find(
              (f) =>
                f.family.replace(/"/g, "") === "Courier Prime" &&
                f.style === "normal" &&
                f.weight === "400",
            );
            resolve(face?.status ?? "missing");
          });
          observer.observe(column, { childList: true, subtree: true });
        }),
    );
    await selectSample(page, sample);
    expect(await status, sample).toBe("loaded");
  }
});

test("a sample fetches only the faces its text is set in", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "justif-demo-params",
      JSON.stringify({ sample: "frankenstein", font: "'Coelacanth'" }),
    );
  });
  const faces = await fontFaces();
  const files = (family: string) =>
    faces.filter((face) => face.family === family).map((face) => face.file);
  const watched = new Set([...files("Coelacanth"), ...files("Courier Prime")]);
  const fetched: string[] = [];
  page.on("request", (request) => {
    const name = new URL(request.url()).pathname.split("/").pop()!;
    if (watched.has(name)) fetched.push(name);
  });
  await page.setViewportSize({ width: 1024, height: 800 });
  await freshVisit(page);
  await expect(page.locator("#enhanced .justif-seg").first()).toBeAttached();
  await page.waitForTimeout(500);
  // Frankenstein is set in roman alone: no code, italics or bold.
  const roman = faces.filter(
    (face) => face.family === "Coelacanth" && face.style === "normal" && face.weight === "400",
  );
  expect(roman).toHaveLength(1);
  expect(fetched.sort()).toEqual([roman[0]!.file]);
});

test("the specimen's link points somewhere real", async ({ page }) => {
  await freshVisit(page);
  await page.click("#dock-toggle");
  await selectSample(page, "specimen");
  const links = page.locator(".article a");
  await expect(links).toHaveCount(2);
  for (const link of await links.all()) {
    await expect(link).toHaveText("useful link");
    await expect(link).toHaveAttribute("href", /^https:\/\//);
  }
});

test("text-wrap: pretty is unavailable where the engine lacks it", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("justif-demo-params", JSON.stringify({ pretty: true }));
    const supports = CSS.supports.bind(CSS);
    CSS.supports = ((...args: [string, string?]) =>
      args.join(" ").replace(/\s+/g, " ").includes("text-wrap pretty")
        ? false
        : (supports as (...a: unknown[]) => boolean)(...args)) as typeof CSS.supports;
  });
  await freshVisit(page);
  await page.click("#dock-toggle");
  await expect(page.locator("#pretty")).toBeDisabled();
  await expect(page.locator("#pretty")).not.toBeChecked();
  await expect(page.locator("#native")).not.toHaveClass(/pretty/);
  await expect(page.locator("#browser-label")).toHaveText("Browser");
});

test("the expansion box shows what is in effect and keeps the reader's choice", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 800 });
  await freshVisit(page);
  await page.click("#dock-toggle");
  const expansion = page.locator("#expansion");
  const saved = () =>
    page.evaluate(() => JSON.parse(localStorage.getItem("justif-demo-params") ?? "{}").expansion);

  await page.selectOption("#font", "'Courier Prime'");
  await expect(expansion).toBeDisabled();
  await expect(expansion).not.toBeChecked();
  expect(await saved()).toBe(true);
  await page.selectOption("#font", "'Junicode'");
  await expect(expansion).toBeEnabled();
  await expect(expansion).toBeChecked();

  await expansion.uncheck();
  await page.selectOption("#font", "'Courier Prime'");
  await expect(expansion).toBeDisabled();
  await page.selectOption("#font", "'Junicode'");
  await expect(expansion).toBeEnabled();
  await expect(expansion).not.toBeChecked();
  expect(await saved()).toBe(false);
});
