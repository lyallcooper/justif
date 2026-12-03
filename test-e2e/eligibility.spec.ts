import { expect, type Page, test } from "@playwright/test";
import { enhance, openFixture } from "./helpers/fixture.js";

/**
 * Which paragraphs justif takes on, and which it leaves to the browser.
 *
 * Every shape here is one the line model either reproduces exactly or must
 * decline. Accepting one it cannot reproduce is the expensive mistake: the
 * measurement is wrong from the start, and the correction pass then squeezes
 * word spacing until the lines fit, so the reader sees overlapping or
 * overflowing text instead of the page's own native layout.
 */

// The `window.__justif` and `window.__justifLines` types are declared once for
// every spec, in helpers/fixture.ts.

/** What justif decided for one case, and how the result renders. */
interface Verdict {
  enhanced: boolean;
  reason: string | null;
  /** Visual lines: `offset` is the right end relative to the content edge
   * (so 0 is flush), `start` the left end relative to the content start. */
  lines: Array<{ offset: number; start: number; text: string; last: boolean }>;
  /** Lowest word-spacing any rendered segment carries, in px. */
  minWordSpacingPx: number | null;
  /** The natural width of a space in the paragraph's own font, in px. */
  spacePx: number;
}

/**
 * Install `markup` in the fixture host, justify every `[data-case]` element in
 * it with the optical features off (so a flush line means exactly the
 * measure), let the correction pass settle, and report per case.
 */
async function verdicts(
  page: Page,
  markup: string,
  options: object = {},
): Promise<Record<string, Verdict>> {
  return page.evaluate(
    async ([html, opts]) => {
      const host = document.getElementById("host")!;
      host.innerHTML = html as string;
      const cases = [...host.querySelectorAll<HTMLElement>("[data-case]")];
      const reasons = new Map<Element, string>();
      window.__justif.controller?.destroy();
      const controller = window.__justif.justify(cases, {
        protrusion: false,
        hangingPunctuation: "none",
        expansion: false,
        tracking: false,
        ...(opts as object),
        onSkip: (el: HTMLElement, reason: string) => reasons.set(el, reason),
      });
      window.__justif.controller = controller;
      await controller.ready;
      // Corrections land in trailing animation frames: wait for the subtree
      // to stop changing before reading geometry.
      await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
      const deadline = performance.now() + 2000;
      let previous = host.innerHTML;
      while (performance.now() < deadline) {
        await new Promise((r) => setTimeout(r, 120));
        if (host.innerHTML === previous) break;
        previous = host.innerHTML;
      }
      const out: Record<string, unknown> = {};
      for (const el of cases) {
        const geometry = window.__justifLines(el);
        const spacings = [...el.querySelectorAll<HTMLElement>(".justif-seg")].map((seg) =>
          parseFloat(getComputedStyle(seg).wordSpacing),
        );
        const style = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        // Client-rect px per CSS px: 1 unless a transform or zoom scales the
        // paragraph. Line positions are reported in the paragraph's own px.
        const scale = rect.width / el.offsetWidth;
        // The content box leaves out border, padding and any scrollbar
        // gutter, which clientWidth excludes. A gutter sits on the line-end
        // side; clientLeft cannot say which, as WebKit leaves a left
        // scrollbar out of it. A wrong guess shows up as every line of a
        // right-to-left case starting off its content edge.
        const borderLeft = parseFloat(style.borderLeftWidth);
        const paddingLeft = parseFloat(style.paddingLeft);
        const gutter =
          el.offsetWidth - el.clientWidth - borderLeft - parseFloat(style.borderRightWidth);
        const insetLeft = borderLeft + paddingLeft + (style.direction === "rtl" ? gutter : 0);
        const contentWidth = el.clientWidth - paddingLeft - parseFloat(style.paddingRight);
        const contentLeft = rect.left + insetLeft * scale;
        const contentRight = contentLeft + contentWidth * scale;
        const context = document.createElement("canvas").getContext("2d")!;
        context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        out[el.dataset.case!] = {
          enhanced: el.hasAttribute("data-justif"),
          reason: reasons.get(el) ?? null,
          lines: geometry.lines.map((line, i) => ({
            offset: (line.right - contentRight) / scale,
            start: (line.left - contentLeft) / scale,
            text: line.texts.join(" "),
            last: i === geometry.lines.length - 1,
          })),
          minWordSpacingPx: spacings.length > 0 ? Math.min(...spacings) : null,
          spacePx: context.measureText(" ").width,
        };
      }
      return out as Record<string, Verdict>;
    },
    [markup, options] as const,
  );
}

