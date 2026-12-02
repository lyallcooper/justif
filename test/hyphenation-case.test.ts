import { describe, expect, it } from "vitest";
import { buildItems } from "../src/core/items.js";
import { defaultBuildOptions, type Hyphenate, type Item, ItemType } from "../src/core/types.js";
import { hyphenateCa } from "../src/hyphenation/ca.js";
import { hyphenateDa } from "../src/hyphenation/da.js";
import { hyphenateDe } from "../src/hyphenation/de.js";
import { hyphenateEl } from "../src/hyphenation/el.js";
import { hyphenateEnGB } from "../src/hyphenation/en-gb.js";
import { hyphenateEnUS } from "../src/hyphenation/en-us.js";
import { hyphenateEs } from "../src/hyphenation/es.js";
import { hyphenateFi } from "../src/hyphenation/fi.js";
import { hyphenateFr } from "../src/hyphenation/fr.js";
import { hyphenateHr } from "../src/hyphenation/hr.js";
import { hyphenateHu } from "../src/hyphenation/hu.js";
import { hyphenateIt } from "../src/hyphenation/it.js";
import { createHyphenator } from "../src/hyphenation/liang.js";
import { hyphenateNb } from "../src/hyphenation/nb.js";
import { hyphenateNl } from "../src/hyphenation/nl.js";
import { hyphenatePl } from "../src/hyphenation/pl.js";
import { hyphenatePt } from "../src/hyphenation/pt.js";
import { hyphenateRu } from "../src/hyphenation/ru.js";
import { hyphenateSk } from "../src/hyphenation/sk.js";
import { hyphenateSl } from "../src/hyphenation/sl.js";
import { hyphenateSv } from "../src/hyphenation/sv.js";
import { hyphenateTr } from "../src/hyphenation/tr.js";
import { hyphenateUk } from "../src/hyphenation/uk.js";
import { resolveOptions } from "../src/options.js";
import { frogKing } from "./fixtures/frogKing.js";
import { mockMeasure, mockRun } from "./helpers/mock.js";

/** The box texts buildItems makes of `text`: the fragments a word is cut into. */
function fragments(text: string, hyphenate: Hyphenate): string[] {
  return buildItems([{ text, run: 0 }], [mockRun()], { ...defaultBuildOptions, hyphenate }, mockMeasure)
    .items.filter((it) => it.type === ItemType.Box)
    .map((it) => (it as Extract<Item, { type: typeof ItemType.Box }>).text);
}

describe("Turkish case folding", () => {
  it.each([
    // İ-initial words: the default mapping lowercases İ to i + U+0307, which
    // used to make the item builder reject every break in the word.
    ["İstanbul", ["İs", "tan", "bul"]],
    ["İngilizce", ["İn", "gi", "liz", "ce"]],
    ["İzmir", ["İz", "mir"]],
    // İ mid-word, as all-caps text writes it.
    ["BİLGİSAYAR", ["BİL", "Gİ", "SA", "YAR"]],
    ["ÜNİVERSİTE", ["ÜNİ", "VER", "Sİ", "TE"]],
    ["İSTANBUL", ["İS", "TAN", "BUL"]],
    // Dotless I, capital and lowercase.
    ["ISPARTA", ["IS", "PAR", "TA"]],
    ["Isparta", ["Is", "par", "ta"]],
    ["KIRMIZI", ["KIR", "MI", "ZI"]],
    ["Işıklar", ["Işık", "lar"]],
  ])("cuts %s at the original string's offsets", (word, expected) => {
    expect(hyphenateTr(word)).toEqual(expected);
    expect(fragments(word, hyphenateTr)).toEqual(expected);
  });

  it("hyphenates İ words inside running text and keeps punctuation", () => {
    expect(fragments("«İstanbul,» dedi.", hyphenateTr)).toEqual(["«İs", "tan", "bul,»", "dedi."]);
  });

  it("hyphenates a decomposed İ (I + U+0307) like the composed one", () => {
    const word = "İstanbul".normalize("NFD");
    expect(word.length).toBe(9);
    expect(fragments(word, hyphenateTr)).toEqual(["İs".normalize("NFD"), "tan", "bul"]);
  });

  it("looks I up as dotless ı and İ as dotted i, in patterns and exceptions alike", () => {
    // Exceptions make the lookup key observable: "ılık" and "ilik" are
    // different Turkish words, and only the dotless one is listed here.
    const h = createHyphenator({ patterns: "", exceptions: "ı-lık İ-lik-ler", leftmin: 1, rightmin: 1, locale: "tr" });
    expect(h("ILIK")).toEqual(["I", "LIK"]);
    expect(h("Ilık")).toEqual(["I", "lık"]);
    expect(h("ılık")).toEqual(["ı", "lık"]);
    // Dotted: the capitalised entry is keyed as "ilikler".
    expect(h("İLİKLER")).toEqual(["İ", "LİK", "LER"]);
    expect(h("ilikler")).toEqual(["i", "lik", "ler"]);
    // Neither key matches the other dot.
    expect(h("ilik")).toEqual(["ilik"]);
    expect(h("ılıkler")).toEqual(["ılıkler"]);
    // Default folding takes I to i, so the dotless entry cannot match it.
    const neutral = createHyphenator({ patterns: "", exceptions: "ı-lık", leftmin: 1, rightmin: 1 });
    expect(neutral("ILIK")).toEqual(["ILIK"]);
  });
});

