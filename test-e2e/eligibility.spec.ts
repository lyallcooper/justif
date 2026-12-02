import { expect, type Page, test } from "@playwright/test";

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
// every spec, in justif.spec.ts.

async function openFixture(page: Page): Promise<void> {
  await page.goto("/test-e2e/fixture.html");
  await page.waitForFunction(() => window.__ready === true);
}

/** What justif decided for one case, and how the result renders. */
interface Verdict {
  enhanced: boolean;
  reason: string | null;
  /** Visual lines, rights relative to the content edge (so 0 is flush). */
  lines: Array<{ offset: number; text: string; last: boolean }>;
  /** Lowest word-spacing any rendered segment carries, in px. */
  minWordSpacingPx: number | null;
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
        out[el.dataset.case!] = {
          enhanced: el.hasAttribute("data-justif"),
          reason: reasons.get(el) ?? null,
          lines: geometry.lines.map((line, i) => ({
            offset: line.right - geometry.contentRight,
            text: line.texts.join(" "),
            last: i === geometry.lines.length - 1,
          })),
          minWordSpacingPx: spacings.length > 0 ? Math.min(...spacings) : null,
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
}

const PROSE =
  "In olden times when wishing still helped one, there lived a king whose " +
  "daughters were all beautiful; and the youngest was so beautiful that the sun " +
  "itself, which has seen so much, was astonished whenever it shone in her face.";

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
    .map((display) => `<p data-case="${display}" style="${CASE_STYLE};display:${display}">${PROSE}</p>`)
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
    khmer:
      "ព្រះរាជាណាចក្រកម្ពុជាជាប្រទេសមួយនៅអាស៊ីអាគ្នេយ៍ ដែលមានព្រំដែនជាប់នឹងប្រទេសថៃ ឡាវ និងវៀតណាម",
    myanmar:
      "မြန်မာနိုင်ငံသည်အရှေ့တောင်အာရှတွင်တည်ရှိသောနိုင်ငံတစ်ခုဖြစ်ပြီး အိန္ဒိယနှင့်တရုတ်နိုင်ငံတို့ကြားတွင်ရှိသည်",
    tibetan:
      "བོད་ཀྱི་སྐད་ཡིག་ནི་བོད་ཡུལ་དང་ཧི་མ་ལ་ཡའི་ཁུལ་གྱི་མི་རྣམས་ཀྱིས་བེད་སྤྱོད་གཏོང་བའི་སྐད་ཡིག་ཅིག་ཡིན།",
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
