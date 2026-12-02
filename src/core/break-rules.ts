/**
 * Which junctions inside and between tokens may take a line break, and at
 * what price: dashes, punctuation that may not open or close a line, and
 * the penalties for breaks the author wrote no space at.
 */

/**
 * What follows one planned fragment of a token (see TokenPlan): nothing, a
 * hyphenation penalty, an ordinary dash break, a near-prohibitive dash break
 * (NEAR_PROHIBITIVE_PENALTY), or the break a zero-width space opens.
 */
export const JunctionBreak = {
  None: 0,
  Hyphen: 1,
  Dash: 2,
  NearProhibitiveDash: 3,
  ZeroWidthSpace: 4,
} as const;
export type JunctionBreak = (typeof JunctionBreak)[keyof typeof JunctionBreak];

/**
 * Dash characters a line may break AFTER: hyphen-minus, U+2010 HYPHEN, en
 * dash, em dash. Absent on purpose: U+2011 NON-BREAKING HYPHEN exists to
 * forbid the break, and no browser engine breaks at U+2012 FIGURE DASH's
 * flanking digits or at U+2015 HORIZONTAL BAR (a quotation dash) either.
 */
export function isBreakingDash(code: number): boolean {
  return code === 0x2d || code === 0x2010 || code === 0x2013 || code === 0x2014;
}

/**
 * Every dash character, including the three that never take a break of their
 * own. No break is ever offered BEFORE one of these: a run of dashes sets
 * solid, and a line may not open with a dash.
 */
export function isAnyDash(code: number): boolean {
  return code === 0x2d || (code >= 0x2010 && code <= 0x2015);
}

/**
 * Punctuation that may not open a line, so a dash break is not offered in
 * front of one: "AAA–, BBB" breaks at the space, never after the dash. The
 * Japanese form of this rule, over a much larger character set, is cjk.ts's
 * kinsoku pair. Only unambiguously closing and terminal marks are listed: the
 * straight quotes are omitted because a dash followed by one is far more
 * likely to be OPENING a quotation ("said—'no'") than closing it, and
 * suppressing a legitimate break costs more than the rare curly apostrophe
 * ("—’tis") this lets through.
 */
export const NO_LINE_START = /[,.;:!?%)\]}»›’”…‰‼⁇⁈⁉]/;
/**
 * The mirror: punctuation that may not END a line, so a dash sitting directly
 * after one is opening something rather than joining two words, and gets no
 * break of its own. Without this, "(-5)" and "[-1, 1]" break after the sign
 * — leaving "(-" to end a line — while a bare "-5" is protected, an
 * inconsistency an opening bracket should not create. Straight quotes are
 * omitted here for the same ambiguity reason as above, in the other
 * direction: a dash after one is as likely to be closing a quotation
 * ("said — 'no'—then left") as opening it.
 */
