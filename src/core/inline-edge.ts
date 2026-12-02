/**
 * The one form ItemBuilder reads inline boundaries in.
 *
 * `RunText` still accepts the boundary fields it carried before `startEdge`
 * and `endEdge` existed. They are translated here, once, at `buildItems`'
 * entry, so nothing past this point has to know they exist. Internal callers
 * that build `EdgePiece`s directly go to `buildItemsFromPieces` instead, and
 * never load this module.
 */

import { textMakesBox } from "./text-scan.js";
import type { InlineEdge, RunText } from "./types.js";

/** The deprecated `RunText` fields `normalizeRunTexts` translates. */
type LegacyEdgeField =
  | "paintedBox"
  | "paintedStart"
  | "paintedEnd"
  | "boxStartProtrusionPx"
  | "boxEndProtrusionPx"
  | "padStartPx"
  | "padEndPx";

type WithoutLegacyEdge = { readonly [K in LegacyEdgeField]?: never };

/**
 * A `RunText` as ItemBuilder consumes it. The deprecated fields are typed
 * out rather than merely omitted, so a `RunText` that might carry one is not
 * an `EdgePiece` until `normalizeRunTexts` has made it one.
 */
export interface EdgePiece extends Omit<RunText, LegacyEdgeField>, WithoutLegacyEdge {
  /**
   * Character protrusion every box of this piece forgoes, per side (the
   * deprecated `paintedBox` and its side-specific forms). Unlike an edge, this
   * applies to the piece's internal boxes as well, so it cannot be written as
   * one.
   */
  suppressProtrusion?: { start: boolean; end: boolean };
}

function hasLegacyEdge(piece: RunText): boolean {
  return (
    piece.paintedBox !== undefined ||
    piece.paintedStart !== undefined ||
    piece.paintedEnd !== undefined ||
    piece.boxStartProtrusionPx !== undefined ||
    piece.boxEndProtrusionPx !== undefined ||
    piece.padStartPx !== undefined ||
    piece.padEndPx !== undefined
  );
}

/**
 * The pieces with every deprecated boundary field folded into `startEdge`,
 * `endEdge` or `suppressProtrusion`. Input without any is returned as is.
 *
 * Opening fields could be spread over several pieces (a whitespace-only piece
 * carrying an ancestor's padding, then the descendant's painted inset), and a
 * painted opening hung by the larger of its own inset and ALL the padding
 * pending in front of the box. So the opening side is gathered up to the next
 * piece that produces a box and written there as one edge. A closing field
 * applied to the last box at the end of its own piece, which is exactly what
 * an `endEdge` on the same piece does, so that side translates piece by piece.
 * Where a piece has both forms for a side, its edge wins, as it always did.
 */
export function normalizeRunTexts(texts: readonly RunText[]): readonly EdgePiece[] {
  // Every deprecated field was just found undefined, which is all EdgePiece
  // asks of them.
  if (!texts.some(hasLegacyEdge)) return texts as readonly EdgePiece[];
  const out: EdgePiece[] = [];
  let pad = 0;
  let protrusion = 0;
  let fixed = false;
  let explicit = false;
  for (const piece of texts) {
    const {
      paintedBox,
      paintedStart,
      paintedEnd,
      boxStartProtrusionPx,
      boxEndProtrusionPx,
      padStartPx,
      padEndPx,
      startEdge,
      endEdge,
      ...rest
    } = piece;
    if (startEdge !== undefined) {
      pad += startEdge.advancePx ?? 0;
      if (startEdge.protrusionPx !== undefined) {
        fixed = explicit = true;
        protrusion += startEdge.protrusionPx;
      }
    } else {
      pad += padStartPx ?? 0;
      if (boxStartProtrusionPx !== undefined) {
        fixed = true;
        protrusion += boxStartProtrusionPx;
      }
    }
    const normalized: EdgePiece = { ...rest };
    if (piece.atomic !== undefined || textMakesBox(piece.text)) {
      // An inset only bounded the glyph's own protrusion; an explicit edge
      // says exactly how far it hangs.
      if (fixed) {
        normalized.startEdge = {
          advancePx: pad,
          protrusionPx: explicit ? protrusion : Math.max(protrusion, pad),
        };
      } else if (pad !== 0) normalized.startEdge = { advancePx: pad };
      pad = protrusion = 0;
      fixed = explicit = false;
    }
    const end = endEdge ?? legacyEnd(boxEndProtrusionPx, padEndPx);
    if (end !== undefined) normalized.endEdge = end;
    if (paintedBox === true || paintedStart === true || paintedEnd === true) {
      normalized.suppressProtrusion = {
        start: paintedBox === true || paintedStart === true,
        end: paintedBox === true || paintedEnd === true,
      };
    }
    out.push(normalized);
  }
  return out;
}

/** The closing edge the deprecated `boxEndProtrusionPx`/`padEndPx` pair
 * describe: a painted inset hangs by at least the padding beside it. */
function legacyEnd(hang: number | undefined, pad: number | undefined): InlineEdge | undefined {
  if (hang !== undefined) {
    const edge: InlineEdge = { protrusionPx: Math.max(hang, pad ?? 0) };
    if (pad !== undefined) edge.advancePx = pad;
    return edge;
  }
  return pad === undefined ? undefined : { advancePx: pad };
}
