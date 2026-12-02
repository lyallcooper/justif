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
  const styleWith = (textTransform: string): CSSStyleDeclaration => {
    const computed: Record<string, string> = { "text-transform": textTransform };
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
});
