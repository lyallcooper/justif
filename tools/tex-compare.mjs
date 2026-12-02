/**
 * Compare justif's justified layout against a true TeX-grade reference:
 * LuaLaTeX + microtype (protrusion + expansion) + Junicode, compiled via the
 * texlive.net latexcgi service (no local TeX installation), at exactly the
 * demo's geometry: 16px type (12bp) on a 26em measure (312bp).
 *
 * The same gap analysis runs on all three renderers — browser justify,
 * justif, and LuaTeX — via word-box extraction (Range API in the browser,
 * pdf.js for the PDF), so the comparison is metric-identical.
 *
 * Usage:  node tools/tex-compare.mjs
 * Needs:  the demo server running on :5199 (python3 -m http.server 5199)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const PX_TO_BP = 0.75; // 1 CSS px = 1/96 in = 0.75 bp
const FONT_PX = 16;
const FONT_BP = FONT_PX * PX_TO_BP; // 12

const TALE =
  "In olden times when wishing still helped one, there lived a king " +
  "whose daughters were all beautiful; and the youngest was so beautiful " +
  "that the sun itself, which has seen so much, was astonished whenever it " +
  "shone in her face. Close by the king’s castle lay a great dark forest, " +
  "and under an old lime-tree in the forest was a well, and when the day " +
  "was very warm, the king’s child went out into the forest and sat down " +
  "by the side of the cool fountain; and when she was bored she took a " +
  "golden ball, and threw it up on high and caught it; and this ball was " +
  "her favorite plaything.";

// Mirrors the demo's tech sample paragraph 1 (inline code in a second
// font). MUST track demo/samples/tech.js verbatim — a drifted
// copy compares two different texts and reports 0/n agreement with
// nonsense spacing stats.
const TECH_TEX =
  "A browser normally breaks justified text one line at a time. It " +
  "fills the available measure, commits to a break, and stretches the " +
  "spaces that remain. This is fast and predictable, but a stubborn token " +
  "such as \\texttt{getBoundingClientRect()} can be sent intact to the " +
  "next line, leaving the preceding gaps to absorb the difference. In a " +
  "narrow column, those gaps become the first thing the eye sees.";

/**
 * @typedef {object} Scenario
 * @property {string} name
 * @property {string} sample The demo sample to select.
 * @property {number} measureEm
 * @property {string} texBody The same text, as LaTeX source.
 * @property {boolean} mono Whether the text has inline code in the mono font.
 * @property {number} [pull] The demo's space-pull setting, when pinned.
 */

/** One set line: its words, its right edge, and its interword gaps. */
/** @typedef {{ text: string, right: number, gaps: number[] }} Line */

/** A word's horizontal extent and the top of the line it sits on. */
/** @typedef {{ text: string, left: number, right: number, top: number }} Box */

/** @type {Scenario[]} */
const SCENARIOS = [
  {
    name: "tale @ 26em (book measure)",
    sample: "tale",
    measureEm: 26,
    texBody: TALE,
    mono: false,
  },
  {
    name: "tale @ 17em (narrow — hyphenation)",
    sample: "tale",
    measureEm: 17,
    texBody: TALE,
    mono: false,
  },
  {
    name: "tech @ 22em (mixed serif + mono code, pull 0 = TeX space semantics)",
    sample: "tech",
    measureEm: 22,
    texBody: TECH_TEX,
    mono: true,
    pull: 0,
  },
];

/** @param {Scenario} scenario */
function texDocument(scenario) {
  const measureBp = scenario.measureEm * FONT_PX * PX_TO_BP;
  const mono = scenario.mono ? "\\setmonofont{IBM Plex Mono Light}[Scale=0.95]\n" : "";
  return `\\documentclass{article}
\\usepackage[paperwidth=${measureBp}bp,paperheight=800bp,margin=0bp]{geometry}
\\usepackage{fontspec}
\\setmainfont{Junicode}
${mono}\\usepackage[stretch=20,shrink=20,step=5]{microtype}
\\pagestyle{empty}
\\parindent=0pt
\\emergencystretch=3em % match justif's default emergencyStretch:"auto"; TeX's 0 yields overfull boxes instead
\\begin{document}
\\fontsize{${FONT_BP}bp}{${(FONT_BP * 1.45).toFixed(4)}bp}\\selectfont
\\noindent ${scenario.texBody}
\\end{document}
`;
}

