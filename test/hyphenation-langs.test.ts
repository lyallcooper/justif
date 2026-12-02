import { describe, expect, it } from "vitest";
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
import { hyphenateNb } from "../src/hyphenation/nb.js";
import { hyphenateNl } from "../src/hyphenation/nl.js";
import { hyphenateNn } from "../src/hyphenation/nn.js";
import { hyphenatePl } from "../src/hyphenation/pl.js";
import { hyphenatePt } from "../src/hyphenation/pt.js";
import { hyphenateRu } from "../src/hyphenation/ru.js";
import { hyphenateSk } from "../src/hyphenation/sk.js";
import { hyphenateSl } from "../src/hyphenation/sl.js";
import { hyphenateSv } from "../src/hyphenation/sv.js";
import { hyphenateTr } from "../src/hyphenation/tr.js";
import { hyphenateUk } from "../src/hyphenation/uk.js";

/** One native long word per bundled language (hyphenators receive
 * lowercase — items.ts lowercases before calling and restores case
 * positionally). */
const SAMPLES: Array<[string, (w: string) => string[], string]> = [
  ["ca", hyphenateCa, "desenvolupament"],
  ["da", hyphenateDa, "sammensætning"],
  ["de", hyphenateDe, "silbentrennung"],
  ["el", hyphenateEl, "τυπογραφία"],
  ["en-gb", hyphenateEnGB, "hyphenation"],
  ["es", hyphenateEs, "justificación"],
  ["fi", hyphenateFi, "kirjoittaminen"],
  ["fr", hyphenateFr, "typographie"],
  ["hr", hyphenateHr, "tipografija"],
  ["hu", hyphenateHu, "elválasztás"],
  ["it", hyphenateIt, "tipografia"],
  ["nb", hyphenateNb, "skrivemaskin"],
  ["nl", hyphenateNl, "lettergrepen"],
  ["nn", hyphenateNn, "skrivemaskin"],
  ["pl", hyphenatePl, "typografia"],
  ["pt", hyphenatePt, "tipografia"],
  ["ru", hyphenateRu, "типографика"],
  ["sk", hyphenateSk, "typografia"],
  ["sl", hyphenateSl, "tipografija"],
  ["sv", hyphenateSv, "avstavning"],
  ["tr", hyphenateTr, "kütüphane"],
  ["uk", hyphenateUk, "видавництво"],
];

