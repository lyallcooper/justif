/**
 * The hyphenation languages justif ships, and the one place to add another.
 *
 * Everything else is derived from this list: tools/gen-hyphenation.mjs
 * generates the pattern module of each hyph-utf8 entry, tsup.config.ts builds
 * one dist/hyphenate/<id>.js per entry, and tools/sync-languages.mjs (which
 * the generator also runs) rewrites the `justif/hyphenate/<id>` exports in
 * package.json and the drop-in's tag table, tags.generated.ts.
 * test/hyphenation-manifest.test.ts fails when any of those has drifted, and
 * test/hyphenation-langs.test.ts hyphenates every entry's samples.
 *
 * To add a language: add its entry here, in id order, then run
 * `npm run gen:hyphenation` for a hyph-utf8 language (it needs the network)
 * or `npm run sync:languages` for a hand-carried one, whose module you add
 * yourself.
 *
 * Only build tooling and tests import this file; the drop-in reads the small
 * generated table instead, so none of these names or samples ship in it.
 * It must stay plain data with no imports and only erasable TypeScript, so
 * that Node can load it directly from the .mjs tools.
 */

/** Patterns generated from CTAN's hyph-utf8 collection. */
export interface HyphUtf8Source {
  readonly kind: "hyph-utf8";
  /** The pattern file's name in hyph-utf8, without `.tex`. */
  readonly file: string;
  /** Set only for a language that lowercases differently from Unicode's
   * default (Turkish has dotless and dotted i): the generated module passes
   * it to createHyphenator, which folds words with that language's rules. */
  readonly locale?: string;
}

/** A module committed by hand, which no tool writes. */
export interface HandCarriedSource {
  readonly kind: "hand-carried";
  /** Where its patterns come from. */
  readonly origin: string;
}

export interface Language {
  /**
   * The module's name everywhere: src/hyphenation/<id>.ts, which exports
   * `hyphenate` plus the id in camel case with a two-letter region in
   * capitals (en-gb: `hyphenateEnGB`), built to dist/hyphenate/<id>.js and
   * published as `justif/hyphenate/<id>`.
   */
  readonly id: string;
  /** English name of the language, as the generated module's header and the
   * README give it. */
  readonly name: string;
  readonly source: HyphUtf8Source | HandCarriedSource;
  /**
   * The primary language subtags (lowercase) of the BCP 47 tags the drop-in
   * hyphenates with this module. A subtag may appear in several entries only
   * if all but one of them list `regions`: that one is the default for the
   * subtag.
   */
  readonly subtags: readonly string[];
  /**
   * When set, the drop-in sends a tag here only if its region subtag
   * (lowercase) is listed; other regions, and tags without one, go to the
   * entry for the same subtag that has no `regions`.
   */
  readonly regions?: readonly string[];
  /**
   * A few native words, lowercase, hyphenated the way this module splits
   * them now (`-` at each break), at least one of them with a break. They
   * pin the module's current output so that no change to the engine or the
   * data shifts its breaks unnoticed; they record what the patterns produce,
   * not dictionary-approved hyphenation.
   */
  readonly samples: readonly string[];
}

