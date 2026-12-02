/**
 * Core data model. Everything here is DOM-free: widths are px floats already
 * resolved by the measurement layer (or a test mock).
 */

export interface GlueSpec {
  width: number;
  stretch: number;
  shrink: number;
}

/**
 * One styling context inside a paragraph (the paragraph itself, an <em>, a
 * size change…). The measurement layer resolves fonts to these metrics; the
 * core never sees font names.
 */
export interface RunMetrics {
  /** Opaque cache key (family+weight+style+size+spacing). */
  fontKey: string;
  /** Inter-word glue for this run, derived from the measured space width. */
  space: GlueSpec;
  /** Advance of the hyphen glyph in this run. */
  hyphenWidth: number;
  /**
   * Measured width multipliers at the expansion endpoints: the ratio of a
   * calibration string's width at font-stretch (100 + 100·max)% and
   * (100 − 100·shrink)% to its width at 100%. 1 means the font does not
   * respond on that side (no usable wdth axis) and expansion is disabled for
   * boxes of this run in that direction.
   */
  ratioAtMax: number;
  ratioAtMin: number;
  /**
   * Measured width multipliers at each quantized font-stretch percent the
   * layout can emit (keys = percent values, e.g. 101.5). When present, the
   * per-line expansion gain uses these measurements instead of linear
   * interpolation between the endpoints.
   */
  expansionRatios?: ReadonlyMap<number, number>;
  /**
   * Suppress hyphenation inside this run (CSS `hyphens: none`, e.g. inline
   * code): the hyphenator is never called and soft hyphens are stripped
   * rather than honored. Breaks at explicit hyphens remain (browsers break
   * there regardless of the hyphens property).
   */
  noHyphens?: boolean;
  /**
   * Clamp protrusion so a glyph's ink stops at the margin instead of hanging
   * past it. Set for monospace runs: protrusion codes are advance-relative
   * and assume proportional side bearings, but monospace glyphs sit in wide
   * uniform cells, so the code-implied hang would push the ink visibly out
   * of the measure. The clamp needs `Measure.inkBearings`.
   */
  protrudeInkOnly?: boolean;
  /**
   * Case mapping this run RENDERS under (CSS `text-transform`); absent when
   * it renders its source text. Box text stays source text throughout — only
   * per-character glyph identity needs this, because protrusion codes
   * describe glyphs and `A` and `a` carry different ones. Widths never do:
   * the measurer already probes with the property applied.
   *
   * Only the two context-free mappings appear here. `capitalize` depends on
   * where a word starts, which a per-character lookup cannot answer.
   */
  textTransform?: "uppercase" | "lowercase";
  /** The content language `textTransform` maps case by (see
   * `caseTransformedText`); absent for the default mapping. */
  textTransformLang?: string;
  /**
   * Hand-tuned protrusion table matched to this run's font (microtype's
   * per-font configs). Overrides BuildOptions.protrusion for this run;
   * absent → the paragraph-wide table applies.
   */
  protrusion?: ProtrusionTable;
  /** First-line variant of `protrusion` (see BuildOptions.protrusionFirst). */
  protrusionFirst?: ProtrusionTable;
  /** Per-run variant of `BuildOptions.protrusionCredit`. */
  protrusionCredit?: ProtrusionTable;
  /**
   * Identity of this run's font family (stack), independent of style,
   * weight, and size. Word spaces BETWEEN runs of different families lose
   * their shrink (see BuildOptions.boundaryShrink): such boundaries are
   * where chips and pills live, and a shrunken gap there reads as the chip
   * fusing with its neighbors. Absent → boundaries are never detected.
   */
  familyKey?: string;
}

/**
 * One side of an inline element where it meets the glyph it encloses: the
 * element's first box (start) or last box (end). Values are px, and neither
 * participates in glyph expansion.
 *
 * The advance is layout width that travels with the element's first or last
 * fragment, CSS `box-decoration-break: slice` semantics, which is also how
 * the DOM writer's whole-element clones fragment across lines. Whether the
 * boundary is FIXED decides everything else:
 *
 * - A fixed boundary (`protrusionPx` present) has something visible at it, a
 *   painted background or shadow, or generated content. The glyph behind it
 *   never protrudes; `protrusionPx` hangs in its place (0 sets the boundary
 *   flush), and the box is marked as the boundary's real end
 *   (`Box.paintedEnd`) so renderers keep their margins outside the paint.
 *   Boxes between the two boundaries keep ordinary character protrusion,
 *   because an internal line slice has no decoration at its edge.
 * - An unpainted inset (`protrusionPx` absent: padding or border with nothing
 *   painted behind it) hangs nothing of its own. A nonzero one opening the
 *   element still stands between its first glyph and the margin, so that
 *   glyph does not protrude. At the close it does the same for the last
 *   glyph, unless a fixed boundary already closed that box: the inset then
 *   lies outside the paint and extends that boundary's hang.
 */