export const NO_LINE_END = /[([{«‹‘“¿¡]/;
const DIGIT = /\p{Nd}/u;

/**
 * The dash rules' "essentially never, but not never": one below INF_PENALTY,
 * where the squared penalty term (§859) costs about as much as one maximally
 * bad line, so the breaker takes such a break only to escape something worse.
 *
 * Used where a prohibition would otherwise weld an UNBOUNDED run of text into
 * one atomic unit, which an absolute ban turns from a typographic preference
 * into an overfull line:
 *
 * - the space before a dash-initial token, keeping a spaced dash off the front
 *   of a line ("Moscow —" / "the capital", never "Moscow" / "— the
 *   capital"), which binds a whole word plus its dash;
 * - a dash between digits, which binds every digit-flanked junction in the
 *   token at once: a range or a date is short, but "978-0-13-235088-4" is not,
 *   and it should still yield in a narrow measure rather than overflow.
 *
 * The bounded prohibitions get no penalty item at all (no break point
 * whatever) since they cannot cause an overflow: see dashJunctionClass.
 */
export const NEAR_PROHIBITIVE_PENALTY = 9999;

/** A normal soft-wrap opportunity after a fixed-width separator run. */
export const FIXED_SPACE_BREAK_PENALTY = 0;

/**
 * The break beside an atomic box where no space separates it from its
 * neighbor — between an equation and the word it abuts, and between two
 * adjacent equation fragments. Every engine breaks there (an atomic inline
 * is UAX #14 class CB, measured breaking on both sides in Chromium, Firefox
 * and WebKit), so the model has to offer the same opportunity or it would
 * weld a formula to the prose around it and overflow narrow measures.
 *
 * Priced rather than free, in the spirit of TeX's \relpenalty: a break at a
 * junction the author wrote no space at is a legitimate escape, not a
 * preference. The junctions a rendered equation exposes are exactly the
 * relation and operator boundaries its renderer chose to split at, which is
 * where TeX would break too.
 */
export const ATOMIC_BREAK_PENALTY = 500;

/**
 * Split a token after every dash that is followed by a non-dash: "self-made"
 * → ["self-", "made"], "1914–1918" → ["1914–", "1918"], while "a--b" keeps
 * its run of dashes together ("a--", "b").
 *
 * Chunks are the unit hyphenation runs on, so a token is split at a junction
 * even when that junction will go on to FORBID the break (see
 * dashJunctionClass): splitting is what lets both sides of a dash-joined
 * compound hyphenate at all — the letters-only WORD_CORE gate rejects any
 * chunk with a dash inside it, which is why "unfortunately—nevertheless" used
 * to offer no break point anywhere.
 *
 * Written as a loop rather than the equivalent lookbehind-plus-lookahead
 * regex: lookbehind assertions are Safari 16.4+, they are SYNTAX
 * (an older engine fails to parse the whole module, taking any bundle this
 * ships inside down with it), and no build step can lower them — esbuild
 * passes them through even when the target says otherwise.
 */
export function splitAtDashes(token: string): string[] {
  // Most tokens carry no dash at all; one native scan settles them.
  let dashed = false;
  for (let i = 0; i < token.length; i++) {
    if (isBreakingDash(token.charCodeAt(i))) {
      dashed = true;
      break;
    }
  }
  if (!dashed) return [token];
  const chunks: string[] = [];
  let start = 0;
  for (let i = 0; i < token.length - 1; i++) {
    if (isBreakingDash(token.charCodeAt(i)) && !isAnyDash(token.charCodeAt(i + 1))) {
      chunks.push(token.slice(start, i + 1));
      start = i + 1;
    }
  }
  chunks.push(token.slice(start));
  return chunks;
}

/** The character before `chunk`'s trailing run of dashes ("" if it is all dashes). */
function beforeTrailingDashes(chunk: string): string {
  let i = chunk.length - 1;
  while (i >= 0 && isAnyDash(chunk.charCodeAt(i))) i--;
  return i >= 0 ? chunk[i]! : "";
}

/**
 * What kind of break, if any, the junction between two chunks of one token
 * carries — that is, the break after the dash `before` ends with: Dash for
 * an ordinary dash break, NearProhibitiveDash for a near-prohibitive one,
 * None for no break point at all.
 *
 * Two junctions are split for hyphenation but refuse the break outright,
 * both of them bounded in the text they weld together, so neither can
 * overflow a measure:
 *
 * - a dash with nothing before it but dashes, or something that cannot end a
 *   line, so the dash is not joining two words at all: a sign ("-5" and
 *   "(-5)"), a CLI flag ("--verbose"), interval notation ("[-1, 1]"), an
 *   opening dialogue dash ("—Yes", "“—Yes”"). Breaking there strands the
 *   dash at a line end away from what it belongs to.
 * - a junction whose next character cannot open a line at all.
 *
 * A dash BETWEEN DIGITS is near-prohibitive rather than absolute. Keeping
 * "1914–1918" and "2026-08-06" whole is the rule — every engine measured
 * breaks them, and Chicago and Bringhurst both say not to, a deliberate
 * departure from UAX #14 where en dash is class BA and the break is legal.
 * But the test is per junction, so a long chain of them ("978-0-13-235088-4")
 * would otherwise become one unbreakable 17-character unit; at
 * NEAR_PROHIBITIVE_PENALTY it splits only when nothing else fits.
 */
export function dashJunctionClass(before: string, after: string): JunctionBreak {
  const stem = beforeTrailingDashes(before);
  if (stem === "" || NO_LINE_END.test(stem)) return JunctionBreak.None;
  const next = after[0]!;
  if (NO_LINE_START.test(next)) return JunctionBreak.None;
  return DIGIT.test(next) && DIGIT.test(stem)
    ? JunctionBreak.NearProhibitiveDash
    : JunctionBreak.Dash;
}
