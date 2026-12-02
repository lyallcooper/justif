import { describe, expect, it } from "vitest";
import { moduleFor } from "../src/auto-languages.js";

describe("moduleFor", () => {
  it.each([
    // No `lang` anywhere: the documented American English default.
    [null, "en-us"],
    // An explicitly empty `lang` declares the language unknown.
    ["", null],
    ["  ", null],
    ["en", "en-us"],
    ["en-US", "en-us"],
    ["en-CA", "en-us"],
    ["en-PH", "en-us"],
    ["en-GB", "en-gb"],
    ["en-gb", "en-gb"],
    ["EN-gb", "en-gb"],
    ["en_GB", "en-gb"],
    ["en-GB-oxendict", "en-gb"],
    ["en-GB-x-house", "en-gb"],
    ["en-Latn-GB", "en-gb"],
    ["en-UK", "en-gb"],
    ["en-AU", "en-gb"],
    ["en-NZ", "en-gb"],
    ["en-IE", "en-gb"],
    ["en-IN", "en-gb"],
    ["en-ZA", "en-gb"],
    ["en-SG", "en-gb"],
    ["en-001", "en-gb"],
    // A region only counts in region position: these are not British.
    ["en-x-gb", "en-us"],
    ["en-u-rg-gbzzzz", "en-us"],
    ["en-Latn", "en-us"],
    ["de", "de"],
    ["de-DE", "de"],
    ["de-CH-1996", "de"],
    ["DE_at", "de"],
    ["no", "nb"],
    ["no-NO", "nb"],
    ["nb", "nb"],
    ["nn", "nn"],
    ["pt-BR", "pt"],
    ["pt-PT", "pt"],
    ["fr-CA", "fr"],
    // Every Turkish tag reaches the module that folds case the Turkish way.
    ["tr", "tr"],
    ["tr-TR", "tr"],
    ["TR_tr", "tr"],
    ["tr-CY", "tr"],
    // Unbundled languages get no patterns at all.
    // Azerbaijani shares Turkish casing, but not its word division.
    ["az", null],
    ["az-Latn-AZ", null],
    ["zh-Hant", null],
    ["cs", null],
    ["ja-JP", null],
    ["und", null],
    // The routing tables are Maps, so names on Object.prototype are not languages.
    ["constructor", null],
    ["toString", null],
    ["en-constructor", "en-us"],
    // Only English has regional modules; a British region elsewhere changes nothing.
    ["de-GB", "de"],
    ["no-GB", "nb"],
  ])("%j → %j", (lang, id) => {
    expect(moduleFor(lang)).toBe(id);
  });
});