export interface InlineEdge {
  /** Fixed advance folded into the adjacent box's width. Absent: none. */
  advancePx?: number;
  /** How far the boundary may hang outside the measure. Present exactly
   * when the boundary is fixed (see above). */
  protrusionPx?: number;
}

/** A piece of paragraph text in one run, in document order. */
export interface RunText {
  text: string;
  run: number;
  /**
   * UTF-16 range whose characters are rendered by a floated
   * `::first-letter` box and therefore contribute no width to the normal
   * inline flow. The box text is retained for DOM reconstruction; item
   * widths, expansion, and tracking are measured from the remaining text.
   */
  flowExclusion?: { start: number; end: number };
  /**
   * The inline boundary this piece's first box opens with. When it is a
   * whitespace-only piece, the boundary carries to the next box any later
   * piece produces.
   */
  startEdge?: InlineEdge;
  /** The inline boundary closing the last box produced so far, by this piece
   * or (for a piece that produces none) an earlier one. */
  endEdge?: InlineEdge;
  /**
   * Suppresses character protrusion at both sides of EVERY box this piece
   * produces, inserted hyphens included.
   * @deprecated Mark the painted element's real open and close with
   * `startEdge: { advancePx: 0, protrusionPx: 0 }` and the matching
   * `endEdge` instead. Only the boxes at those boundaries then forgo
   * character protrusion, which is what the decoration is in the way of.
   */
  paintedBox?: boolean;
  /** @deprecated The line-start half of `paintedBox`; use `startEdge`. */
  paintedStart?: boolean;
  /** @deprecated The line-end half of `paintedBox`; use `endEdge`. */
  paintedEnd?: boolean;
  /**
   * Fixed line-start protrusion of a painted inline box, normally the
   * distance from its border edge through its inline-start padding to the
   * text. Its presence, even as 0, makes the start boundary fixed.
   * @deprecated Use `startEdge.protrusionPx`. Together with `padStartPx`
   * (padding and border of every element opening at this box) it reads as
   * `startEdge: { advancePx: padStartPx, protrusionPx: max(this, padStartPx) }`.
   */
  boxStartProtrusionPx?: number;
  /**
   * Line-end counterpart of `boxStartProtrusionPx`.
   * @deprecated Use `endEdge.protrusionPx`, as for `boxStartProtrusionPx`.
   */
  boxEndProtrusionPx?: number;
  /**
   * Inline padding+border px preceding this piece's first box.
   * @deprecated Use `startEdge: { advancePx }`, without `protrusionPx` for
   * an unpainted inset.
   */
  padStartPx?: number;
  /**
   * Inline padding+border px following this piece's last box.
   * @deprecated Use `endEdge: { advancePx }`, without `protrusionPx` for an
   * unpainted inset.
   */
  padEndPx?: number;
  /**
   * Set when this piece lives inside a `white-space: nowrap` inline
   * element: no break opportunity may be created between two boxes that
   * share a key (spaces stay justification-flexible, they just cannot
   * break). Distinct elements get distinct keys, so the space BETWEEN two
   * adjacent nowrap chips remains breakable.
   */
  atomicKey?: number;
  /**
   * This piece is an ATOMIC BOX — an inline-level object the model places
   * but never looks inside (an equation, an inline-block chip): a rigid
   * advance of `widthPx` with no text of its own. `text` is empty, and the
   * box it produces takes no protrusion, no expansion and no letterfit,
   * because none of them can move an object the model cannot reshape.
   */
  atomic?: { widthPx: number };
}

export const ItemType = {
  Box: 0,
  Glue: 1,
  Penalty: 2,
} as const;
export type ItemType = (typeof ItemType)[keyof typeof ItemType];

