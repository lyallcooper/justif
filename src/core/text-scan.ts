/**
 * Character-level scans the item builder runs over source text: which
 * separators split it into tokens, where zero-width spaces open breaks, the
 * cheap CJK pre-screen, and code-point access that avoids allocating.
 */

export const SOFT_HYPHEN = "­";

/** Fixed-width Unicode Zs characters CSS calls "other space separators".
 * These retain their source character and intrinsic advance. U+202F NARROW
 * NO-BREAK SPACE deliberately remains inside its surrounding no-break box,
 * alongside U+00A0, to preserve shaping and run-boundary protection. U+2007
 * FIGURE SPACE is split out like the rest, so it hangs with a trailing
 * separator run as CSS requires, but it is UAX #14 class GL rather than BA:
 * pushOtherSpace offers no break after it. */
export const TEXT_SEPARATOR_SPLIT =
  /([\u0009\u000A\u000D ]+|[  -  　])/;

/** U+200B ZERO WIDTH SPACE, UAX #14 class ZW: a break opportunity after it,
 * with no visible space and nothing for a line end to hang. */
export const ZERO_WIDTH_SPACE = 0x200b;

/**
 * Where the token segment starting at `from` ends: just after the first run
 * of zero-width spaces that has other text on both sides, or at the token's
 * end. A run at the token's start belongs to the first segment, and one at
 * its end to the last, so every segment but the last ends in zero-width
 * spaces and every segment but the first begins with something else.
 */
export function zeroWidthSegmentEnd(token: string, from: number): number {
  let i = from;
  // A run at the very start of the token has nothing before it to end.
  if (i === 0) while (i < token.length && token.charCodeAt(i) === ZERO_WIDTH_SPACE) i++;
  i = token.indexOf("​", i);
  if (i < 0) return token.length;
  while (i < token.length && token.charCodeAt(i) === ZERO_WIDTH_SPACE) i++;
  return i;
}

/**
 * A necessary condition for CJK_CHAR.test, decided by one charCodeAt scan.
 * U+1100 (Hangul Jamo) is the LOWEST code point that class matches — verified
 * exhaustively over all 1,114,112 code points — and every astral member is
 * spelled with surrogates, which start at 0xD800. So a token whose every
 * UTF-16 unit is below 0x1100 cannot contain a CJK character, and the whole
 * Script-property regex may be skipped: that covers every token of Latin,
 * Cyrillic, Greek, Hebrew, Arabic and Devanagari prose. The condition is
 * monotone under concatenation, so the per-code-point bound settles strings.
 */
export function mayBeCJK(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 0x1100) return true;
  }
  return false;
}

/**
 * Whether `text` can produce at least one Box under buildItems' tokenizer.
 * Shared with the DOM reader so padded/painted edge ownership cannot drift
 * on fixed and no-break spaces. Only CSS document whitespace and soft hyphens
 * fail to make a box here.
 */
export function textMakesBox(text: string): boolean {
  return /[^\u0009\u000A\u000D ­]/u.test(text);
}

/**
 * Code-point-wise first/last character and length, without materializing the
 * `Array.from(text)` these replace: they run per BOX (tens of thousands per
 * document), and the arrays were the single largest source of allocation
 * churn in a cold enhance. Lone surrogates are passed through unpaired,
 * exactly as the string iterator does.
 */
export function firstCodePoint(text: string): string {
  const code = text.charCodeAt(0);
  if (code >= 0xd800 && code <= 0xdbff && text.length > 1) {
    const next = text.charCodeAt(1);
    if (next >= 0xdc00 && next <= 0xdfff) return text.slice(0, 2);
  }
  return text[0]!;
}

export function lastCodePoint(text: string): string {
  const n = text.length;
  const code = text.charCodeAt(n - 1);
  if (code >= 0xdc00 && code <= 0xdfff && n > 1) {
    const prev = text.charCodeAt(n - 2);
    if (prev >= 0xd800 && prev <= 0xdbff) return text.slice(n - 2);
  }
  return text[n - 1]!;
}

export function codePointLength(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}