// ── 1. Compile via texlive.net ─────────────────────────────────────
/** @param {string} texSource */
async function compileTex(texSource) {
  const form = new FormData();
  form.append("filecontents[]", texSource);
  form.append("filename[]", "document.tex");
  form.append("engine", "lualatex");
  form.append("return", "pdf");
  const res = await fetch("https://texlive.net/cgi-bin/latexcgi", {
    method: "POST",
    body: form,
  });
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.subarray(0, 4).toString() !== "%PDF") {
    const log = buf.toString("utf8");
    mkdirSync("build", { recursive: true });
    writeFileSync("build/tex-compare.log", log);
    const bang = log.split("\n").filter((l) => l.startsWith("!"));
    throw new Error(
      `texlive.net did not return a PDF (full log: build/tex-compare.log).\n` +
        (bang.slice(0, 6).join("\n") || log.slice(-1200)),
    );
  }
  mkdirSync("build", { recursive: true });
  writeFileSync("build/tex-compare.pdf", buf);
  return buf;
}

// ── 2. Extract word boxes from the PDF (pdf.js operator list) ──────
// TeX writes interword glue as TJ kern adjustments, so getTextContent
// merges whole lines into single items. A minimal text-state machine over
// the operator list recovers true per-word x-positions and gap widths.
/**
 * @param {Uint8Array} pdfBuffer
 * @returns {Promise<Line[]>}
 */
async function extractPdfLines(pdfBuffer) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({ data: new Uint8Array(pdfBuffer) }).promise;
  const page = await doc.getPage(1);
  const ops = await page.getOperatorList();
  const { OPS } = pdfjs;

  /** @type {Box[]} */
  const boxes = [];
  let x = 0;
  let y = 0;
  let fs = 1;
  let scaleX = 1; // text-matrix x-scale = microtype expansion
  /** @type {{ left: number, text: string } | null} */
  let word = null;
  const flush = () => {
    if (word !== null && word.text.length > 0) boxes.push({ ...word, right: x, top: -y });
    word = null;
  };

  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const args = ops.argsArray[i];
    if (fn === OPS.setFont) {
      fs = args[1];
    } else if (fn === OPS.setTextMatrix) {
      flush();
      const m = args[0];
      scaleX = m[0];
      x = m[4];
      y = m[5];
    } else if (fn === OPS.moveText) {
      flush();
      x += args[0];
      y += args[1];
    } else if (fn === OPS.showText) {
      for (const g of args[0]) {
        if (typeof g === "number") {
          // TJ adjustment: positive moves left (kerns), large negative
          // values are TeX's interword glue.
          const dx = (-g / 1000) * fs * scaleX;
          if (g < -100) flush(); // interword gap
          x += dx;
        } else {
          const w = ((g.width ?? 0) / 1000) * fs * scaleX;
          if (word === null) word = { left: x, text: "" };
          word.text += g.unicode ?? "";
          x += w;
        }
      }
    }
  }
  flush();

  boxes.sort((a, b) => a.top - b.top || a.left - b.left);
  /** @type {Array<{ refTop: number, boxes: Box[] }>} */
  const lines = [];
  for (const b of boxes) {
    const line = lines[lines.length - 1];
    if (line !== undefined && Math.abs(b.top - line.refTop) < FONT_BP * 0.7) line.boxes.push(b);
    else lines.push({ refTop: b.top, boxes: [b] });
  }
  for (const line of lines) line.boxes.sort((a, b) => a.left - b.left);
  return lines.map((line) => {
    /** @type {number[]} */
    const gaps = [];
    /** @type {Box | undefined} */
    let previous;
    for (const box of line.boxes) {
      const w = previous === undefined ? 0 : box.left - previous.right;
      if (w > 0.3) gaps.push(w);
      previous = box;
    }
    return {
      text: line.boxes
        .map((b) => b.text)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim(),
      right: Math.max(...line.boxes.map((b) => b.right)),
      gaps,
    };
  });
}

// ── 3. Extract the same data from the demo (browser + justif) ──────
/**
 * @param {Scenario} scenario
 * @returns {Promise<{ browser: Line[], justif: Line[] }>}
 */