describe("bundled hyph-utf8 languages", () => {
  it.each(SAMPLES)("%s: splits a native word losslessly", (_id, h, word) => {
    const parts = h(word);
    expect(parts.join("")).toBe(word);
    expect(parts.length).toBeGreaterThan(1);
    // No fragment may be empty; hyphenmins are per-language but ≥ 1.
    for (const part of parts) expect(part.length).toBeGreaterThan(0);
  });

  it("known-correct splits (canonical dictionary hyphenations)", () => {
    expect(hyphenateDe("silbentrennung")).toEqual(["sil", "ben", "tren", "nung"]);
    expect(hyphenateIt("tipografia")).toEqual(["ti", "po", "gra", "fia"]);
    expect(hyphenateFr("typographie")).toEqual(["ty", "po", "gra", "phie"]);
  });

  it("applies capitalised exception entries (nb's proper names)", () => {
    // The nb exception list spells names capitalised ("Helmut", "Arm-strong");
    // hyphenators receive lowercase, so the entries must still take effect.
    expect(hyphenateNb("helmut")).toEqual(["helmut"]);
    expect(hyphenateNb("nielsen")).toEqual(["nielsen"]);
    expect(hyphenateNb("steinar")).toEqual(["steinar"]);
    expect(hyphenateNb("stendhal")).toEqual(["stendhal"]);
    expect(hyphenateNb("armstrong")).toEqual(["arm", "strong"]);
    expect(hyphenateNn("armstrongs")).toEqual(["arm", "strongs"]);
  });

  it("holds exception breaks to the hyphenmins (sk rightmin 3)", () => {
    // The sk list has me-tó-da, me-tó-dy and ne-do-stat-ka-mi; their last
    // breaks would leave two letters, which rightmin 3 forbids.
    expect(hyphenateSk("metóda")).toEqual(["me", "tóda"]);
    expect(hyphenateSk("metódy")).toEqual(["me", "tódy"]);
    expect(hyphenateSk("nedostatkami")).toEqual(["ne", "do", "stat", "kami"]);
  });

  // Current output for a handful of words per language, pinned so that a
  // change to the engine cannot shift any language's breaks unnoticed. These
  // record what the patterns produce, not dictionary-approved hyphenation.
  const PINNED: Array<[string, (w: string) => string[], string]> = [
    ["ca", hyphenateCa, "desen-vo-lu-pa-ment co-mu-ni-ca-ció bi-bli-o-te-ca elec-tri-ci-tat"],
    ["da", hyphenateDa, "sam-men-sæt-ning ord-de-ling kø-ben-havn ud-vik-lin-gen"],
    ["de", hyphenateDe, "do-nau-dampf-schiff-fahrt stra-ßen-bahn ös-ter-rei-chisch"],
    ["el", hyphenateEl, "τυ-πο-γρα-φί-α πα-νε-πι-στή-μιο αρ-χι-τε-κτο-νι-κή ε-πι-κοι-νω-νί-α"],
    ["en-gb", hyphenateEnGB, "hy-phen-a-tion col-our or-gan-isa-tion char-ac-ter-ist-ic-ally"],
    ["en-us", hyphenateEnUS, "char-ac-ter-is-ti-cally project ac-knowl-edg-ment"],
    ["es", hyphenateEs, "jus-ti-fi-ca-ción elec-tri-ci-dad uni-ver-si-dad de-sa-rro-llo"],
    ["fi", hyphenateFi, "kir-joit-ta-mi-nen yli-opis-to kan-sain-vä-li-nen jär-jes-tel-mä"],
    ["fr", hyphenateFr, "dé-ve-lop-pe-ment an-ti-cons-ti-tu-tion-nel-le-ment bi-blio-thèque œuvre"],
    ["hr", hyphenateHr, "ti-po-gra-fi-ja sve-uči-li-šte knji-žev-nost za-jed-ni-ca"],
    ["hu", hyphenateHu, "el-vá-lasz-tás egész-ség-ügyi meg-szent-ség-te-le-nít-he-tet-len-ség"],
    ["it", hyphenateIt, "pre-ci-pi-te-vo-lis-si-me-vol-men-te uni-ver-si-tà bi-blio-te-ca"],
    ["nb", hyphenateNb, "skrive-ma-skin ord-de-ling uni-ver-si-te-tet kjær-lig-het"],
    ["nl", hyphenateNl, "let-ter-gre-pen woord-af-bre-king ont-wik-ke-ling zie-ken-huis"],
    ["pl", hyphenatePl, "ty-po-gra-fia przed-się-bior-stwo rze-czy-wi-stość źdźbło"],
    ["pt", hyphenatePt, "ti-po-gra-fia de-sen-vol-vi-mento uni-ver-si-dade co-mu-ni-ca-ção"],
    ["ru", hyphenateRu, "ти-по-гра-фи-ка до-сто-при-ме-ча-тель-ность элек-три-че-ство"],
    ["sk", hyphenateSk, "ty-po-gra-fia uni-ver-zita spo-loč-nosť"],
    ["sl", hyphenateSl, "ti-po-gra-fi-ja uni-ver-za ra-ču-nal-nik sku-pnost"],
    ["sv", hyphenateSv, "av-stav-ning uni-ver-si-te-tet ut-veck-ling sjuk-hu-set"],
    ["tr", hyphenateTr, "kü-tüp-ha-ne üni-ver-si-te bil-gi-sa-yar"],
    ["uk", hyphenateUk, "ви-дав-ни-цтво уні-вер-си-тет не-за-ле-жність про-гра-му-ва-н-ня"],
  ];

  it.each(PINNED)("%s: pinned splits", (_id, h, splits) => {
    for (const split of splits.split(" ")) {
      expect(h(split.replace(/-/g, "")).join("-")).toBe(split);
    }
  });

  it("nb and nn share one pattern-data module", () => {
    expect(hyphenateNn).toBe(hyphenateNb);
  });

  it("short words come back whole", () => {
    for (const [, h] of SAMPLES) expect(h("ab")).toEqual(["ab"]);
  });
});
