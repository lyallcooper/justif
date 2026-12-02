// `window.__justif`, `window.__ready` and `window.__justifLines` are typed by
// the global declaration in helpers/fixture.ts.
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

test('the drop-in hyphenates İ words in a lang="tr" paragraph', async ({ page }) => {
  // Every word holds an İ, which the default lowercase mapping turns into
  // i + U+0307: a hyphenator handed that form offers no usable break, so
  // without Turkish folding this paragraph could not hyphenate at all.
  const words =
    "İstanbul İngilizce İstatistikleri İlkokullarında İşletmecilerin İhracatçılarının " +
    "İnsanlığın İlerlemesindeki İzmirlilerin İletişimcilerinin İSTANBULLULAR BİLGİSAYARCILAR";
  await page.route(`**${PAGE}`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: dropInPage(`<p id="tr" lang="tr">${words}</p>`),
    }),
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

/**
 * Paragraphs whose `text-transform` renders differently in their own
 * language than in the document's (`<html lang="en">`): Greek uppercase
 * drops the tonos, Turkish lowercase gives dotless ı for I and plain i for
 * İ, and Turkish uppercase gives İ for i.
 */
const TRANSFORMED: Array<{ lang: string; transform: string; font: string; text: string }> = [
  {
    lang: "el",
    transform: "uppercase",
    font: "Georgia, serif",
    text:
      "Η ελληνική γλώσσα είναι μία από τις αρχαιότερες γλώσσες του κόσμου και ομιλείται " +
      "σήμερα από περίπου δεκατρία εκατομμύρια ανθρώπους στην Ελλάδα και την Κύπρο, όπου " +
      "είναι η επίσημη γλώσσα του κράτους, ενώ η γραπτή της ιστορία ξεπερνά τα τρία " +
      "χιλιάδες χρόνια και άφησε ανεξίτηλο αποτύπωμα στη φιλοσοφία και τις επιστήμες.",
  },
  {
    lang: "tr",
    transform: "lowercase",
    font: "Arial, sans-serif",
    text:
      "İSTANBUL TÜRKİYE'NİN EN KALABALIK ŞEHRİ VE EKONOMİK, KÜLTÜREL VE TARİHÎ MERKEZİDİR. " +
      "IŞIKLI CADDELERİ, KIRMIZI TRAMVAYLARI VE İSTİKLAL CADDESİ BOYUNCA DİZİLEN " +
      "DÜKKÂNLARIYLA ÜNLÜDÜR; BİLGİSAYAR MÜHENDİSLİĞİ, İLETİŞİM VE İKTİSAT GİBİ ALANLARDA " +
      "İSİM YAPMIŞ BİRÇOK ÜNİVERSİTESİ İLE DE BİLİNİR.",
  },
  {
    lang: "tr",
    transform: "uppercase",
    font: "Georgia, serif",
    text:
      "istanbul türkiye'nin en kalabalık şehri ve ekonomik, kültürel ve tarihî merkezidir. " +
      "ışıklı caddeleri, kırmızı tramvayları ve istiklal caddesi boyunca dizilen " +
      "dükkânlarıyla ünlüdür; bilgisayar mühendisliği, iletişim ve iktisat gibi alanlarda " +
      "isim yapmış birçok üniversitesi ile de bilinir.",
  },
];

test.describe("text-transform in the paragraph's own language", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/test-e2e/fixture.html");
    await page.waitForFunction(() => window.__ready === true);
  });

  for (const { lang, transform, font, text } of TRANSFORMED) {
    test(`lang="${lang}" ${transform} lines end flush at the measure`, async ({ page }) => {
      const result = await page.evaluate(
        async ([lang, transform, font, text]) => {
          const host = document.createElement("div");
          host.style.width = "300px";
          const p = document.createElement("p");
          p.lang = lang;
          p.style.cssText =
            `font: 17px/1.45 ${font}; text-align: justify; text-transform: ${transform};` +
            "margin: 0; padding: 0; border: 0;";
          p.textContent = text;
          host.append(p);
          document.body.append(host);
          // How far the paragraph's own rendering of its text is from the
          // document language's: the error a probe outside the paragraph's
          // language would make.
          const widthIn = (language: string) => {
            const span = document.createElement("span");
            span.lang = language;
            span.style.cssText = `font: 17px ${font}; text-transform: ${transform}; white-space: pre;`;
            span.textContent = text;
            document.body.append(span);
            const width = span.getBoundingClientRect().width;
            span.remove();
            return width;
          };
          const languageGap = widthIn(lang) - widthIn("en");
          const j = window.__justif;
          j.controller?.destroy();
          // Nothing hangs past the measure, so every full line must end on it.
          j.controller = j.justify([p], { protrusion: false, hangingPunctuation: "none" });
          await j.controller.ready;
          const enhanced = p.querySelector(".justif-seg") !== null;
          const g = window.__justifLines(p);
          return {
            languageGap,
            enhanced,
            // Every line but the last should end at the content edge.
            misses: g.lines.slice(0, -1).map((l) => l.right - g.contentRight),
          };
        },
        [lang, transform, font, text] as const,
      );
      expect(result.enhanced).toBe(true);
      expect(result.misses.length).toBeGreaterThan(2);
      for (const miss of result.misses) expect(Math.abs(miss)).toBeLessThan(0.5);
      // Report, rather than require, whether this font makes the two
      // languages' renderings differ: where they do not, the paragraph
      // cannot show the error at all.
      test.info().annotations.push({
        type: "language gap",
        description: `${result.languageGap.toFixed(2)}px`,
      });
    });
  }
});
