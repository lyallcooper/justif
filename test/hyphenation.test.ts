import { describe, expect, it } from "vitest";
import { hyphenateEnUS } from "../src/hyphenation/en-us.js";
import { createHyphenator } from "../src/hyphenation/liang.js";

describe("Liang engine", () => {
  it("applies pattern digits and odd-value breaks", () => {
    // Toy patterns: break "abcd" between b and c.
    const hyphenate = createHyphenator({ patterns: "b1c", leftmin: 1, rightmin: 1 });
    expect(hyphenate("abcd")).toEqual(["ab", "cd"]);
  });

  it("reads front-coded patterns identically to spelled-out ones", () => {
    // Each token's first character says how many leading characters to reuse
    // from the pattern before it, so these three spell "a1b", "a1bc", "ab1c".
    const packed = createHyphenator({
      packed: "0a1b 3c 1b1c",
      leftmin: 1,
      rightmin: 1,
    });
    const spelled = createHyphenator({
      patterns: "a1b a1bc ab1c",
      leftmin: 1,
      rightmin: 1,
    });
    for (const word of ["abcd", "abc", "xabcy", "ab", "zzz"]) {
      expect(packed(word)).toEqual(spelled(word));
    }
    // Not a vacuous comparison: this set really does break the word.
    expect(packed("abcd").length).toBeGreaterThan(1);
  });

  it("prefers packed patterns when both forms are supplied", () => {
    const hyphenate = createHyphenator({
      patterns: "z1z",
      packed: "0b1c",
      leftmin: 1,
      rightmin: 1,
    });
    expect(hyphenate("abcd")).toEqual(["ab", "cd"]);
    expect(hyphenate("azzd")).toEqual(["azzd"]);
  });

  it("lets higher even digits suppress breaks", () => {
    const hyphenate = createHyphenator({ patterns: "b1c ab2c", leftmin: 1, rightmin: 1 });
    expect(hyphenate("abcd")).toEqual(["abcd"]);
  });

  it("honors leftmin/rightmin", () => {
    const hyphenate = createHyphenator({ patterns: "a1b", leftmin: 2, rightmin: 2 });
    expect(hyphenate("ab")).toEqual(["ab"]);
    expect(hyphenate("abcc")).toEqual(["abcc"]); // break would leave 1 letter left
    expect(hyphenate("aabb")).toEqual(["aa", "bb"]); // exactly 2+2 is allowed
  });

  it("respects exceptions verbatim", () => {
    const hyphenate = createHyphenator({
      patterns: "a1b",
      exceptions: "ta-ble project",
      leftmin: 1,
      rightmin: 1,
    });
    expect(hyphenate("table")).toEqual(["ta", "ble"]);
    expect(hyphenate("project")).toEqual(["project"]);
  });

  it("matches capitalised exceptions against the lowercased words it receives", () => {
    const hyphenate = createHyphenator({
      patterns: "a1b l1m",
      exceptions: "Ta-ble Helmut",
      leftmin: 1,
      rightmin: 1,
    });
    // Fragments come back lowercased so they rejoin to the input word.
    expect(hyphenate("table")).toEqual(["ta", "ble"]);
    expect(hyphenate("helmut")).toEqual(["helmut"]);
  });
});

describe("en-US patterns (TeX's classic results)", () => {
  const cases: Array<[string, string]> = [
    ["hyphenation", "hy-phen-ation"],
    ["concatenation", "con-cate-na-tion"],
    ["mathematics", "math-e-mat-ics"],
    ["typography", "ty-pog-ra-phy"],
    // rightmin 3 forbids the folklore "com-put-er"; TeX itself agrees.
    ["computer", "com-puter"],
    ["algorithm", "al-go-rithm"],
    ["reciprocity", "reci-procity"], // exception list
    ["associate", "as-so-ciate"], // exception list
    ["table", "ta-ble"], // exception list
    ["project", "project"], // exception list: never hyphenated
    ["present", "present"], // exception list: never hyphenated
    [
      "supercalifragilisticexpialidocious",
      "su-per-cal-ifrag-ilis-tic-ex-pi-ali-do-cious",
    ],
  ];

  for (const [word, expected] of cases) {
    it(`${word} → ${expected}`, () => {
      expect(hyphenateEnUS(word).join("-")).toBe(expected);
    });
  }

  it("pieces always rejoin to the input word", () => {
    const words =
      "in olden times when wishing still helped one there lived king whose daughters were all beautiful youngest astonished whenever fountain plaything favorite".split(
        " ",
      );
    for (const word of words) {
      expect(hyphenateEnUS(word).join("")).toBe(word);
      for (const piece of hyphenateEnUS(word)) expect(piece.length).toBeGreaterThan(0);
    }
  });

  it("never breaks closer than leftmin 2 / rightmin 3", () => {
    for (const word of ["about", "eaten", "idea", "aroma", "opera"]) {
      const pieces = hyphenateEnUS(word);
      expect(pieces[0]!.length).toBeGreaterThanOrEqual(2);
      expect(pieces[pieces.length - 1]!.length).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("createHyphenator (public engine for other languages)", () => {
  it("drives arbitrary TeX pattern data", () => {
    const h = createHyphenator({ patterns: "s1t", leftmin: 2, rightmin: 3 });
    expect(h("hostel")).toEqual(["hos", "tel"]);
  });

  it("handles non-ASCII letters in patterns and words", () => {
    const h = createHyphenator({ patterns: "u1s", leftmin: 2, rightmin: 3 });
    expect(h("häuser")).toEqual(["häu", "ser"]);
  });

  it("matches patterns containing characters outside the BMP", () => {
    // U+1D51E MATHEMATICAL FRAKTUR SMALL A is a surrogate pair in UTF-16.
    const h = createHyphenator({ patterns: "1𝔞 𝔟1", leftmin: 1, rightmin: 1 });
    expect(h("x𝔞y")).toEqual(["x", "𝔞y"]);
    expect(h("x𝔟y")).toEqual(["x𝔟", "y"]);
  });

  it("counts hyphenmins in characters and never splits a surrogate pair", () => {
    const h = createHyphenator({ patterns: "1𝔟 1𝔠 1𝔡", leftmin: 2, rightmin: 2 });
    // Each letter is two UTF-16 units; only the middle break is two
    // characters from both ends.
    expect(h("𝔞𝔟𝔠𝔡")).toEqual(["𝔞𝔟", "𝔠𝔡"]);
    // A break point that lands between the halves of a pair is ignored.
    const lone = createHyphenator({ patterns: "\uD835" + "1" + "\uDD1E", leftmin: 1, rightmin: 1 });
    expect(lone("x𝔞y")).toEqual(["x𝔞y"]);
  });

  it("honors exceptions and hyphenmins", () => {
    const h = createHyphenator({
      patterns: "s1t",
      exceptions: "host-el a-sun-der",
      leftmin: 2,
      rightmin: 3,
    });
    // The exception replaces the patterns' hos|tel, and its own break would
    // leave two letters after it, so with rightmin 3 the word stays whole
    // (TeX applies the hyphenmins to exception breaks too).
    expect(h("hostel")).toEqual(["hostel"]);
    // Breaks outside the hyphenmins merge their fragments; the rest survive.
    expect(h("asunder")).toEqual(["asun", "der"]);
    // Shorter than leftmin + rightmin: never broken.
    expect(h("stst")).toEqual(["stst"]);
  });
});