export interface Box {
  type: typeof ItemType.Box;
  /** Natural advance of `text` at font-stretch 100%, measured whole. */
  width: number;
  run: number;
  text: string;
  /** Number of rendered characters that remain in normal inline flow.
   * Absent when every character in `text` participates normally. */
  flowChars?: number;
  /** UTF-16 source range rendered by a floated `::first-letter` rather
   * than by the normal-flow nowrap segment. */
  flowExclusion?: { start: number; end: number };
  /** Protrusion credit (px) if this box starts a line after the first. */
  lp: number;
  /** Protrusion credit (px) if this box starts the paragraph's FIRST line
   * (differs from lp only under hanging "first-line-and-line-ends"). */
  lpFirst: number;
  /** Protrusion credit (px) if this box ends a line. */
  rp: number;
  /** Stretch/shrink belonging to collapsible spaces included in a trailing
   * whitespace run. Excluded only when this box actually ends the line.
   * Always written (zero for the overwhelming majority of boxes) so the whole
   * box stream keeps one hidden class: the breaker reads both at every
   * breakpoint, and an absent field there costs more than the field does. */
  hangStretch: number;
  hangShrink: number;
  /** This is the actual final box of a fixed inline boundary. Renderers use the
   * marker (independent of rp, which may legitimately be zero) to keep
   * wrap-safety margins outside the decoration instead of pinching it. */
  paintedEnd?: boolean;
  /** Extra stretch/shrink available from font expansion (px). */
  expStretch: number;
  expShrink: number;
  /** Extra stretch/shrink available from letterfit tracking (px); folded
   * into the glue sums because tracking flexes continuously with the same
   * ratio as glue. Rendered as per-segment letter-spacing. */
  trackStretch: number;
  trackShrink: number;
  /** A fixed-width CSS "other space separator" emitted as its own box. It
   * remains real source text rather than becoming inter-word glue. If a
   * following penalty is chosen, the renderer already owns the character at
   * the end of this box and must emit a zero-width joint rather than inserting
   * an ordinary space. */
  otherSpace?: boolean;
  /** Fixed inline-boundary px folded into `width` (RunText extras). The
   * glyph run's own advance is width − padPx: expansion gain must scale
   * only the glyphs, never the box decorations. */
  padPx?: number;
  /** An atomic object box (RunText.atomic): rigid width, empty text. It
   * occupies flow like any box, but renderers must emit the object rather
   * than text for it, and nothing that reshapes glyphs may touch it. */
  atomic?: true;
}

export interface Glue {
  type: typeof ItemType.Glue;
  width: number;
  stretch: number;
  /** Infinite-order stretch; only the final parfillskip glue uses this. */
  stretchFil: number;
  shrink: number;
  run: number;
  /**
   * CJK inter-character glue: no source space exists here. Renderers must
   * not emit a space character for it — its flex renders as inter-character
   * spacing (letter-spacing) instead of word-spacing. Never breakable on
   * its own (buildItems
   * always puts a penalty in front of it, so the glue-after-box rule never
   * fires).
   */
  cjk?: boolean;
  /**
   * A word space at a font-family boundary whose shrink was reduced (see
   * BuildOptions.boundaryShrink). Renderers must give it its OWN
   * word-spacing: it shares a run — and would otherwise share a rendered
   * segment — with fully shrinkable interior spaces.
   */
  rigid?: boolean;
  /** This collapsible space is immediately followed by a fixed-width space.
   * If that separator run ends the line, CSS hangs this glue with it. */
  fixedSpaceInitial?: boolean;
}

export interface Penalty {
  type: typeof ItemType.Penalty;
  /** −INF_PENALTY … +INF_PENALTY. */
  penalty: number;
  /** Width added to the line if broken here (the hyphen glyph). */
  width: number;
  /** True for hyphen-ish breaks; consecutive flagged lines incur demerits. */
  flagged: boolean;
  /** True only for breaks inserted by the hyphenator (masked in pass 1). */
  hyphen: boolean;
  /** Protrusion credit of the materialized hyphen if the line ends here. */
  rp: number;
  run: number;
  /**
   * CJK inter-character break: the break site has NO source space, so a
   * line broken here must render a bare zero-width joint, never a space. This is
   * what distinguishes it from other unflagged zero-width penalties (from
   * hand-built withSums streams), which sit at real spaces and must keep
   * rendering the space they consumed.
   */
  cjk?: boolean;
  /** Soft-wrap boundary after a complete fixed-width separator run. */
  fixedSpace?: boolean;
  /** Break opened by a U+200B ZERO WIDTH SPACE. The character itself stays
   * in the box text; like the CJK breaks, the site has NO source space, so a
   * line broken here renders a bare zero-width joint. */
  zeroWidthSpace?: boolean;
  /** Break at an atomic object's junction (see ATOMIC_BREAK_PENALTY). Like
   * the CJK breaks, the site has NO source space, so a line broken here must
   * render a zero-width joint rather than the space a hand-built penalty in
   * front of a glue stands for. */
  atomic?: boolean;
}

