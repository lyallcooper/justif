// Sample texts. "tale": smart quotes, quote-opening paragraphs (left
// protrusion). "tech": inline <code> in another font inside justified
// lines, plus a <pre> block that justif leaves untouched. "showcase":
// logical start/end floats, native MathML, and inline-block boxes in the
// same paragraphs. "specimen": a floated drop cap, small caps, soft
// hyphens, no-break spaces, dashes, mixed inline markup.
// "aliceExcerpt": a punctuation-rich passage that makes the spacing
// comparison especially visible at the default measure. "alice":
// Carroll's chapters I–VI complete (~13,400 words, ~300 paragraphs;
// Project Gutenberg #11, public domain) — a long-document performance
// stress test. "longParagraph" is a naturally long, 4,401-word paragraph
// from Ulysses that stresses one large line-breaking problem. Verse (the
// crocodile poem, Father William) keeps its authored <br> line structure
// while justif optimizes each forced-line segment.
//
// Each text is its own module, fetched only when it is shown, so a visit
// downloads the one sample it displays rather than all of them. The
// specifiers are literal so the deploy build can check every file exists.
const LOADERS = {
  tale: () => import("../samples/tale.js"),
  tech: () => import("../samples/tech.js"),
  showcase: () => import("../samples/showcase.js"),
  specimen: () => import("../samples/specimen.js"),
  rtl: () => import("../samples/rtl.js"),
  soseki: () => import("../samples/soseki.js"),
  frankenstein: () => import("../samples/frankenstein.js"),
  rfc2324: () => import("../samples/rfc2324.js"),
  longParagraph: () => import("../samples/longParagraph.js"),
  aliceExcerpt: () => import("../samples/aliceExcerpt.js"),
  alice: () => import("../samples/alice.js"),
};

export function hasSample(key) {
  return Object.prototype.hasOwnProperty.call(LOADERS, key);
}

/** The sample's markup. A failed load rejects for good: browsers keep a
 * module whose fetch failed in their module map, so importing it again
 * fails the same way until the page is reloaded. */
export function loadSample(key) {
  if (!hasSample(key)) return Promise.reject(new Error(`No sample named ${JSON.stringify(key)}`));
  return LOADERS[key]().then((module) => module.default);
}
