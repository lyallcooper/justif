// `window.__justif`, `window.__ready` and `window.__justifLines` are typed by
// justif.spec.ts's global declaration, as in core-text.spec.ts.
import { expect, test } from "@playwright/test";

/** A page served from the fixture server's origin, so that the drop-in's
 * relative import of its pattern modules resolves to dist/hyphenate. */
const PAGE = "/test-e2e/hyphenation-locale.html";

function dropInPage(body: string): string {
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>` +
    `p { font: 17px/1.45 Georgia, serif; width: 180px; text-align: justify; margin: 0 0 1em; }` +
    `</style></head><body>${body}<script type="module" src="/dist/auto.js"></script></body></html>`
  );
}

test("the drop-in hyphenates İ words in a lang=\"tr\" paragraph", async ({ page }) => {
  // Every word holds an İ, which the default lowercase mapping turns into
  // i + U+0307: a hyphenator handed that form offers no usable break, so
  // without Turkish folding this paragraph could not hyphenate at all.
  const words =
    "İstanbul İngilizce İstatistikleri İlkokullarında İşletmecilerin İhracatçılarının " +
    "İnsanlığın İlerlemesindeki İzmirlilerin İletişimcilerinin İSTANBULLULAR BİLGİSAYARCILAR";
  await page.route(`**${PAGE}`, (route) =>
    route.fulfill({ contentType: "text/html", body: dropInPage(`<p id="tr" lang="tr">${words}</p>`) }),
  );
  await page.goto(PAGE);
  await page.waitForFunction(() => (window as Window & { justif?: unknown }).justif !== undefined);
  await page.evaluate(async () => {
    await (window as Window & { justif?: { booted: Promise<void> } }).justif!.booted;
  });

  const result = await page.evaluate(() => {
    const p = document.getElementById("tr")!;
    // Each hyphen joins the text before it to the text after it; the word it
    // splits runs from the last space before to the first space after.
    const splits: string[] = [];
    for (const hyphen of p.querySelectorAll(".justif-hyphen")) {
      const before = document.createRange();
      before.setStart(p, 0);
      before.setEndBefore(hyphen);
      const after = document.createRange();
      after.setStartAfter(hyphen);
      after.setEnd(p, p.childNodes.length);
      const head = before.toString().split(/\s+/).pop()!;
      const tail = after.toString().split(/\s+/)[0]!;
      splits.push(`${head}-${tail}`);
    }
    return {
      splits,
      text: p.textContent,
      // The engine's own case mappings, which the hyphenator relies on.
      turkish: "Iİ".toLocaleLowerCase("tr"),
      neutral: "İ".toLowerCase(),
    };
  });
  expect(result.turkish).toBe("ıi");
  expect(result.neutral).toBe("i̇");
  expect(result.text).toBe(words);
  expect(result.splits.length).toBeGreaterThan(0);
  expect(result.splits.some((s) => s.startsWith("İ"))).toBe(true);
  // Each split falls where the Turkish patterns break that word: its head is
  // one of the word's syllable prefixes.
  const prefixes = await page.evaluate(async (splits) => {
    const url = "/dist/hyphenate/tr.js";
    const { hyphenateTr } = (await import(url)) as { hyphenateTr(w: string): string[] };
    return splits.map((split) => {
      const word = split.replace("-", "").replace(/[^\p{L}]+$/u, "");
      return hyphenateTr(word).map((_, k, pieces) => pieces.slice(0, k + 1).join(""));
    });
  }, result.splits);
  for (const [i, split] of result.splits.entries()) {
    expect(prefixes[i], split).toContain(split.split("-")[0]);
  }
});
