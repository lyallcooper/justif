/**
 * Text a floated `::first-letter` takes out of normal flow: the characters
 * stay in their box's source text, but contribute nothing to its width.
 */

/** Half-open range of text consumed by a floated ::first-letter. */
export interface Exclusion {
  start: number;
  end: number;
}

/**
 * `exclusion` — expressed in coordinates where the substring of `length`
 * begins at `start` — re-expressed relative to that substring, or null when
 * the two don't overlap. Used at each level of the tokenizer's descent
 * (piece → part → fragment/cluster), since every level slices text a
 * floated first letter may sit inside.
 */
export function clipExclusion(
  exclusion: Exclusion | undefined,
  start: number,
  length: number,
): Exclusion | null {
  const end = start + length;
  // The `start >= end` conjunct is what the three inline blocks this replaced
  // each carried: an empty or inverted range must produce no exclusion, not a
  // backwards slice that DUPLICATES text into the box. The reader only ever
  // emits well-formed ranges, but this is now the single choke point for every
  // level of the tokenizer's descent, so it defends itself.
  if (
    exclusion === undefined ||
    exclusion.start >= exclusion.end ||
    exclusion.start >= end ||
    exclusion.end <= start
  ) {
    return null;
  }
  return {
    start: Math.max(0, exclusion.start - start),
    end: Math.min(length, exclusion.end - start),
  };
}

/**
 * The part of `text` (beginning at `start` in the enclosing token) that stays
 * in normal flow once `exclusion` is removed, plus that removal expressed
 * relative to `text`. The excluded characters are rendered by the real float,
 * so they are measured out of the box's width but kept in its source text.
 */
export function excludeFlow(
  text: string,
  start: number,
  exclusion: Exclusion | null,
): { flowText: string; flowExclusion?: Exclusion } {
  const clipped = clipExclusion(exclusion ?? undefined, start, text.length);
  if (clipped === null) return { flowText: text };
  return {
    flowText: text.slice(0, clipped.start) + text.slice(clipped.end),
    flowExclusion: clipped,
  };
}