export const LANGUAGES: readonly Language[] = [
  {
    id: "ca",
    name: "Catalan",
    source: { kind: "hyph-utf8", file: "hyph-ca" },
    subtags: ["ca"],
    samples: ["desen-vo-lu-pa-ment", "co-mu-ni-ca-ció", "bi-bli-o-te-ca", "elec-tri-ci-tat"],
  },
  {
    id: "da",
    name: "Danish",
    source: { kind: "hyph-utf8", file: "hyph-da" },
    subtags: ["da"],
    samples: ["sam-men-sæt-ning", "ord-de-ling", "kø-ben-havn", "ud-vik-lin-gen"],
  },
  {
    id: "de",
    name: "German (reformed orthography)",
    source: { kind: "hyph-utf8", file: "hyph-de-1996" },
    subtags: ["de"],
    samples: [
      "sil-ben-tren-nung",
      "do-nau-dampf-schiff-fahrt",
      "stra-ßen-bahn",
      "ös-ter-rei-chisch",
    ],
  },
  {
    id: "el",
    name: "Greek (monotonic)",
    source: { kind: "hyph-utf8", file: "hyph-el-monoton" },
    subtags: ["el"],
    samples: ["τυ-πο-γρα-φί-α", "πα-νε-πι-στή-μιο", "αρ-χι-τε-κτο-νι-κή", "ε-πι-κοι-νω-νί-α"],
  },
  {
    id: "en-gb",
    name: "British English",
    source: { kind: "hyph-utf8", file: "hyph-en-gb" },
    subtags: ["en"],
    /**
     * Regions whose English follows British rather than American spelling
     * and word division: the United Kingdom (and the common non-standard
     * `UK`), Ireland, and the Commonwealth countries with an English
     * publishing tradition of their own that follows British practice, plus
     * CLDR's International (001) and European (150) English. Canada is
     * absent on purpose: its spelling is mixed and its word division
     * American. Any region not listed, or none, keeps the American default.
     */
    regions: [
      "gb",
      "uk",
      "ie",
      "au",
      "nz",
      "in",
      "za",
      "sg",
      "hk",
      "mt",
      "pk",
      "ng",
      "ke",
      "001",
      "150",
    ],
    samples: ["hy-phen-a-tion", "col-our", "or-gan-isa-tion", "char-ac-ter-ist-ic-ally"],
  },
  {
    id: "en-us",
    name: "American English",
    source: {
      kind: "hand-carried",
      origin: "Knuth and Liang's hyphen.tex from Plain TeX, which hyph-utf8 does not carry",
    },
    // The default for `en` and, in the drop-in, for content with no `lang`.
    subtags: ["en"],
    samples: ["char-ac-ter-is-ti-cally", "project", "ac-knowl-edg-ment"],
  },
  {
    id: "es",
    name: "Spanish",
    source: { kind: "hyph-utf8", file: "hyph-es" },
    subtags: ["es"],
    samples: ["jus-ti-fi-ca-ción", "elec-tri-ci-dad", "uni-ver-si-dad", "de-sa-rro-llo"],
  },
  {
    id: "fi",
    name: "Finnish",
    source: { kind: "hyph-utf8", file: "hyph-fi" },
    subtags: ["fi"],
    samples: ["kir-joit-ta-mi-nen", "yli-opis-to", "kan-sain-vä-li-nen", "jär-jes-tel-mä"],
  },
  {
    id: "fr",
    name: "French",
    source: { kind: "hyph-utf8", file: "hyph-fr" },
    subtags: ["fr"],
    samples: [
      "ty-po-gra-phie",
      "dé-ve-lop-pe-ment",
      "an-ti-cons-ti-tu-tion-nel-le-ment",
      "bi-blio-thèque",
      "œuvre",
    ],
  },
  {
    id: "hr",
    name: "Croatian",
    source: { kind: "hyph-utf8", file: "hyph-hr" },
    subtags: ["hr"],
    samples: ["ti-po-gra-fi-ja", "sve-uči-li-šte", "knji-žev-nost", "za-jed-ni-ca"],
  },
  {
    id: "hu",
    name: "Hungarian",
    source: { kind: "hyph-utf8", file: "hyph-hu" },
    subtags: ["hu"],
    samples: ["el-vá-lasz-tás", "egész-ség-ügyi", "meg-szent-ség-te-le-nít-he-tet-len-ség"],
  },
  {
    id: "it",
    name: "Italian",
    source: { kind: "hyph-utf8", file: "hyph-it" },
    subtags: ["it"],
    samples: [
      "ti-po-gra-fia",
      "pre-ci-pi-te-vo-lis-si-me-vol-men-te",
      "uni-ver-si-tà",
      "bi-blio-te-ca",
    ],
  },
  {
    id: "nb",
    name: "Norwegian Bokmål",
    source: { kind: "hyph-utf8", file: "hyph-nb" },
    // Plain `no` is Norwegian without saying which written standard; Bokmål
    // is by far the more common one.
    subtags: ["nb", "no"],
    samples: ["skrive-ma-skin", "ord-de-ling", "uni-ver-si-te-tet", "kjær-lig-het"],
  },
  {
    id: "nl",
    name: "Dutch",
    source: { kind: "hyph-utf8", file: "hyph-nl" },
    subtags: ["nl"],
    samples: ["let-ter-gre-pen", "woord-af-bre-king", "ont-wik-ke-ling", "zie-ken-huis"],
  },
  {
    id: "nn",
    name: "Norwegian Nynorsk",
    source: { kind: "hyph-utf8", file: "hyph-nn" },
    subtags: ["nn"],
    samples: ["skrive-ma-skin", "ord-de-ling"],
  },
  {
    id: "pl",
    name: "Polish",
    source: { kind: "hyph-utf8", file: "hyph-pl" },
    subtags: ["pl"],
    samples: ["ty-po-gra-fia", "przed-się-bior-stwo", "rze-czy-wi-stość", "źdźbło"],
  },
  {
    id: "pt",
    name: "Portuguese",
    source: { kind: "hyph-utf8", file: "hyph-pt" },
    subtags: ["pt"],
    samples: ["ti-po-gra-fia", "de-sen-vol-vi-mento", "uni-ver-si-dade", "co-mu-ni-ca-ção"],
  },
  {
    id: "ru",
    name: "Russian",
    source: { kind: "hyph-utf8", file: "hyph-ru" },
    subtags: ["ru"],
    samples: ["ти-по-гра-фи-ка", "до-сто-при-ме-ча-тель-ность", "элек-три-че-ство"],
  },
  {
    id: "sk",
    name: "Slovak",
    source: { kind: "hyph-utf8", file: "hyph-sk" },
    subtags: ["sk"],
    samples: ["ty-po-gra-fia", "uni-ver-zita", "spo-loč-nosť"],
  },
  {
    id: "sl",
    name: "Slovenian",
    source: { kind: "hyph-utf8", file: "hyph-sl" },
    subtags: ["sl"],
    samples: ["ti-po-gra-fi-ja", "uni-ver-za", "ra-ču-nal-nik", "sku-pnost"],
  },
  {
    id: "sv",
    name: "Swedish",
    source: { kind: "hyph-utf8", file: "hyph-sv" },
    subtags: ["sv"],
    samples: ["av-stav-ning", "uni-ver-si-te-tet", "ut-veck-ling", "sjuk-hu-set"],
  },
  {
    id: "tr",
    name: "Turkish",
    source: { kind: "hyph-utf8", file: "hyph-tr", locale: "tr" },
    subtags: ["tr"],
    samples: ["kü-tüp-ha-ne", "üni-ver-si-te", "bil-gi-sa-yar"],
  },
  {
    id: "uk",
    name: "Ukrainian",
    source: { kind: "hyph-utf8", file: "hyph-uk" },
    subtags: ["uk"],
    samples: ["ви-дав-ни-цтво", "уні-вер-си-тет", "не-за-ле-жність", "про-гра-му-ва-н-ня"],
  },
];
