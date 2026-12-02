// ------------------------------------------------------------------
// Geometry: word boxes → lines → inter-word gaps, per paragraph.
// Both columns are measured the same way, from rendered glyph rects.
// ------------------------------------------------------------------

import { enhanced } from "./dom.js";

const sharedRange = document.createRange();

// Natural space width per font context, probed once per font and cached.
const naturalCache = new Map();
function naturalSpaceOf(el) {
  const cs = getComputedStyle(el);
  const key = `${cs.fontStyle}|${cs.fontWeight}|${cs.fontSize}|${cs.fontFamily}`;
  let width = naturalCache.get(key);
  if (width === undefined) {
    const probe = document.createElement("span");
    probe.style.cssText =
      "position:absolute;visibility:hidden;white-space:pre;" +
      `font:${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily};`;
    probe.textContent = "x x";
    document.body.append(probe);
    const node = probe.firstChild;
    sharedRange.setStart(node, 1);
    sharedRange.setEnd(node, 2);
    width = sharedRange.getBoundingClientRect().width;
    probe.remove();
    naturalCache.set(key, width);
  }
  return width;
}

// Text that sits outside the paragraph's inline flow belongs to no line:
// the specimen's drop cap is a float the opening lines are set BESIDE, and
// its quote is positioned against that float. Measured as words, the drop
// cap invents a one-box line of its own (inflating the line count in both
// columns) and the distance from the quote across the initial to the first
// real word reads as a single word space of some 2300% — which then lands in
// the mean, the deviation, the spread and the loosest-space row alike.
function inFlowChecker(p) {
  const known = new Map();
  const check = (el) => {
    if (el === p || el === null) return true;
    let result = known.get(el);
    if (result === undefined) {
      const cs = getComputedStyle(el);
      result =
        cs.float === "none" &&
        cs.position !== "absolute" &&
        cs.position !== "fixed" &&
        check(el.parentElement);
      known.set(el, result);
    }
    return result;
  };
  return check;
}

// Scripts set without word spaces break lines between characters, so a
// word that spans lines says nothing about hyphenation there.
const UNSPACED_LANG = /^(ja|zh|ko)\b/i;

// A break after one of these leaves a hyphen at the end of the line.
const HYPHEN_CHAR = /[-‐­]/;
const LETTER = /\p{L}/u;

/**
 * Lines that end in a hyphen, counted the same way in both columns: from
 * where the text renders, not from either engine's markup. A word is a run
 * of non-space text that may cross inline elements (justif sets the two
 * halves of a hyphenated word in separate segments) but not atomic ones.
 * A break inside one counts when it follows a hyphen already in the text,
 * or falls between two letters, where only an inserted hyphen can break;
 * a break after a dash or a slash leaves no hyphen and does not count.
 * Null where the count is meaningless.
 */
function hyphenatedBreaksIn(p, inFlow) {
  if (UNSPACED_LANG.test(p.closest("[lang]")?.getAttribute("lang") ?? "")) return null;
  // The nearest box a text run is laid out in: the paragraph, or an inline
  // block, formula or other atomic box inside it.
  const containers = new Map();
  const containerOf = (el) => {
    if (el === p) return p;
    let box = containers.get(el);
    if (box === undefined) {
      const display = getComputedStyle(el).display;
      box = display === "inline" || display === "contents" ? containerOf(el.parentElement) : el;
      containers.set(el, box);
    }
    return box;
  };
  let breaks = 0;
  // The current word's pieces (one per text node) and its rendered tops.
  let pieces = [];
  let tops = [];
  let wordBox = null;
  const endWord = () => {
    const minTop = Math.min(...tops);
    const spansLines = tops.some((top) => top - minTop >= 10);
    if (spansLines) {
      // Rare enough to afford a rect per character: find each line change
      // and the characters either side of it.
      let prev = null;
      for (const { node, start, end } of pieces) {
        for (let i = start; i < end; i++) {
          sharedRange.setStart(node, i);
          sharedRange.setEnd(node, i + 1);
          const rect = [...sharedRange.getClientRects()].find((r) => r.width > 0);
          if (rect === undefined) continue;
          const char = node.nodeValue[i];
          if (
            prev !== null &&
            rect.top - prev.top >= 10 &&
            (HYPHEN_CHAR.test(prev.char) || (LETTER.test(prev.char) && LETTER.test(char)))
          ) {
            breaks++;
          }
          prev = { char, top: rect.top };
        }
      }
    }
    pieces = [];
    tops = [];
  };
  const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      // A forced break or a replaced element (an image, say) ends a word.
      if (node.localName === "br" || containerOf(node) === node) endWord();
      continue;
    }
    const parent = node.parentElement ?? p;
    if (!inFlow(parent)) {
      endWord();
      continue;
    }
    if (containerOf(parent) !== wordBox) {
      endWord();
      wordBox = containerOf(parent);
    }
    const re = /\s+|\S+/g;
    let m;
    while ((m = re.exec(node.nodeValue)) !== null) {
      if (/^\s/.test(m[0])) {
        endWord();
        continue;
      }
      sharedRange.setStart(node, m.index);
      sharedRange.setEnd(node, m.index + m[0].length);
      for (const r of sharedRange.getClientRects()) if (r.width > 0) tops.push(r.top);
      pieces.push({ node, start: m.index, end: m.index + m[0].length });
    }
  }
  endWord();
  return breaks;
}