async function extractBrowserLines(scenario) {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 950 } });
  // The parity harness deliberately selects the table-backed protrusion model
  // that microtype supplies. `pull` pins mixed-font space semantics too.
  const params = new URLSearchParams({ protrusion: "table" });
  if (scenario.pull !== undefined) params.set("pull", String(scenario.pull));
  await page.goto(`http://localhost:5199/demo/index.html?${params}`);
  if (scenario.mono) {
    // Mirror the TeX document: IBM Plex Mono Light for code (TeX Live has
    // no Courier Prime). The demo only loads weight 400, so pull in 300.
    // Pin family, size, and weight so both sides render identical code
    // spans: 0.95em of 16px = 15.2px, matching the TeX Scale=0.95.
    await page.addStyleTag({
      url: "https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@300&display=swap",
    });
    await page.addStyleTag({
      content:
        '.article code { font-family: "IBM Plex Mono", monospace !important; font-size: 0.95em !important; font-weight: 300 !important; }',
    });
  }
  await page.waitForTimeout(5000);
  const out = await page.evaluate(
    async (sc) => {
      /**
       * One of the demo's form controls, or null where the demo lacks it.
       *
       * @param {string} id
       */
      const control = (id) => {
        const element = document.getElementById(id);
        return element instanceof HTMLInputElement || element instanceof HTMLSelectElement
          ? element
          : null;
      };
      /**
       * A control the comparison cannot run without.
       *
       * @param {string} id
       */
      const required = (id) => {
        const element = control(id);
        if (element === null) throw new Error(`the demo has no #${id} control`);
        return element;
      };
      /** @param {string} id */
      const checkbox = (id) => {
        const element = control(id);
        return element instanceof HTMLInputElement ? element : null;
      };
      // Pin every control that affects microtype parity. TeX uses its configured
      // per-character protrusion table with no full-hang overlay.
      {
        const protrusion = checkbox("protrusion");
        if (protrusion && !protrusion.checked) {
          protrusion.checked = true;
          protrusion.dispatchEvent(new Event("change", { bubbles: true }));
        }
        const hangpunct = control("hangpunct");
        if (hangpunct && hangpunct.value !== "none") {
          hangpunct.value = "none";
          hangpunct.dispatchEvent(new Event("change", { bubbles: true }));
        }
        const tracking = checkbox("tracking");
        if (tracking && tracking.checked) {
          tracking.checked = false;
          tracking.dispatchEvent(new Event("change", { bubbles: true }));
        }
        // TeX runs have no short-last-line pressure; the demo defaults the
        // slider to 0.33.
        const lastline = control("lastline");
        if (lastline && Number(lastline.value) > 0) {
          lastline.value = "0";
          lastline.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }
      await new Promise((r) => setTimeout(r, 400));
      required("sample").value = sc.sample;
      required("sample").dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 2000));
      required("measure").value = String(sc.measureEm);
      required("measure").dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 700));

      const range = document.createRange();
      /**
       * @param {string} host
       * @returns {Line[]}
       */
      const linesOf = (host) => {
        const p = document.querySelector(`#${host} p`); // paragraph 1
        if (p === null) throw new Error(`#${host} has no paragraph`);
        /** @type {Box[]} */
        const boxes = [];
        const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const re = /\S+/g;
          let m;
          while ((m = re.exec(n.nodeValue ?? ""))) {
            range.setStart(n, m.index);
            range.setEnd(n, m.index + m[0].length);
            for (const r of range.getClientRects()) {
              if (r.width > 0) boxes.push({ text: m[0], left: r.left, right: r.right, top: r.top });
            }
          }
        }
        for (const h of p.querySelectorAll(".justif-hyphen")) {
          const r = h.getBoundingClientRect();
          if (r.width > 0) boxes.push({ text: "-", left: r.left, right: r.right, top: r.top });
        }
        boxes.sort((a, b) => a.top - b.top || a.left - b.left);
        /** @type {Array<{ refTop: number, boxes: Box[] }>} */
        const lines = [];
        for (const b of boxes) {
          const line = lines[lines.length - 1];
          if (line && b.top - line.refTop < 10) line.boxes.push(b);
          else lines.push({ refTop: b.top, boxes: [b] });
        }
        for (const line of lines) line.boxes.sort((a, b) => a.left - b.left);
        return lines.map((line) => {
          /** @type {number[]} */
          const gaps = [];
          /** @type {Box | undefined} */
          let previous;
          for (const box of line.boxes) {
            const w = previous === undefined ? 0 : box.left - previous.right;
            if (w > 1) gaps.push(w);
            previous = box;
          }
          return {
            text: line.boxes.map((b) => b.text).join(" "),
            right: Math.max(...line.boxes.map((b) => b.right)),
            gaps,
          };
        });
      };
      return { browser: linesOf("native"), justif: linesOf("enhanced") };
    },
    { sample: scenario.sample, measureEm: scenario.measureEm, pull: scenario.pull },
  );
  await browser.close();
  return out;
}

