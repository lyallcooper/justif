// ------------------------------------------------------------------
// Metrics table — relative to the natural space width where possible.
// ------------------------------------------------------------------

const LINE_LABELS = [
  "count",
  "hyphenated breaks",
  "overfull lines",
  "short last lines",
  // Channels of word spaces lining up through three or more lines.
  "rivers",
];
const SPACING_LABELS = [
  "mean space (100% = natural)",
  "avg deviation from natural",
  "spread σ",
  "loosest space",
];

export function renderMetrics(nat, jus) {
  // A measure that does not apply to the text shows a dash, unranked.
  const NONE = "–";
  const count = (n) => (n === null ? NONE : n);
  const pct = (r) => (r === undefined ? NONE : Math.round(r * 100) + "%");
  const relPct = (r) =>
    r === undefined ? NONE : (r >= 1 ? "+" : "−") + Math.round(Math.abs(r - 1) * 100) + "%";

  const lineRows = [
    [LINE_LABELS[0], nat.lineCount, jus.lineCount, "lower"],
    [LINE_LABELS[1], count(nat.hyphenatedBreaks), count(jus.hyphenatedBreaks), "lower"],
    [LINE_LABELS[2], nat.overfullLines, jus.overfullLines, "lower"],
    [LINE_LABELS[3], nat.shortLastLines, jus.shortLastLines, "lower"],
    [LINE_LABELS[4], count(nat.rivers), count(jus.rivers), "lower"],
  ];
  const spacingRows = [
    [
      SPACING_LABELS[0],
      pct(nat.stats?.mean),
      pct(jus.stats?.mean),
      1,
      nat.stats?.mean,
      jus.stats?.mean,
    ],
    [SPACING_LABELS[1], pct(nat.stats?.deviation), pct(jus.stats?.deviation), "lower"],
    [SPACING_LABELS[2], pct(nat.stats?.sd), pct(jus.stats?.sd), "lower"],
    [SPACING_LABELS[3], relPct(nat.stats?.max), relPct(jus.stats?.max), "lower"],
  ];

  const makeRow = ([label, a, b, direction, compareA = a, compareB = b]) => {
    const tr = document.createElement("tr");
    const numeric = (v) => parseFloat(String(v).replace("−", "-").replace("+", ""));
    let aClass = "";
    let bClass = "";
    if (Number.isNaN(numeric(compareA)) || Number.isNaN(numeric(compareB))) {
      // Nothing to rank.
    } else if (direction === "lower" && numeric(a) !== numeric(b)) {
      [aClass, bClass] = numeric(a) < numeric(b) ? ["better", ""] : ["", "better"];
    } else if (typeof direction === "number") {
      const aDistance = Math.abs(numeric(compareA) - direction);
      const bDistance = Math.abs(numeric(compareB) - direction);
      if (aDistance !== bDistance) {
        [aClass, bClass] = aDistance < bDistance ? ["better", ""] : ["", "better"];
      }
    }
    // Bold marks the better value visually; the hidden word says it to
    // screen readers.
    const cell = (value, cls) =>
      `<td class="${cls}">${value}${cls === "better" ? '<span class="visually-hidden"> (better)</span>' : ""}</td>`;
    tr.innerHTML = `<th scope="row">${label}</th>${cell(a, aClass)}${cell(b, bClass)}`;
    return tr;
  };
  const [lineBody, spacingBody] = document.querySelectorAll("#metrics tbody");
  lineBody.replaceChildren(...lineRows.map(makeRow));
  spacingBody.replaceChildren(...spacingRows.map(makeRow));
  document.getElementById("metrics").hidden = false;
}

// The metrics tables hold placeholder rows from the start, so opening
// the dock never pops in a table: the first analysis (settle-scheduled
// on open) swaps the dashes for values in place.
export function renderPlaceholderMetrics() {
  const mk = (label) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `<th scope="row">${label}</th><td>–</td><td>–</td>`;
    return tr;
  };
  const [lineBody, spacingBody] = document.querySelectorAll("#metrics tbody");
  lineBody.replaceChildren(...LINE_LABELS.map(mk));
  spacingBody.replaceChildren(...SPACING_LABELS.map(mk));
  document.getElementById("metrics").hidden = false;
}