function paragraphGeometry(p) {
  const words = []; // { rects: DOMRect[], natural }
  const inFlow = inFlowChecker(p);
  const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node.nodeValue;
    const parent = node.parentElement ?? p;
    if (!inFlow(parent)) continue;
    const natural = naturalSpaceOf(parent);
    const re = /\S+/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      sharedRange.setStart(node, m.index);
      sharedRange.setEnd(node, m.index + m[0].length);
      const rects = [...sharedRange.getClientRects()].filter((r) => r.width > 0);
      if (rects.length > 0) {
        words.push({ rects, natural, text: m[0], el: parent });
      }
    }
  }

  // Cluster rects into lines by vertical position.
  const boxes = words.flatMap((w) =>
    w.rects.map((r) => ({
      left: r.left,
      right: r.right,
      top: r.top,
      bottom: r.bottom,
      natural: w.natural,
      text: w.text,
      el: w.el,
    })),
  );
  boxes.sort((a, b) => a.top - b.top || a.left - b.left);
  const lines = [];
  for (const box of boxes) {
    const line = lines[lines.length - 1];
    if (line !== undefined && box.top - line.refTop < 10) line.boxes.push(box);
    else lines.push({ refTop: box.top, boxes: [box] });
  }

  for (const line of lines) {
    line.boxes.sort((a, b) => a.left - b.left);
    line.gaps = [];
    for (let i = 1; i < line.boxes.length; i++) {
      const prev = line.boxes[i - 1];
      const box = line.boxes[i];
      const width = box.left - prev.right;
      if (width > 1) {
        line.gaps.push({
          left: prev.right,
          right: box.left,
          width,
          top: Math.min(prev.top, box.top),
          bottom: Math.max(prev.bottom, box.bottom),
          // At run boundaries the space glyph lives on the side with the
          // smaller natural space (prose, not code) — use that side's.
          natural: Math.min(prev.natural, box.natural),
        });
      }
    }
  }
  const rect = p.getBoundingClientRect();
  // Content edges: the paragraphs carry hang-headroom padding (see the
  // .article p rule) that must not count as part of the measure.
  const pcs = getComputedStyle(p);
  return {
    el: p,
    lines,
    hyphenatedBreaks: hyphenatedBreaksIn(p, inFlow),
    left: rect.left + (parseFloat(pcs.paddingLeft) || 0),
    right: rect.right - (parseFloat(pcs.paddingRight) || 0),
  };
}

// Rivers: chains of vertically overlapping gaps on consecutive lines
// (reported in the metrics; the visual overlay shows spacing deviation).
// Returns how many rivers run through three or more lines. Gaps that
// branch from or merge into one another are one river, not several.
function markRivers(lines) {
  const connected = (a, b) => {
    const overlap = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    return overlap > 0.5 && overlap > 0.2 * Math.min(a.width, b.width);
  };
  for (const line of lines) for (const gap of line.gaps) ((gap.up = 1), (gap.down = 1));
  for (let i = lines.length - 2; i >= 0; i--) {
    for (const gap of lines[i].gaps) {
      for (const next of lines[i + 1].gaps) {
        if (connected(gap, next)) gap.down = Math.max(gap.down, next.down + 1);
      }
    }
  }
  for (let i = 1; i < lines.length; i++) {
    for (const gap of lines[i].gaps) {
      for (const prev of lines[i - 1].gaps) {
        if (connected(prev, gap)) gap.up = Math.max(gap.up, prev.up + 1);
      }
    }
  }
  for (const line of lines) {
    for (const gap of line.gaps) gap.through = gap.up + gap.down - 1;
  }

  let rivers = 0;
  const seen = new Set();
  lines.forEach((line, start) => {
    for (const first of line.gaps) {
      if (seen.has(first)) continue;
      seen.add(first);
      let long = false;
      const pending = [[first, start]];
      while (pending.length > 0) {
        const [gap, i] = pending.pop();
        if (gap.through >= 3) long = true;
        for (const j of [i - 1, i + 1]) {
          for (const other of lines[j]?.gaps ?? []) {
            if (seen.has(other) || !connected(gap, other)) continue;
            seen.add(other);
            pending.push([other, j]);
          }
        }
      }
      if (long) rivers++;
    }
  });
  return rivers;
}