/** Every line but the last ends on the measure, within half a pixel. */
function expectFlush(name: string, verdict: Verdict): void {
  expect(verdict.enhanced, `${name} enhanced (${verdict.reason})`).toBe(true);
  const set = verdict.lines.filter((line) => !line.last);
  expect(set.length, `${name} sets more than one line`).toBeGreaterThan(0);
  for (const line of set) {
    expect.soft(Math.abs(line.offset), `${name}: "${line.text.slice(0, 40)}"`).toBeLessThan(0.5);
  }
  // A line the model measured right needs no more shrink than the default
  // third of a space; squeezing past that is the correction pass rescuing a
  // wrong measurement.
  expect(verdict.minWordSpacingPx!, `${name} word-spacing`).toBeGreaterThanOrEqual(
    -verdict.spacePx / 3 - 0.05,
  );
}

const PROSE =
  "In olden times when wishing still helped one, there lived a king whose " +
  "daughters were all beautiful; and the youngest was so beautiful that the sun " +
  "itself, which has seen so much, was astonished whenever it shone in her face.";

const RTL_PROSE =
  "בראשית ברא אלהים את השמים ואת הארץ. והארץ היתה תהו ובהו, וחשך על פני תהום; " +
  "ורוח אלהים מרחפת על פני המים. ויאמר אלהים: יהי אור, ויהי אור. וירא אלהים את " +
  "האור כי טוב, ויבדל אלהים בין האור ובין החשך.";

const CASE_STYLE =
  "width:440px;font:17px/1.45 Georgia,serif;text-align:justify;margin:0 0 1em;padding:0";

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

test("paragraphs that are flex, grid or box-less containers stay native", async ({ page }) => {
  // A flex container sets the whole text as one max-content row (measured
  // overflowing a 440px measure by over 300px); the others lay it out in a
  // box of their own, or in none.
  const declined = [
    "flex",
    "inline-flex",
    "grid",
    "inline-grid",
    "contents",
    "inline",
    "table",
    "inline-table",
  ];
  const markup = declined
    .map(
      (display) =>
        `<p data-case="${display}" style="${CASE_STYLE};display:${display}">${PROSE}</p>`,
    )
    .join("");
  const result = await verdicts(page, markup);
  for (const display of declined) {
    expect(result[display]!.enhanced, display).toBe(false);
    expect(result[display]!.reason, display).toContain(`display: ${display}`);
  }
});

test("block containers for inline content stay enhanced, including flex and grid items", async ({
  page,
}) => {
  const markup =
    `<p data-case="block" style="${CASE_STYLE}">${PROSE}</p>` +
    `<ul style="margin:0;padding:0 0 0 2em"><li data-case="list-item" style="${CASE_STYLE}">${PROSE}</li></ul>` +
    `<p data-case="inline-block" style="${CASE_STYLE};display:inline-block">${PROSE}</p>` +
    `<p data-case="flow-root" style="${CASE_STYLE};display:flow-root">${PROSE}</p>` +
    `<div style="display:table;width:440px"><p data-case="table-cell" style="${CASE_STYLE};display:table-cell">${PROSE}</p></div>` +
    `<div style="display:flex;flex-direction:column"><p data-case="flex-item" style="${CASE_STYLE}">${PROSE}</p></div>` +
    `<ul style="display:flex;margin:0;padding:0;list-style:none"><li data-case="flex-li" style="${CASE_STYLE};flex:0 0 440px">${PROSE}</li></ul>` +
    `<div style="display:grid;grid-template-columns:440px"><p data-case="grid-item" style="${CASE_STYLE}">${PROSE}</p></div>`;
  const result = await verdicts(page, markup);
  for (const [name, verdict] of Object.entries(result)) expectFlush(name, verdict);
});