export type Item = Box | Glue | Penalty;

/** Protrusion codes in thousandths of the glyph's own advance (pdfTeX).
 * `l`/`r` are LOGICAL line-start/line-end sides: the renderer maps them to
 * physical margins via inline-start/end, so in an RTL paragraph an `l`
 * code hangs at the right edge and an `r` code at the left. */
export interface ProtrusionCodes {
  l?: number;
  r?: number;
}

export type ProtrusionTable = Readonly<Record<string, ProtrusionCodes>>;

export interface ExpansionOptions {
  /** Max glyph stretch as a fraction (0.02 → font-stretch up to 102%). */
  max: number;
  /** Max glyph shrink as a fraction (0.02 → down to 98%). */
  shrink: number;
  /** Quantization step as a fraction (0.005 → 0.5% increments). */
  step: number;
}

/**
 * Splits a word into syllable pieces that join back to it. It is handed the
 * word lowercased (Unicode's default mapping), unless it sets `foldsCase`:
 * then it gets the word as written and does its own, language-aware, case
 * folding, as the bundled hyphenators do.
 */
export type Hyphenate = ((word: string) => readonly string[]) & {
  readonly foldsCase?: boolean;
};

export interface BuildOptions {
  /** Splits a word into syllable pieces (see `Hyphenate`). Soft hyphens
   * always win. */
  hyphenate?: Hyphenate;
  hyphenPenalty: number;
  /** Penalty for breaking after an explicit "-" already in the text. */
  exHyphenPenalty: number;
  protrusion: ProtrusionTable | false;
  /** Table for boxes starting the paragraph's FIRST line (full hanging
   * punctuation on opening quotes). undefined → same as `protrusion`. */
  protrusionFirst?: ProtrusionTable;
  /** The protrusion model WITHOUT the hang overlay, used for the one glyph a
   * fully hung mark leaves at the line's start: it takes an ordinary optical
   * depth, never a second full hang. undefined → that glyph is credited
   * nothing. */
  protrusionCredit?: ProtrusionTable;
  expansion: ExpansionOptions | false;
  /** Letterfit tracking: inter-character space may open/close each line's
   * set width by these fractions (Bringhurst's tolerance is 0.03). Off by
   * default — word space and expansion are the primary flexes; TeX has no
   * equivalent (its letterspacing is static styling, not a per-line,
   * break-participating variable). */
  tracking: TrackingOptions | false;
  /**
   * eTeX-style \lastlinefit, layout-only: the last line's spaces are set
   * at this fraction of the paragraph's average adjustment ratio, so a
   * loose (or tight) paragraph doesn't end on a jarringly natural-width
   * line. 0 (default) = classic TeX, last line at natural width; 1 = the
   * ending fully adopts the paragraph's color. Capped at a fully
   * justified ending; the last line's letterfit stays natural.
   */
  lastLineFit: number;
  /**
   * Rendering floor for the paragraph ending, as a fraction of the
   * measure: a last line shorter than this stretches its word glue up to
   * the threshold (letterfit stays natural, as with `lastLineFit`) — but
   * only when the threshold is reachable within maxEndingStretch(v), the
   * v-scaled underfull bound. An ending that cannot reach it reverts to
   * natural spacing entirely: all or nothing, never stretched AND still
   * short. 1 sets every paragraph as a rectangle. Set
   * `BreakOptions.lastLineMinWidth` to the same value for the matching
   * render-aware break pressure (the public API does). 0 disables.
   */
  lastLineMinWidth: number;
  /**
   * Shrink multiplier for word spaces at font-FAMILY boundaries (runs with
   * differing `familyKey`). 0 (default): such spaces stretch but never
   * shrink — chips and pills (inline code, <kbd>) live at family
   * boundaries, their visual insets occupy part of the adjacent gap, and a
   * shrunken gap there fuses the chip with its neighbors. Native CSS
   * justification never shrinks spaces, so this also keeps chip gaps at
   * parity with the no-JS rendering. 1 restores TeX semantics (glue is
   * glue, wherever it sits); deliberate deviation otherwise.
   */
  boundaryShrink: number;
}

export interface TrackingOptions {
  /** Max letterfit opening as a fraction of the line's set width. */
  max: number;
  /** Max letterfit closing as a fraction of the line's set width. */
  shrink: number;
}

