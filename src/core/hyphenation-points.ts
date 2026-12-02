/**
 * Where a word may be hyphenated: which part of a token the hyphenator sees,
 * and how its syllables map back onto the text as written.
 */
import type { Hyphenate } from "./types.js";

/**
 * Word core eligible for pattern hyphenation: letters with any combining
 * marks they carry (decomposed text), optionally joined by apostrophes into
 * parts (French and Italian elision, "l’organisation",
 * "dell'amministrazione"; English possessives and contractions). Each part
 * long enough is hyphenated on its own; no break is ever offered at the
 * apostrophe itself.
 */
export const WORD_CORE = /^(\P{L}*)(\p{L}[\p{L}\p{M}]*(?:['’]\p{L}[\p{L}\p{M}]*)*)(\P{L}*)$/u;
export const MIN_HYPHENATION_LENGTH = 5;

/** U+0027 APOSTROPHE or U+2019 RIGHT SINGLE QUOTATION MARK, the two
 * characters an elision is written with. */
export function isApostrophe(code: number): boolean {
  return code === 0x27 || code === 0x2019;
}

/** A letter and the combining marks that follow it. */
const LETTER_CLUSTER = /\p{L}\p{M}*/gu;

/**
 * Appends to `out` the break offsets (UTF-16, into `part`, ascending, never
 * at either end) the hyphenator proposes for one letters-and-marks part.
 *
 * The hyphenator always sees the NFC form, so decomposed text
 * ("Mädchen") breaks exactly where its composed form would. Its
 * offsets are mapped back through each letter cluster's composed length,
 * which keeps every base letter with its marks: a proposed break that lands
 * inside a cluster NFC leaves partly decomposed has no such position and is
 * dropped. Should composing the clusters one by one not rebuild the composed
 * whole, no offset maps soundly and the part gets no breaks at all.
 *
 * A hyphenator that folds case itself (`foldsCase`) gets that form as
 * written, since only it knows its language's rules (Turkish I and İ); any
 * other gets it lowercased with Unicode's default mapping. Output whose
 * total length differs from its input is rejected (in the second case,
 * length-changing mappings such as İ→i̇ would misalign every later break).
 * Empty syllables move no offset and are skipped in place.
 */
export function hyphenationBreaks(part: string, hyphenate: Hyphenate, out: number[]): void {
  const lower = hyphenate.foldsCase !== true;
  // Every combining mark, and every character NFC can compose or replace
  // with a different one, is at or above U+0300: below that, the part is
  // its own NFC form, every letter its own cluster, and the hyphenator's
  // offsets are the source's.
  let plain = true;
  for (let i = 0; i < part.length; i++) {
    if (part.charCodeAt(i) >= 0x300) {
      plain = false;
      break;
    }
  }
  if (plain) {
    const syllables = hyphenate(lower ? part.toLowerCase() : part);
    let joined = 0;
    for (const syllable of syllables) joined += syllable.length;
    if (joined !== part.length) return;
    let off = 0;
    for (const syllable of syllables) {
      off += syllable.length;
      if (syllable.length > 0 && off < part.length) out.push(off);
    }
    return;
  }
  const composed = part.normalize("NFC");
  // The same minimum the composed spelling of this word would face.
  if (composed.length < MIN_HYPHENATION_LENGTH) return;
  const syllables = hyphenate(lower ? composed.toLowerCase() : composed);
  let joined = 0;
  for (const syllable of syllables) joined += syllable.length;
  if (joined !== composed.length) return;
  const sourceEnds: number[] = [];
  const composedEnds: number[] = [];
  let rebuilt = "";
  LETTER_CLUSTER.lastIndex = 0;
  for (let m = LETTER_CLUSTER.exec(part); m !== null; m = LETTER_CLUSTER.exec(part)) {
    rebuilt += m[0].normalize("NFC");
    sourceEnds.push(LETTER_CLUSTER.lastIndex);
    composedEnds.push(rebuilt.length);
  }
  if (rebuilt !== composed) return;
  let off = 0;
  let k = 0;
  for (const syllable of syllables) {
    off += syllable.length;
    if (syllable.length === 0 || off >= composed.length) continue;
    while (composedEnds[k]! < off) k++;
    if (composedEnds[k] === off) out.push(sourceEnds[k]!);
  }
}