test("scripts whose line breaks need dictionary or syllable segmentation stay native", async ({
  page,
}) => {
  // Browsers break these inside words (a dictionary for Khmer, Myanmar and
  // the Tai scripts, after each tsheg for Tibetan); the line model breaks
  // only at spaces, so it would set each run of words as one overfull box.
  const samples: Record<string, string> = {
    thai: "ประเทศไทยเป็นประเทศในภูมิภาคเอเชียตะวันออกเฉียงใต้ มีพรมแดนติดกับประเทศเพื่อนบ้านหลายประเทศ",
    khmer: "ព្រះរាជាណាចក្រកម្ពុជាជាប្រទេសមួយនៅអាស៊ីអាគ្នេយ៍ ដែលមានព្រំដែនជាប់នឹងប្រទេសថៃ ឡាវ និងវៀតណាម",
    myanmar: "မြန်မာနိုင်ငံသည်အရှေ့တောင်အာရှတွင်တည်ရှိသောနိုင်ငံတစ်ခုဖြစ်ပြီး အိန္ဒိယနှင့်တရုတ်နိုင်ငံတို့ကြားတွင်ရှိသည်",
    tibetan: "བོད་ཀྱི་སྐད་ཡིག་ནི་བོད་ཡུལ་དང་ཧི་མ་ལ་ཡའི་ཁུལ་གྱི་མི་རྣམས་ཀྱིས་བེད་སྤྱོད་གཏོང་བའི་སྐད་ཡིག་ཅིག་ཡིན།",
    taitham: "ᨣᩤᩴᨾᩯᩬᩢᨠ᩠ᨡᩁᨵᨾ᩠ᨾᩃ᩶ᩣᨶᨶᩤ ᨣᩤᩴᨾᩯᩬᩢᨠ᩠ᨡᩁᨵᨾ᩠ᨾᩃ᩶ᩣᨶᨶᩤ",
  };
  const markup = Object.entries(samples)
    .map(
      ([name, text]) =>
        `<p data-case="${name}" style="${CASE_STYLE};width:240px">${`${text} `.repeat(4)}</p>`,
    )
    .join("");
  const result = await verdicts(page, markup);
  for (const name of Object.keys(samples)) {
    expect(result[name]!.enhanced, name).toBe(false);
    expect(result[name]!.reason, name).toContain("a script without break support");
  }
});

test("an inline element hosting a shadow root keeps the paragraph native", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const p = document.createElement("p");
    p.style.cssText = "width:300px";
    p.innerHTML =
      "Some prose before an inline <span id='shadow-host'>light text</span> whose " +
      "rendering comes from its shadow tree, and enough words after it to wrap.";
    host.replaceChildren(p);
    const shadow = p.querySelector("#shadow-host")!.attachShadow({ mode: "open" });
    shadow.innerHTML = "rendered <b>shadow</b> content";
    const before = p.innerText;
    let reason: string | null = null;
    const controller = window.__justif.justify(p, {
      onSkip: (_el: HTMLElement, why: string) => (reason = why),
    });
    await controller.ready;
    return {
      enhanced: p.hasAttribute("data-justif"),
      reason: reason as string | null,
      textKept: p.innerText === before,
    };
  });
  expect(result.enhanced).toBe(false);
  expect(result.reason).toContain("shadow root");
  expect(result.textKept).toBe(true);
});

