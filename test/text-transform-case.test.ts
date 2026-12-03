import { describe, expect, it } from "vitest";
import { caseTransformedText } from "../src/core/types.js";
import { fontSpecOf } from "../src/dom/measure.js";

describe("caseTransformedText", () => {
  it("maps case by the run's language, as engines do for text-transform", () => {
    expect(caseTransformedText("istanbul", "uppercase", "tr")).toBe("İSTANBUL");
    expect(caseTransformedText("ISPARTA", "lowercase", "tr")).toBe("ısparta");
    expect(caseTransformedText("ISPARTA", "lowercase", "tr-TR")).toBe("ısparta");
    expect(caseTransformedText("άνθρωπος", "uppercase", "el")).toBe("ΑΝΘΡΩΠΟΣ");
    // Lithuanian keeps the accent above the dot: one source unit, three out.
    expect(caseTransformedText("Ì", "lowercase", "lt")).toHaveLength(3);
  });

  it("treats an underscore tag like its hyphenated form", () => {
    expect(caseTransformedText("istanbul", "uppercase", "tr_TR")).toBe("İSTANBUL");
  });

  it("falls back to the default mapping without a usable language", () => {
    for (const lang of [undefined, null, "", "not a tag!"]) {
      expect(caseTransformedText("istanbul", "uppercase", lang)).toBe("ISTANBUL");
      expect(caseTransformedText("İ", "lowercase", lang)).toBe("i̇");
    }
    expect(caseTransformedText("straße", "uppercase", "de")).toBe("STRASSE");
  });

  it("passes text through for anything but uppercase and lowercase", () => {
    expect(caseTransformedText("istanbul", "capitalize", "tr")).toBe("istanbul");
    expect(caseTransformedText("istanbul", undefined, "tr")).toBe("istanbul");
  });
});

describe("fontSpecOf content language", () => {
  // `locale` is the engine's computed -webkit-locale: "auto" where it knows
  // the property and the content has no language, absent where it does not
  // know the property at all (Firefox).
  const styleWith = (
    textTransform: string,
    locale: string | null = "auto",
  ): CSSStyleDeclaration => {
    const computed: Record<string, string> = { "text-transform": textTransform };
    if (locale !== null) computed["-webkit-locale"] = locale;
    return {
      fontStyle: "normal",
      fontWeight: "400",
      fontSize: "16px",
      fontFamily: "Test",
      letterSpacing: "normal",
      wordSpacing: "0px",
      fontStretch: "100%",
      fontVariationSettings: "normal",
      direction: "ltr",
      getPropertyValue: (name: string) => computed[name] ?? "",
    } as unknown as CSSStyleDeclaration;
  };
  const inLang = (lang: string | null): Element =>
    ({
      closest: () => (lang === null ? null : { getAttribute: () => lang }),
    }) as unknown as Element;

  it("records the nearest lang only when a transform depends on it", () => {
    expect(fontSpecOf(styleWith("uppercase"), inLang("tr")).lang).toBe("tr");
    expect(fontSpecOf(styleWith("uppercase"), inLang(null)).lang).toBeNull();
    expect(fontSpecOf(styleWith("none"), inLang("tr")).lang).toBeNull();
    expect(fontSpecOf(styleWith("uppercase")).lang).toBeNull();
  });

  it("keys widths by language under a transform and shares them otherwise", () => {
    const key = (transform: string, lang: string | null): string =>
      fontSpecOf(styleWith(transform), inLang(lang)).key;
    expect(key("uppercase", "tr")).not.toBe(key("uppercase", "en"));
    expect(key("uppercase", "")).not.toBe(key("uppercase", null));
    expect(key("none", "tr")).toBe(key("none", "en"));
  });

  it("takes the shaping language from the engine, or from the nearest lang without one", () => {
    const locale = (computed: string | null, lang: string | null): string =>
      fontSpecOf(styleWith("none", computed), inLang(lang)).locale;
    // Chromium quotes the computed value and WebKit does not.
    expect(locale('"tr"', "en")).toBe("tr");
    expect(locale("TR", "en")).toBe("tr");
    expect(locale("auto", "en")).toBe("");
    // An engine that computes nothing: the attribute stands in.
    expect(locale(null, "tr-TR")).toBe("tr-tr");
    expect(locale(null, "")).toBe("");
    expect(locale(null, null)).toBe("");
    expect(fontSpecOf(styleWith("none", null)).locale).toBe("");
    // So widths there are keyed by language too.
    const key = (lang: string): string => fontSpecOf(styleWith("none", null), inLang(lang)).key;
    expect(key("tr")).not.toBe(key("en"));
  });
});