// ── 4. Shared statistics ────────────────────────────────────────────
/**
 * @param {Line[]} lines
 * @param {number} naturalSpace
 */
function stats(lines, naturalSpace) {
  const justified = lines.slice(0, -1).flatMap((l) => l.gaps);
  const ratios = justified.map((g) => g / naturalSpace);
  const mean = ratios.reduce((a, b) => a + b, 0) / (ratios.length || 1);
  const dev = ratios.reduce((a, b) => a + Math.abs(b - 1), 0) / (ratios.length || 1);
  const sd = Math.sqrt(ratios.reduce((a, b) => a + (b - mean) ** 2, 0) / (ratios.length || 1));
  return {
    lines: lines.length,
    hyphens: lines.filter((l) => /(-|‐)$/.test(l.text.trim())).length,
    mean: (mean * 100).toFixed(0) + "%",
    dev: (dev * 100).toFixed(0) + "%",
    sd: (sd * 100).toFixed(0) + "%",
    loosest: (Math.max(...ratios) * 100).toFixed(0) + "%",
  };
}

/**
 * A line's last word, with a trailing hyphen normalised to U+2010; a dash
 * for a line the renderer did not set at all.
 *
 * @param {Line | undefined} l
 */
const lastWord = (l) => {
  if (l === undefined) return "—";
  const t = l.text.trim();
  if (/[-‐]$/.test(t)) {
    const stripped = t.replace(/\s*[-‐]+$/, "");
    return stripped.slice(stripped.lastIndexOf(" ") + 1) + "‐";
  }
  return t.slice(t.lastIndexOf(" ") + 1);
};

// ── Run ─────────────────────────────────────────────────────────────
const NATURAL_PX = 3.887; // Junicode space at 16px (4.13 measured at 17px × 16/17)
const NATURAL_BP = NATURAL_PX * PX_TO_BP;

async function main() {
  for (const scenario of SCENARIOS) {
    console.log(`\n════ ${scenario.name} ════`);
    console.log("compiling via texlive.net…");
    const pdf = await compileTex(texDocument(scenario));
    writeFileSync(`build/tex-compare-${scenario.sample}-${scenario.measureEm}.pdf`, pdf);
    const tex = await extractPdfLines(pdf);
    const { browser: nat, justif: jus } = await extractBrowserLines(scenario);

    const rows = Math.max(tex.length, jus.length, nat.length);
    console.log("line  browser              justif               LuaTeX+microtype");
    let agree = 0;
    for (let i = 0; i < rows; i++) {
      const b = lastWord(nat[i]);
      const j = lastWord(jus[i]);
      const t = lastWord(tex[i]);
      const match = j === t;
      if (match && jus[i] && tex[i]) agree++;
      console.log(
        `${String(i + 1).padStart(3)}   ${b.padEnd(20)} ${j.padEnd(20)} ${t.padEnd(18)}${match ? " ✓" : " ✗"}`,
      );
    }
    console.log(`justif ↔ TeX break agreement: ${agree}/${rows}`);

    console.log("           lines hyph  mean  dev   σ    loosest");
    /**
     * @param {string} name
     * @param {ReturnType<typeof stats>} s
     */
    const show = (name, s) =>
      console.log(
        `${name.padEnd(10)} ${String(s.lines).padStart(4)} ${String(s.hyphens).padStart(4)}  ${s.mean.padStart(4)}  ${s.dev.padStart(4)} ${s.sd.padStart(4)}  ${s.loosest.padStart(6)}`,
      );
    show("browser", stats(nat, NATURAL_PX));
    show("justif", stats(jus, NATURAL_PX));
    show("LuaTeX", stats(tex, NATURAL_BP));
    const measureBp = scenario.measureEm * FONT_PX * PX_TO_BP;
    const overfull = tex.filter((l) => l.right > measureBp + 4).length;
    if (overfull > 0) console.log(`⚠ LuaTeX overfull lines (> 4bp past measure): ${overfull}`);
  }
}

// Importable, so the PDF side can be exercised without the demo server.
export { SCENARIOS, compileTex, extractPdfLines, texDocument };

const isMain =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) await main();