test("an atomic box keeps the line-breaking properties it inherited from the paragraph", async ({
  page,
}) => {
  // The enhancement resets these on the paragraph and on every segment; an
  // inline-block that wraps its own content inherited the author's values and
  // must keep laying out under them.
  const declarations: Record<string, string> = {
    hyphens: "hyphens:auto;-webkit-hyphens:auto",
    "overflow-wrap": "overflow-wrap:anywhere",
    "word-break": "word-break:break-all",
    "line-break": "line-break:anywhere",
    "text-align-last": "text-align-last:justify",
  };
  const result = await page.evaluate(async (cases) => {
    const host = document.getElementById("host")!;
    host.replaceChildren();
    /** The box's size, and where its own text sits inside it. */
    const layoutOf = (box: Element) => {
      const rect = box.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(box);
      return {
        width: rect.width,
        height: rect.height,
        text: [...range.getClientRects()].map((r) =>
          [r.left - rect.left, r.top - rect.top, r.width].map((n) => Math.round(n * 10) / 10),
        ),
      };
    };
    const boxes = new Map<string, ReturnType<typeof layoutOf>>();
    const paragraphs: HTMLElement[] = [];
    for (const [name, css] of Object.entries(cases)) {
      const p = document.createElement("p");
      p.lang = "en";
      p.style.cssText = `width:440px;${css}`;
      p.innerHTML =
        "Some prose runs before an object box whose content wraps inside its own " +
        `fixed width: <span data-box="${name}" style="display:inline-block;width:70px">` +
        "extraordinarily incomprehensibilities so it is</span> and the paragraph carries on " +
        "with enough words after it to wrap over several lines of its own.";
      host.append(p);
      paragraphs.push(p);
      boxes.set(name, layoutOf(p.querySelector("[data-box]")!));
    }
    const controller = window.__justif.justify(paragraphs, {});
    await controller.ready;
    const out: Record<string, { enhanced: boolean; before: object; after: object }> = {};
    for (const [index, name] of Object.keys(cases).entries()) {
      out[name] = {
        enhanced: paragraphs[index]!.hasAttribute("data-justif"),
        before: boxes.get(name)!,
        after: layoutOf(paragraphs[index]!.querySelector("[data-box]")!),
      };
    }
    return out;
  }, declarations);
  for (const [name, verdict] of Object.entries(result)) {
    expect(verdict.enhanced, name).toBe(true);
    expect.soft(verdict.after, name).toEqual(verdict.before);
  }
});

test("word-break: keep-all keeps CJK paragraphs native, and only those", async ({ page }) => {
  // keep-all removes the breaks between CJK letters that the line model
  // offers after every cluster; it changes nothing in Latin text.
  const korean =
    "대한민국은 민주공화국이다. 대한민국의 주권은 국민에게 있고, 모든 권력은 국민으로부터 나온다. " +
    "대한민국의 국민이 되는 요건은 법률로 정한다. 국가는 법률이 정하는 바에 의하여 재외국민을 보호할 의무를 진다.";
  const style = `${CASE_STYLE};width:300px;font-family:'Apple SD Gothic Neo','Noto Sans CJK KR',sans-serif`;
  const result = await verdicts(
    page,
    `<p data-case="korean" lang="ko" style="${style}">${korean}</p>` +
      `<p data-case="korean-keep-all" lang="ko" style="${style};word-break:keep-all">${korean}</p>` +
      `<p data-case="korean-run" lang="ko" style="${style}">대한민국은 ` +
      `<span style="word-break:keep-all">${korean}</span></p>` +
      `<p data-case="latin-keep-all" style="${CASE_STYLE};word-break:keep-all">${PROSE}</p>` +
      `<p data-case="latin-run" style="${CASE_STYLE}">${PROSE} ` +
      `<span style="word-break:keep-all">${PROSE}</span></p>`,
  );
  expect(result["korean"]!.enhanced, result["korean"]!.reason ?? "").toBe(true);
  for (const name of ["korean-keep-all", "korean-run"]) {
    expect(result[name]!.enhanced, name).toBe(false);
    expect(result[name]!.reason, name).toContain("word-break: keep-all");
  }
  expectFlush("latin-keep-all", result["latin-keep-all"]!);
  expectFlush("latin-run", result["latin-run"]!);
});

