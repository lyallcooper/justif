// Generated from manifest.ts by tools/sync-languages.mjs. Do not edit;
// change the manifest and run `npm run sync:languages`.
//
// The drop-in's routing from a paragraph's language to a bundled module,
// reduced to two lookup tables so that dist/auto.js carries these rather than
// the whole manifest.

/** Primary language subtag to module id, where no regional entry applies. */
export const MODULE_BY_SUBTAG: ReadonlyMap<string, string> = new Map([
  ["ca", "ca"],
  ["da", "da"],
  ["de", "de"],
  ["el", "el"],
  ["en", "en-us"],
  ["es", "es"],
  ["fi", "fi"],
  ["fr", "fr"],
  ["hr", "hr"],
  ["hu", "hu"],
  ["it", "it"],
  ["nb", "nb"],
  ["nl", "nl"],
  ["nn", "nn"],
  ["no", "nb"],
  ["pl", "pl"],
  ["pt", "pt"],
  ["ru", "ru"],
  ["sk", "sk"],
  ["sl", "sl"],
  ["sv", "sv"],
  ["tr", "tr"],
  ["uk", "uk"],
]);

/** Primary language subtag to region subtag to module id. */
export const MODULE_BY_REGION: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  [
    "en",
    new Map([
      ["001", "en-gb"],
      ["150", "en-gb"],
      ["au", "en-gb"],
      ["gb", "en-gb"],
      ["hk", "en-gb"],
      ["ie", "en-gb"],
      ["in", "en-gb"],
      ["ke", "en-gb"],
      ["mt", "en-gb"],
      ["ng", "en-gb"],
      ["nz", "en-gb"],
      ["pk", "en-gb"],
      ["sg", "en-gb"],
      ["uk", "en-gb"],
      ["za", "en-gb"],
    ]),
  ],
]);
