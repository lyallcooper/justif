/**
 * Frank Liang's pattern-based hyphenation (as in TeX), data-agnostic.
 * Patterns compile lazily into a trie on first use, so importing a language
 * module costs nothing until a paragraph actually hyphenates.
 */

export interface PatternData {
  /**
   * Space-separated TeX patterns, e.g. ".ach4 .ad4der 4ab. …".
   * Supply either this or `packed`; `packed` wins if both are present.
   */
  patterns?: string;
  /**
   * The same patterns, sorted and front-coded: tokens are separated by one
   * space, and each starts with a character giving how many leading
   * characters the pattern shares with its predecessor (that count added to
   * `"0"`, capped at 31), followed by the rest of the pattern. Sorting makes
   * those shared prefixes long, so this form is about a third smaller than
   * `patterns` once compressed. The bundled language modules use it; it is
   * otherwise interchangeable, and `tools/gen-hyphenation.mjs` produces it.
   */
  packed?: string;
  /**
   * Space-separated exception words with hyphens at the break points.
   * Entries are lowercased on load to match the lowercase words the
   * hyphenator is given, so "Arm-strong" applies to "armstrong".
   */
  exceptions?: string;
  /** Minimum letters before the first / after the last break. */
  leftmin?: number;
  rightmin?: number;
}

interface TrieNode {
  /**
   * Keyed by character code rather than a one-character string: the match
   * loop below probes one transition per (start, length) pair, and a numeric
   * key avoids materializing (and hashing) a substring on every probe.
   */
  children: Map<number, TrieNode> | null;
  /** Inter-letter digit values (0-9) for a pattern ending at this node. */
  points: Uint8Array | null;
}

/** Character code of the "." word-boundary sentinel. */
const DOT = 46;

/** Whether a break before word[c] would fall inside a surrogate pair. */
function splitsPair(word: string, c: number): boolean {
  const low = word.charCodeAt(c);
  if (low < 0xdc00 || low > 0xdfff) return false;
  const high = word.charCodeAt(c - 1);
  return high >= 0xd800 && high <= 0xdbff;
}

export function createHyphenator(data: PatternData): (word: string) => string[] {
  const leftmin = data.leftmin ?? 2;
  const rightmin = data.rightmin ?? 3;
  let root: TrieNode | null = null;
  /** Each exception word mapped to its break offsets, ascending. */
  let exceptionMap: Map<string, number[]> | null = null;

  function add(pattern: string): void {
    const codes: number[] = [];
    const points: number[] = [0];
    // UTF-16 code units, the same unit the match loop reads words in: a
    // character outside the BMP becomes two transitions, one per surrogate.
    for (let i = 0; i < pattern.length; i++) {
      const code = pattern.charCodeAt(i);
      if (code >= 48 && code <= 57) points[points.length - 1] = code - 48;
      else {
        codes.push(code);
        points.push(0);
      }
    }
    let node = root!;
    for (const code of codes) {
      node.children ??= new Map();
      let next = node.children.get(code);
      if (next === undefined) {
        next = { children: null, points: null };
        node.children.set(code, next);
      }
      node = next;
    }
    node.points = Uint8Array.from(points);
  }

  function compile(): void {
    root = { children: new Map(), points: null };
    if (data.packed !== undefined) {
      // Rebuild each pattern from the tail the token carries plus the number
      // of leading characters it reuses from its predecessor. The patterns
      // arrive sorted rather than in their original order, which the trie
      // does not care about: it holds a set, one point vector per pattern.
      let previous = "";
      for (const token of data.packed.split(" ")) {
        if (token.length === 0) continue;
        previous = previous.slice(0, token.charCodeAt(0) - 48) + token.slice(1);
        add(previous);
      }
    } else if (data.patterns !== undefined) {
      for (const pattern of data.patterns.split(/\s+/)) {
        if (pattern.length !== 0) add(pattern);
      }
    }
    exceptionMap = new Map();
    if (data.exceptions !== undefined) {
      for (const entry of data.exceptions.split(/\s+/)) {
        if (entry.length === 0) continue;
        // Words arrive lowercased, so a capitalised entry ("Arm-strong") must
        // be keyed, and split, in lowercase too, as TeX does via \lccode.
        const exception = entry.toLowerCase();
        const breaks: number[] = [];
        let offset = 0;
        for (const fragment of exception.split("-")) {
          offset += fragment.length;
          if (offset > 0 && breaks[breaks.length - 1] !== offset) breaks.push(offset);
        }
        // The last offset is the word's end, not a break.
        breaks.pop();
        exceptionMap.set(exception.replace(/-/g, ""), breaks);
      }
    }
  }

  // Gap accumulator, reused across calls instead of allocated fresh per word;
  // only the prefix the current word needs is cleared before each use.
  let points = new Uint8Array(64);

  return function hyphenate(word: string): string[] {
    if (word.length < leftmin + rightmin) return [word];
    if (root === null) compile();

    // Walk ".word." without materializing the sentinel string: index j
    // addresses the sentinels at j===0 and j===n-1, and word[j-1] between.
    const n = word.length + 2;
    // points[g] is the accumulated digit for the gap before dotted index g.
    if (points.length < n + 1) points = new Uint8Array(2 * (n + 1));
    else points.fill(0, 0, n + 1);
    const exception = exceptionMap!.get(word);
    if (exception !== undefined) {
      // An exception replaces the patterns outright, but its breaks still go
      // through the hyphenmin gate below, as in TeX.
      for (const c of exception) points[c + 1] = 1;
    } else {
      for (let i = 0; i < n; i++) {
        let node: TrieNode | null | undefined = root;
        for (let j = i; j < n; j++) {
          const code = j === 0 || j === n - 1 ? DOT : word.charCodeAt(j - 1);
          node = node!.children?.get(code);
          if (node === undefined) break;
          const pts = node.points;
          if (pts !== null) {
            for (let k = 0; k < pts.length; k++) {
              if (pts[k]! > points[i + k]!) points[i + k] = pts[k]!;
            }
          }
        }
      }
    }

    // The hyphenmins count characters, so a surrogate pair counts once.
    let first = 0;
    for (let k = 0; k < leftmin; k++) first += splitsPair(word, first + 1) ? 2 : 1;
    let last = word.length;
    for (let k = 0; k < rightmin; k++) last -= splitsPair(word, last - 1) ? 2 : 1;

    // Break before word[c] when the gap value is odd (gap c+1 in w-space).
    const pieces: string[] = [];
    let startC = 0;
    for (let c = first; c <= last; c++) {
      if (points[c + 1]! % 2 === 1 && !splitsPair(word, c)) {
        pieces.push(word.slice(startC, c));
        startC = c;
      }
    }
    pieces.push(word.slice(startC));
    return pieces;
  };
}