test("text-indent is resolved where the model can carry it and declined where not", async ({
  page,
}) => {
  // 2em is 34px here and 5% of the 440px measure is 22px. The keywords are
  // real in both Chromium and WebKit: `hanging` indents every line BUT the
  // first, `each-line` also indents after each forced break.
  const indented = (name: string, indent: string, body = PROSE) =>
    `<p data-case="${name}" style="${CASE_STYLE};text-indent:${indent}">${body}</p>`;
  const result = await verdicts(
    page,
    indented("em", "2em") +
      indented("percent", "5%") +
      indented("calc-zero-percent", "calc(2em + 0%)") +
      indented("each-line", "2em each-line") +
      indented("zero-hanging", "0 hanging") +
      indented("calc-mixed", "calc(2em + 5%)") +
      indented("hanging", "2em hanging") +
      indented("each-line-br", "2em each-line", `${PROSE}<br>${PROSE}`) +
      indented("max", "max(1em, 5%)"),
  );
  const firstLineStarts: Record<string, number> = {
    em: 34,
    percent: 22,
    "calc-zero-percent": 34,
    "each-line": 34,
    "zero-hanging": 0,
  };
  for (const [name, start] of Object.entries(firstLineStarts)) {
    expectFlush(name, result[name]!);
    expect(result[name]!.lines[0]!.start, name).toBeCloseTo(start, 0);
    expect(result[name]!.lines[1]!.start, name).toBeCloseTo(0, 0);
  }
  for (const name of ["calc-mixed", "hanging", "each-line-br", "max"]) {
    expect(result[name]!.enhanced, name).toBe(false);
    expect(result[name]!.reason, name).toMatch(/^text-indent: /);
  }
});

test("an atomic box with an image still sizing itself stays native", async ({ page }) => {
  // The image arrives only when the test lets it: until then an <img> with no
  // declared dimensions is 0px wide, and 60px once it loads.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/late-image.svg", async (route) => {
    await gate;
    await route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="20"></svg>',
    });
  });
  const object = (img: string) => `<span style="display:inline-block">${img}</span>`;
  const markup =
    `<p data-case="undimensioned" style="${CASE_STYLE}">${PROSE} An object ` +
    `${object('<img src="/late-image.svg?a" alt="">')} sits in the text.</p>` +
    `<p data-case="dimensioned" style="${CASE_STYLE}">${PROSE} An object ` +
    `${object('<img src="/late-image.svg?b" alt="" width="60" height="20">')} sits in the text.</p>`;
  const declined = await page.evaluate(async (html) => {
    const host = document.getElementById("host")!;
    host.innerHTML = html;
    const reasons = new Map<Element, string>();
    const cases = [...host.querySelectorAll<HTMLElement>("[data-case]")];
    window.__justif.controller = window.__justif.justify(cases, {
      protrusion: false,
      hangingPunctuation: "none",
      expansion: false,
      tracking: false,
      onSkip: (el: HTMLElement, reason: string) => reasons.set(el, reason),
    });
    return Object.fromEntries(
      cases.map((el) => [
        el.dataset.case!,
        { enhanced: el.hasAttribute("data-justif"), reason: reasons.get(el) ?? null },
      ]),
    );
  }, markup);
  expect(declined["undimensioned"]!.enhanced).toBe(false);
  expect(declined["undimensioned"]!.reason).toContain("image");
  expect(declined["dimensioned"]!.enhanced, declined["dimensioned"]!.reason ?? "").toBe(true);

  release();
  const lines = await page.evaluate(async () => {
    const p = document.querySelector<HTMLElement>('[data-case="dimensioned"]')!;
    await Promise.all(
      [...p.querySelectorAll("img")].map((img) => img.decode().catch(() => undefined)),
    );
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
    return window.__justifObjectLines(p);
  });
  for (const line of lines.lines.slice(0, -1)) {
    expect.soft(Math.abs(line.right - lines.contentRight)).toBeLessThan(0.5);
  }
  expect(lines.objects.map((o) => Math.round(o.width))).toEqual([60]);
});