describe("case folding that changes a word's length", () => {
  it("maps breaks back through İ's two-unit default lowercase", () => {
    // Outside Turkish, İ lowercases to i + U+0307; the breaks still land on
    // the source word's own offsets.
    const pieces = hyphenateEnUS("İndependence");
    expect(pieces.join("")).toBe("İndependence");
    expect(pieces).toEqual(["İn", "de", "pen", "dence"]);
    expect(fragments("İndependence", hyphenateEnUS)).toEqual(pieces);
  });

  it("drops a break inside one character's fold and keeps one beside it", () => {
    // Lithuanian lowercases Ì (U+00CC) to i + U+0307 + U+0300: three units.
    const inside = createHyphenator({ patterns: "i1", leftmin: 1, rightmin: 1, locale: "lt" });
    expect("Ì".toLocaleLowerCase("lt")).toBe("i̇̀");
    expect(inside("aÌbc")).toEqual(["aÌbc"]);
    expect(inside("aibc")).toEqual(["ai", "bc"]);
    const after = createHyphenator({ patterns: "1b", leftmin: 1, rightmin: 1, locale: "lt" });
    expect(after("aÌbc")).toEqual(["aÌ", "bc"]);
  });

  it("keys and splits a length-changing exception with the same fold", () => {
    const h = createHyphenator({ patterns: "", exceptions: "İs-tan-bul", leftmin: 1, rightmin: 1 });
    expect(h("İSTANBUL")).toEqual(["İS", "TAN", "BUL"]);
    expect(h("İstanbul")).toEqual(["İs", "tan", "bul"]);
  });
});

describe("bundled hyphenators take words in any case", () => {
  it.each([
    ["en-us", hyphenateEnUS, "HYPHENATION", ["HY", "PHEN", "ATION"]],
    ["en-us", hyphenateEnUS, "Typography", ["Ty", "pog", "ra", "phy"]],
    ["de", hyphenateDe, "SILBENTRENNUNG", ["SIL", "BEN", "TREN", "NUNG"]],
    ["fr", hyphenateFr, "TYPOGRAPHIE", ["TY", "PO", "GRA", "PHIE"]],
    // Greek final sigma: the whole-word fold gives ς, and the patterns
    // treat it as they treat σ.
    ["el", hyphenateEl, "ΑΝΘΡΩΠΟΣ", ["ΑΝ", "ΘΡΩ", "ΠΟΣ"]],
    ["el", hyphenateEl, "Άνθρωπος", ["Άν", "θρω", "πος"]],
    ["ru", hyphenateRu, "ТИПОГРАФИКА", ["ТИ", "ПО", "ГРА", "ФИ", "КА"]],
  ])("%s: %s", (_id, h, word, expected) => {
    expect(h(word)).toEqual(expected);
    expect(fragments(word, h)).toEqual(expected);
  });

  it("applies exceptions to every casing of their word", () => {
    expect(hyphenateEnUS("TABLE")).toEqual(["TA", "BLE"]);
    expect(hyphenateEnUS("Project")).toEqual(["Project"]);
    expect(hyphenateNb("Armstrong")).toEqual(["Arm", "strong"]);
    expect(hyphenateNb("ARMSTRONG")).toEqual(["ARM", "STRONG"]);
    expect(hyphenateNb("HELMUT")).toEqual(["HELMUT"]);
  });

  it("declare that they fold case, and keep declaring it once memoized", () => {
    // The modules type their export as a plain function; the flag is a
    // runtime property for the item builder to read.
    expect((hyphenateTr as Hyphenate).foldsCase).toBe(true);
    expect((hyphenateEnUS as Hyphenate).foldsCase).toBe(true);
    expect(resolveOptions({ hyphenate: hyphenateTr }).hyphenate?.foldsCase).toBe(true);
    expect(resolveOptions({ hyphenate: (w) => [w] }).hyphenate?.foldsCase).toBe(false);
  });
});