export interface BreakOptions {
  tolerance: number;
  /** Pass-1 (hyphenless) tolerance; < 0 skips pass 1. */
  pretolerance: number;
  linePenalty: number;
  adjDemerits: number;
  doubleHyphenDemerits: number;
  finalHyphenDemerits: number;
  /** Extra badness-only stretch for pass 3; "auto" = 12× the dominant
   * space width (≈ TeX's 3em \emergencystretch). */
  emergencyStretch: number | "auto";
  /**
   * Break-choice pressure toward paragraph endings at least this fraction
   * of the measure (0 = off, classic TeX: any ending length is free). The
   * cost model is RENDER-AWARE — it prices exactly what layoutLines will
   * do with the same value in `BuildOptions.lastLineMinWidth`: an ending
   * at or past the threshold is free; below it, the cost is the badness
   * of the word-glue stretch the render floor would apply (100·r³ with
   * r = shortfall / the ending's own glue stretch), one continuous curve
   * that automatically prices reachable endings below unreachable ones.
   * Two-phase, paragraph-level all-or-nothing: a strict RECTANGLE HUNT
   * first (the ending must be render-reachable or tolerance-cheap; body
   * lines bind at the normal tolerances), then — when no rectangle exists
   * without a worse-than-tolerance line — a compare-and-pick fallback:
   * a bounded-preference ladder (ending exempt, cost capped at INF_BAD)
   * races the exact option-off ladder, and its solution is kept only if
   * it renders a strictly longer ending, so the option can never yield a
   * shorter ending than off. Set both options to the same value; the
   * public API does.
   */
  lastLineMinWidth: number;
}

export const defaultBuildOptions: BuildOptions = {
  hyphenPenalty: 50,
  exHyphenPenalty: 50,
  protrusion: false,
  expansion: false,
  tracking: false,
  lastLineFit: 0,
  lastLineMinWidth: 0,
  boundaryShrink: 0,
};

export const defaultBreakOptions: BreakOptions = {
  tolerance: 200,
  pretolerance: 100,
  linePenalty: 10,
  adjDemerits: 10000,
  doubleHyphenDemerits: 10000,
  finalHyphenDemerits: 5000,
  emergencyStretch: "auto",
  lastLineMinWidth: 0,
};

export interface Measure {
  /** Advance of `text` (measured whole, kerning-correct) at 100% stretch. */
  width(text: string, run: RunMetrics): number;
  /** Advance of a single character, for protrusion credit. */
  charAdvance(ch: string, run: RunMetrics): number;
  /**
   * Distance from the advance-box edges to the glyph's ink (side bearings,
   * ≥ 0), for runs with `protrudeInkOnly`. Optional: when absent, protrusion
   * is never clamped.
   */
  inkBearings?(ch: string, run: RunMetrics): { l: number; r: number };
}

/**
 * The item stream plus cumulative sums (over items[0..i)) that make every
 * line measure an O(1) subtraction inside the breaker.
 */
export interface ParagraphItems {
  items: Item[];
  runs: readonly RunMetrics[];
  cumW: Float64Array;
  cumY: Float64Array;
  cumYfil: Float64Array;
  cumZ: Float64Array;
  cumExpY: Float64Array;
  cumExpZ: Float64Array;
  /** Tracking component of cumY (already included there), so the layout
   * can saturate tracking at its budget on stretch ratios beyond 1. The
   * shrink side needs no twin: the −1 glue clamp already bounds it. */
  cumTrackY: Float64Array;
  /** Index of the first box at or after item i (items.length if none). */
  firstBoxAfter: Int32Array;
  /** Index of the last box STRICTLY BEFORE item i (−1 if none). A break at i
   * inherits that box's protrusion and hang flex, so the breaker resolves it
   * at every breakpoint; precomputing turns the walk back over penalties and
   * glue into one array read. */
  lastBoxBefore: Int32Array;
}

/** Target width per line index (constant, or varying e.g. for text-indent). */
export type LineWidths = number | readonly number[];