test("a stray byte-order mark does not read as right-to-left text", async ({ page }) => {
  // U+FEFF is ZERO WIDTH NO-BREAK SPACE, at the very end of the Arabic
  // Presentation Forms-B block but not one of its letters. Pasted text
  // carries it often.
  const result = await verdicts(
    page,
    `<p data-case="bom" style="${CASE_STYLE}">\uFEFF${PROSE}</p>` +
      `<p data-case="rtl" style="${CASE_STYLE}">${PROSE} \uFEFC</p>`,
  );
  expectFlush("bom", result["bom"]!);
  expect(result["rtl"]!.enhanced).toBe(false);
  expect(result["rtl"]!.reason).toContain("mixed direction");
});

test("an atomic box holding plaintext-only editable content stays native", async ({ page }) => {
  // A clone would take the edits, and the author's element would never see
  // them, exactly as for the other contenteditable values.
  const result = await verdicts(
    page,
    `<p data-case="editable" style="${CASE_STYLE}">${PROSE} An object ` +
      `<span style="display:inline-block"><span contenteditable="plaintext-only">edit me</span></span> ` +
      `sits in the text.</p>`,
  );
  expect(result["editable"]!.enhanced).toBe(false);
  expect(result["editable"]!.reason).toContain("content a clone would not reproduce");
});

test("a paragraph that is its own scroll container is set inside its gutter", async ({
  playwright,
  browserName,
  baseURL,
}) => {
  // Playwright hides Chromium's scrollbars by default, so this test brings
  // its own browser without that switch. WebKit takes space for any scrollbar
  // styled through ::-webkit-scrollbar. Firefox is asked for classic
  // scrollbars in place of overlay ones, which take no space.
  const browser = await playwright[browserName].launch({
    ignoreDefaultArgs: ["--hide-scrollbars"],
    firefoxUserPrefs: {
      "ui.useOverlayScrollbars": 0,
      "widget.gtk.overlay-scrollbars.enabled": false,
    },
  });
  try {
    const page = await browser.newPage({ baseURL });
    await openFixture(page);
    const scroller = "overflow-y:scroll";
    const result = await verdicts(
      page,
      "<style>.classic::-webkit-scrollbar{width:12px;background:#ddd}</style>" +
        `<p data-case="content-box" class="classic" style="${CASE_STYLE};${scroller}">${PROSE}</p>` +
        `<p data-case="border-box" class="classic" style="${CASE_STYLE};${scroller};` +
        `box-sizing:border-box;padding:0 10px;border:1px solid">${PROSE}</p>` +
        `<p data-case="rtl" class="classic" dir="rtl" style="${CASE_STYLE};${scroller}">` +
        `${RTL_PROSE}</p>` +
        `<p data-case="stable-gutter" class="classic" style="${CASE_STYLE};overflow:hidden;` +
        `scrollbar-gutter:stable">${PROSE}</p>`,
    );
    const gutters = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("[data-case]")].map((el) => {
        const style = getComputedStyle(el);
        return (
          el.offsetWidth -
          el.clientWidth -
          parseFloat(style.borderLeftWidth) -
          parseFloat(style.borderRightWidth)
        );
      }),
    );
    // The scrollbar has to actually take space, or this proves nothing.
    test.skip(
      browserName === "firefox" && gutters[0] === 0,
      "this Firefox draws overlay scrollbars whatever it is asked for",
    );
    expect(gutters[0]).toBeGreaterThan(0);
    for (const [name, verdict] of Object.entries(result)) expectFlush(name, verdict);
    // An RTL line starts at the right; it is flush at the left end too.
    for (const line of result["rtl"]!.lines.filter((l) => !l.last)) {
      expect.soft(Math.abs(line.start), `rtl: "${line.text.slice(0, 40)}"`).toBeLessThan(0.5);
    }
  } finally {
    await browser.close();
  }
});

