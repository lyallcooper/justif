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

/** Character code of the "." word-boundary sentinel. */
const DOT = 46;

/** Terminates each point vector in a trie's point data. */
const END = 255;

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
  /** Each exception word mapped to its break offsets, ascending. */
  let exceptionMap: Map<string, number[]> | null = null;

  // The pattern trie, held in typed arrays rather than one object per node
  // (which takes about ten times the memory). Node 0 is the root. Any other
  // node c is nodes[3c..3c+2]: its parent, the code unit on the edge from
  // that parent, and the offset in pointData of the point vector for the
  // pattern ending at c (0 if none). A point vector lists the digit for each
  // gap from the pattern's first up to its last nonzero one, then END.
  // Edges are found by hashing (parent, code unit) into `slots`, an
  // open-addressing table of child node numbers in which 0 marks a free slot;
  // it stays empty until the first word long enough to hyphenate compiles it.
  let nodes = new Int32Array(0);
  let pointData = new Uint8Array(0);
  let slots = new Int32Array(0);
  /** 32 minus log2(slots.length): the hash keeps its top bits. */
  let shift = 0;

  /** The slot holding the edge from `parent` on `code`, or else the free
   * slot where that edge would go. */
  function slot(parent: number, code: number): number {
    let s = (Math.imul(parent, 0x9e3779b1) ^ Math.imul(code, 0x85ebca77)) >>> shift;
    for (;;) {
      const child = slots[s]!;
      if (child === 0 || (nodes[3 * child] === parent && nodes[3 * child + 1] === code)) {
        return s;
      }
      s = (s + 1) & (slots.length - 1);
    }
  }

  function compile(): void {
    let count = 1;
    // Offset 0 stays unused so that 0 can mean "no point vector".
    let used = 1;
    // Each node but the root is created by a distinct character of the source
    // (a packed token's shared prefix only revisits its predecessor's nodes),
    // so `nodes` never has to grow. The bundled data makes about one node per
    // three characters and one point byte per character; the point data and
    // the hash table (kept at most half full) start sized for that and so
    // rarely grow either.
    const size = (data.packed ?? data.patterns ?? "").length;
    nodes = new Int32Array(3 * size + 3);
    pointData = new Uint8Array(size + (size >> 1) + 64);
    shift = Math.clz32(size | 64) + 1;
    slots = new Int32Array(2 ** (32 - shift));

    function add(pattern: string): void {
      // The pattern's point vector is written in place at `used`, and kept
      // only if it has a nonzero digit: pointData[used + g] is the digit for
      // the gap before the pattern's letter g.
      if (pointData.length < used + pattern.length + 2) {
        const grown = new Uint8Array(2 * (used + pattern.length + 2));
        grown.set(pointData);
        pointData = grown;
      }
      let node = 0;
      let letters = 0;
      pointData[used] = 0;
      // UTF-16 code units, the same unit the match loop reads words in: a
      // character outside the BMP becomes two edges, one per surrogate.
      for (let i = 0; i < pattern.length; i++) {
        const code = pattern.charCodeAt(i);
        if (code >= 48 && code <= 57) {
          pointData[used + letters] = code - 48;
          continue;
        }
        const s = slot(node, code);
        let child = slots[s]!;
        if (child === 0) {
          child = count++;
          nodes[3 * child] = node;
          nodes[3 * child + 1] = code;
          slots[s] = child;
          // Keep the table at most half full so that probe runs stay short.
          if (2 * count > slots.length) {
            slots = new Int32Array(2 * slots.length);
            shift--;
            for (let c = 1; c < count; c++) slots[slot(nodes[3 * c]!, nodes[3 * c + 1]!)] = c;
          }
        }
        node = child;
        pointData[used + ++letters] = 0;
      }
      let last = letters;
      while (last >= 0 && pointData[used + last] === 0) last--;
      // A later pattern with the same letters replaces an earlier one.
      nodes[3 * node + 2] = last < 0 ? 0 : used;
      if (last >= 0) {
        used += last + 1;
        pointData[used++] = END;
      }
    }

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
    // Keep only the capacity actually used.
    nodes = nodes.slice(0, 3 * count);
    pointData = pointData.slice(0, used);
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
    if (slots.length === 0) compile();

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
        let node = 0;
        for (let j = i; j < n; j++) {
          const code = j === 0 || j === n - 1 ? DOT : word.charCodeAt(j - 1);
          node = slots[slot(node, code)]!;
          if (node === 0) break;
          let at = nodes[3 * node + 2]!;
          if (at !== 0) {
            for (let g = i; ; g++) {
              const digit = pointData[at++]!;
              if (digit === END) break;
              if (digit > points[g]!) points[g] = digit;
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