export function analyze(article) {
  const paragraphs = [...article.querySelectorAll("p")].map(paragraphGeometry);
  let rivers = 0;
  for (const para of paragraphs) rivers += markRivers(para.lines);

  // Spacing stats over justified lines only (paragraph last lines are
  // ragged by design in both engines). Every gap is judged against ITS
  // OWN font's natural space — a monospace cell-space inside code is
  // "100%", not an oversized prose space.
  const ratios = paragraphs.flatMap((para) =>
    para.lines.slice(0, -1).flatMap((line) => line.gaps.map((g) => g.width / g.natural)),
  );
  // Spaceless samples (Japanese: justification lives BETWEEN characters,
  // not at word gaps) yield no ratios, and so no spacing stats.
  const noGaps = ratios.length === 0;
  const mean = ratios.reduce((a, b) => a + b, 0) / ratios.length;
  const variance = ratios.reduce((a, b) => a + (b - mean) ** 2, 0) / ratios.length;
  const deviation = ratios.reduce((a, b) => a + Math.abs(b - 1), 0) / ratios.length;
  const counted = paragraphs.filter((para) => para.hyphenatedBreaks !== null);

  const allGaps = paragraphs.flatMap((para) => para.lines.flatMap((line) => line.gaps));

  // Lines whose content sticks out past the margin BEYOND the negative
  // logical margin justif actually emitted (plus 2px rounding/wrap slack).
  // Reading rendered styles keeps this detector accurate for measured,
  // table-backed, custom, and full-hanging values alike — which is also why
  // it must not be gated on the protrusion checkbox: hanging punctuation is
  // independent of it, so protrusion-off paragraphs still emit hangs, and
  // reporting them as overfull would be a false positive. The browser column
  // gets no allowance: any real crossing there is overflow.
  const enhancedColumn = article === enhanced;
  const rightAllowance = (box, paragraph) => {
    if (!enhancedColumn) return 0;
    const property =
      getComputedStyle(paragraph).direction === "rtl" ? "marginInlineStart" : "marginInlineEnd";
    let allowance = 0;
    for (let el = box.el; el !== null && el !== paragraph; el = el.parentElement) {
      allowance += Math.max(0, -(parseFloat(el.style[property]) || 0));
    }
    return allowance;
  };
  const overfullLines = paragraphs.reduce(
    (acc, para) =>
      acc +
      para.lines.filter((line) => {
        const last = line.boxes[line.boxes.length - 1];
        return last.right > para.right + rightAllowance(last, para.el) + 2;
      }).length,
    0,
  );

  // Orphan-ish paragraph endings — what text-wrap: pretty and justif's
  // lastLineMinWidth optimize for. A lone word is an orphan regardless of
  // its width (a wide single word can sit just over any % threshold).
  const shortLastLines = paragraphs.filter((para) => {
    const last = para.lines[para.lines.length - 1];
    if (last === undefined) return false;
    const extent = last.boxes[last.boxes.length - 1].right - last.boxes[0].left;
    return extent < 0.25 * (para.right - para.left) || last.boxes.length <= 1;
  }).length;

  return {
    overfullLines,
    shortLastLines,
    paragraphs,
    lineCount: paragraphs.reduce((a, p) => a + p.lines.length, 0),
    hyphenatedBreaks:
      counted.length === 0 ? null : counted.reduce((a, p) => a + p.hyphenatedBreaks, 0),
    stats: noGaps
      ? null
      : {
          mean,
          sd: Math.sqrt(variance),
          deviation,
          max: Math.max(...ratios),
        },
    rivers: allGaps.length === 0 ? null : rivers,
  };
}