describe("custom hyphenators keep the documented lowercase contract", () => {
  it("are handed the word lowercased, including through the memo", () => {
    const calls: string[] = [];
    const custom = (word: string) => {
      calls.push(word);
      return [word];
    };
    fragments("Wonderful ISTANBUL", custom);
    fragments("Wonderful", resolveOptions({ hyphenate: custom }).hyphenate!);
    expect(calls).toEqual(["wonderful", "istanbul", "wonderful"]);
  });

  it("are handed the word as written when they declare foldsCase", () => {
    const calls: string[] = [];
    const custom = Object.assign(
      (word: string) => {
        calls.push(word);
        return [word];
      },
      { foldsCase: true },
    );
    fragments("Wonderful İstanbul", custom);
    expect(calls).toEqual(["Wonderful", "İstanbul"]);
  });
});

describe("languages without special casing are unaffected", () => {
  // Every word in three casings. A plain wrapper hides `foldsCase`, so the
  // item builder takes its lowercase path: the language's results must not
  // depend on which side does the folding.
  const casings = (words: string[]) =>
    words.flatMap((w) => [w.toLowerCase(), w[0]!.toUpperCase() + w.slice(1).toLowerCase(), w.toUpperCase()]);
  // Shorter words are never offered to a hyphenator at all.
  const english = casings(frogKing.split(/[^A-Za-z]+/).filter((w) => w.length >= 5));
  const LANGS: Array<[string, Hyphenate, string[]]> = [
    ["en-us", hyphenateEnUS, english],
    ["en-gb", hyphenateEnGB, english],
    ["ca", hyphenateCa, casings(["desenvolupament", "comunicació", "biblioteca", "electricitat"])],
    ["da", hyphenateDa, casings(["sammensætning", "orddeling", "københavn", "udviklingen"])],
    ["de", hyphenateDe, casings(["donaudampfschifffahrt", "straßenbahn", "österreichisch", "mädchenhandelsschule"])],
    ["el", hyphenateEl, casings(["τυπογραφία", "πανεπιστήμιο", "αρχιτεκτονική", "επικοινωνία", "άνθρωπος"])],
    ["es", hyphenateEs, casings(["justificación", "electricidad", "universidad", "desarrollo"])],
    ["fi", hyphenateFi, casings(["kirjoittaminen", "yliopisto", "kansainvälinen", "järjestelmä"])],
    ["fr", hyphenateFr, casings(["développement", "anticonstitutionnellement", "bibliothèque", "œuvre"])],
    ["hr", hyphenateHr, casings(["tipografija", "sveučilište", "književnost", "zajednica"])],
    ["hu", hyphenateHu, casings(["elválasztás", "egészségügyi", "megszentségteleníthetetlenség"])],
    ["it", hyphenateIt, casings(["precipitevolissimevolmente", "università", "biblioteca"])],
    ["nb", hyphenateNb, casings(["skrivemaskin", "orddeling", "universitetet", "kjærlighet", "armstrong"])],
    ["nl", hyphenateNl, casings(["lettergrepen", "woordafbreking", "ontwikkeling", "ziekenhuis"])],
    ["pl", hyphenatePl, casings(["typografia", "przedsiębiorstwo", "rzeczywistość", "źdźbło"])],
    ["pt", hyphenatePt, casings(["tipografia", "desenvolvimento", "universidade", "comunicação"])],
    ["ru", hyphenateRu, casings(["типографика", "достопримечательность", "электричество"])],
    ["sk", hyphenateSk, casings(["typografia", "univerzita", "spoločnosť", "metóda"])],
    ["sl", hyphenateSl, casings(["tipografija", "univerza", "računalnik", "skupnost"])],
    ["sv", hyphenateSv, casings(["avstavning", "universitetet", "utveckling", "sjukhuset"])],
    ["uk", hyphenateUk, casings(["видавництво", "університет", "незалежність", "програмування"])],
  ];

  it.each(LANGS)("%s", (_id, h, words) => {
    const legacy = (word: string) => h(word);
    let hyphenated = 0;
    for (const word of words) {
      const pieces = fragments(word, h);
      expect(pieces, word).toEqual(fragments(word, legacy));
      // Lowercase input folds to itself: the result is the patterns' own.
      expect(h(word.toLowerCase()).join("-"), word).toBe(h(word).join("-").toLowerCase());
      if (pieces.length > 1) hyphenated++;
    }
    // Not vacuous: a good share of the words really are split.
    expect(hyphenated).toBeGreaterThan(words.length / 4);
  });
});