test("a uniformly scaled or zoomed paragraph is set in its own CSS pixels", async ({ page }) => {
  await openFixture(page);
  const wrap = (transform: string, body: string) =>
    `<div style="transform:${transform};transform-origin:0 0">${body}</div>`;
  const boxed = `${CASE_STYLE};padding:0 12px;border:2px solid`;
  const plain = (name: string) => `<p data-case="${name}" style="${boxed}">${PROSE}</p>`;
  const object = (name: string) =>
    `<p data-case="${name}" style="${boxed}">${PROSE} An ` +
    // Text set flush right in the object, so a line it ends still reports
    // where the line ends.
    `<span style="display:inline-block;width:60px;text-align:right">chip</span> ` +
    `object rides along in the text of this paragraph.</p>`;
  const result = await verdicts(
    page,
    plain("plain") +
      object("object") +
      wrap("scale(0.5)", plain("scale-0.5")) +
      wrap("scale(1.5)", plain("scale-1.5")) +
      `<div style="zoom:1.5">${plain("zoom-1.5")}</div>` +
      plain("own-zoom").replace('style="', 'style="zoom:1.5;') +
      wrap("translate(30px, 10px)", plain("translated")) +
      wrap("scale(1.5)", object("scaled-object")) +
      wrap("scale(1.5)", `<p data-case="scaled-rtl" dir="rtl" style="${boxed}">${RTL_PROSE}</p>`),
  );
  for (const [name, verdict] of Object.entries(result)) expectFlush(name, verdict);
  // The same measure in CSS pixels breaks into the same lines.
  const texts = (name: string) => result[name]!.lines.map((line) => line.text);
  for (const name of ["scale-0.5", "scale-1.5", "zoom-1.5", "own-zoom", "translated"]) {
    expect(texts(name), name).toEqual(texts("plain"));
  }
  expect(texts("scaled-object")).toEqual(texts("object"));
  for (const line of result["scaled-rtl"]!.lines.filter((l) => !l.last)) {
    expect.soft(Math.abs(line.start), `scaled-rtl: "${line.text.slice(0, 40)}"`).toBeLessThan(0.5);
  }
});

test("a rotated, skewed or unevenly scaled paragraph stays native", async ({ page }) => {
  await openFixture(page);
  const wrap = (name: string, transform: string) =>
    `<div style="transform:${transform};transform-origin:0 0">` +
    `<p data-case="${name}" style="${CASE_STYLE}">${PROSE}</p></div>`;
  const result = await verdicts(
    page,
    wrap("rotate", "rotate(8deg)") +
      wrap("rotate-90", "rotate(90deg)") +
      wrap("skew", "skewX(12deg)") +
      wrap("squash", "scale(1.5, 1)") +
      wrap("perspective", "perspective(400px) rotateY(20deg)") +
      wrap("rotate-property", "none;rotate:8deg") +
      wrap("scale-property", "none;scale:1.5 1"),
  );
  for (const [name, verdict] of Object.entries(result)) {
    expect(verdict.enhanced, name).toBe(false);
    expect(verdict.reason, name).toContain("transform");
  }
});

test("zoom inside a paragraph, or a float in a scaled one, stays native", async ({ page }) => {
  await openFixture(page);
  const result = await verdicts(
    page,
    `<p data-case="inline-zoom" style="${CASE_STYLE}">In <span style="zoom:1.5">olden ` +
      `times when wishing</span> still helped one, there lived a king whose daughters ` +
      `were all beautiful; and the youngest was so beautiful that the sun itself.</p>` +
      `<div style="transform:scale(1.5);transform-origin:0 0"><p data-case="scaled-float" ` +
      `style="${CASE_STYLE}"><span style="float:left;width:40px;height:40px"></span>` +
      `${PROSE}</p></div>`,
  );
  expect(result["inline-zoom"]!.enhanced).toBe(false);
  expect(result["inline-zoom"]!.reason).toBe("zoom on inline <span>");
  expect(result["scaled-float"]!.enhanced).toBe(false);
  expect(result["scaled-float"]!.reason).toBe("float in a scaled or zoomed paragraph");
});