export interface BreakResult {
  /** Item indices of the chosen breakpoints, ascending; last is the final forced penalty. */
  breakpoints: number[];
  /**
   * Which pass's tolerance produced the result. When even the final pass
   * finds no feasible path, the rescue (artificial-demerits) pass reruns
   * with tolerance opened to INF_BAD and reports the failed pass's number
   * — check `overfull` to detect rescued lines.
   */
  pass: 1 | 2 | 3;
  /** True per line that could not be fit within shrink limits. */
  overfull: boolean[];
  /**
   * The lastLineMinWidth threshold this solution was found under —
   * normally the requested value, LOWER when the rectangle hunt had to
   * descend (no arrangement reached the requested threshold within
   * tolerance, so the breaker retreated to the fullest ending it could
   * afford instead of collapsing to the option-off breaks). layoutLines
   * applies the render floor at this value.
   */
  endingMinWidth?: number;
  /** Total demerits of the chosen path (diagnostics, oracle tests). */
  demerits: number;
}

export interface Line {
  /**
   * Line content is items[start..end), with trailing penalties and the
   * parfillskip glue already trimmed off (`end` equals the breakpoint item
   * except on the last line).
   */
  start: number;
  end: number;
  /** True when a hyphen glyph must be rendered at the end of this line. */
  hyphenated: boolean;
  /** Adjustment ratio the breaker optimized (diagnostics). */
  ratio: number;
  /** CSS font-stretch percent for the whole line; 100 = natural. */
  fontStretch: number;
  /** Per-space width = space.width + glueRatio·(glueRatio ≥ 0 ? stretch : shrink). */
  glueRatio: number;
  /**
   * Ratio applied to the boxes' letterfit tracking flex. Equals glueRatio
   * within [−1, 1]; beyond that it normally SATURATES at ±1 — tracking is a
   * hard budget (Bringhurst's ±3%), while spaces stretch on past their
   * nominal flexibility (they just cost badness). The sole exception is an
   * otherwise-overfull single painted token with protrusion disabled: it may
   * close to −2 so fixed halo padding stays inside the measure. glueRatio is
   * recomputed over the glue-only pool for ordinary saturated lines.
   * Fil (paragraph-ending) lines keep natural letterfit (0 for a ragged
   * ending, and for a lastLineFit-colored one whether looser or tighter)
   * with two exceptions: a lastLineMinWidth floor recruits letterfit
   * stretch toward its threshold, and an over-long ending (wider than the
   * measure at natural width) equals glueRatio — the breaker priced that
   * shrink against the pooled flex, tracking included.
   */
  trackRatio: number;
  /** Px the first glyph protrudes into the line-START margin (left in
   * LTR, right in RTL). */
  leftHang: number;
  /** Px the last glyph (or hyphen) protrudes past the line-END edge
   * (right in LTR, left in RTL). */
  rightHang: number;
  overfull: boolean;
  /**
   * Px by which the rendered line exceeds its target width (0 for normal
   * lines; positive for overfull lines whose glue hit the shrink limit).
   * Renderers can use it to keep overfull lines from re-wrapping.
   */
  overflowPx: number;
  /** Target width this line was set to. */
  width: number;
}

export function lineWidthAt(widths: LineWidths, line: number): number {
  if (typeof widths === "number") return widths;
  return widths[Math.min(line, widths.length - 1)] ?? 0;
}

/**
 * The text a context-free `text-transform` renders for `text` — the ONE case
 * mapping shared by the item model's glyph-identity lookups and the
 * measurer's length checks, so the two sides can never disagree about which
 * glyph a source character became.
 *
 * `lang` is the run's content language, which engines case-map by: under
 * "tr" `i` uppercases to `İ`, under "el" uppercase drops the tonos, and
 * under "lt" lowercase can add a dot, which changes the length. Without it,
 * or when the JavaScript engine rejects it as a locale, the default mapping
 * applies, as it does in the browser for a language with no rules of its
 * own. It answers which protrusion-table entry to look under and whether a
 * mapping changes length, never what the engine draws: widths always come
 * from a probe carrying the real property and language. Values other than
 * the two supported mappings pass text through unchanged.
 */
export function caseTransformedText(
  text: string,
  transform: string | undefined,
  lang?: string | null,
): string {
  if (transform !== "uppercase" && transform !== "lowercase") return text;
  if (lang) {
    // Chromium case-maps lang="tr_TR" as Turkish (WebKit does not), but Intl
    // rejects the underscore outright; following Chromium costs at most a
    // protrusion lookup in WebKit, since widths come from the probe.
    const locale = lang.replace(/_/g, "-");
    try {
      return transform === "uppercase"
        ? text.toLocaleUpperCase(locale)
        : text.toLocaleLowerCase(locale);
    } catch {
      // Not a well-formed language tag (RangeError): the default mapping.
    }
  }
  return transform === "uppercase" ? text.toUpperCase() : text.toLowerCase();
}