test("onSkip reports one reason per declined paragraph", async ({ page }) => {
  const reasons = await page.evaluate(async () => {
    const cases: Array<[string, () => HTMLElement]> = [
      [
        "margin",
        () => {
          const p = document.createElement("p");
          p.innerHTML = 'Text with a <code style="margin: 0 4px">chip</code> that has margins.';
          return p;
        },
      ],
      [
        "transform",
        () => {
          // `capitalize` is the one text-transform still out of scope: what it
          // renders depends on where a word starts, and words are measured in
          // isolation. uppercase/lowercase are measured, not skipped.
          const p = document.createElement("p");
          p.style.textTransform = "capitalize";
          p.textContent = "Transformed paragraph text renders different glyphs.";
          return p;
        },
      ],
      [
        "stretch",
        () => {
          const p = document.createElement("p");
          p.style.fontStretch = "75%";
          p.textContent = "A condensed paragraph is outside the expansion model.";
          return p;
        },
      ],
      [
        "br",
        () => {
          const p = document.createElement("p");
          p.innerHTML = "Line one<br>line two.";
          return p;
        },
      ],
      [
        "fine",
        () => {
          const p = document.createElement("p");
          p.textContent = "A perfectly ordinary paragraph of justified prose.";
          return p;
        },
      ],
    ];
    const host = document.getElementById("host")!;
    const byId = new Map<string, HTMLElement>();
    for (const [id, make] of cases) {
      const el = make();
      el.style.width = "300px";
      host.append(el);
      byId.set(id, el);
    }
    const skips: Record<string, string> = {};
    const ctl = window.__justif.justify([...byId.values()], {
      onSkip: (el: HTMLElement, reason: string) => {
        for (const [id, candidate] of byId) if (candidate === el) skips[id] = reason;
      },
    } as object);
    await ctl.ready;
    const enhancedFine = byId.get("fine")!.hasAttribute("data-justif");
    const enhancedBr = byId.get("br")!.hasAttribute("data-justif");
    ctl.destroy();
    for (const el of byId.values()) el.remove();
    return { skips, enhancedFine, enhancedBr };
  });
  expect(reasons.enhancedFine).toBe(true);
  expect(reasons.enhancedBr).toBe(true);
  expect(reasons.skips["fine"]).toBeUndefined();
  expect(reasons.skips["br"]).toBeUndefined();
  expect(reasons.skips["margin"]).toContain("margin");
  expect(reasons.skips["transform"]).toContain("text-transform");
  expect(reasons.skips["stretch"]).toContain("font-stretch");
});

test("Unicode line and paragraph separators leave paragraphs native", async ({ page }) => {
  const sources = [
    "A line separator\u2028must remain under native browser layout.",
    "A paragraph separator\u2029must remain under native browser layout.",
  ];
  await page.evaluate((texts) => {
    const host = document.createElement("div");
    host.id = "forced-separator-host";
    host.style.width = "340px";
    for (const text of texts) {
      const p = document.createElement("p");
      p.style.cssText = "font:20px/1.5 Georgia,serif;text-align:justify;margin:0";
      p.textContent = text;
      host.append(p);
    }
    document.body.append(host);
  }, sources);

  await enhance(page, {}, "#forced-separator-host p");

  const result = await page.locator("#forced-separator-host p").evaluateAll((paragraphs) =>
    paragraphs.map((p) => ({
      enhanced: p.hasAttribute("data-justif"),
      text: p.textContent,
      segments: p.querySelectorAll(".justif-seg").length,
    })),
  );
  expect(result).toEqual(sources.map((text) => ({ enhanced: false, text, segments: 0 })));
});
