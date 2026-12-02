export default `
      <p>A browser normally breaks justified text one line at a time. It
      fills the available measure, commits to a break, and stretches the
      spaces that remain. This is fast and predictable, but a stubborn token
      such as <code>getBoundingClientRect()</code> can be sent intact to the
      next line, leaving the preceding gaps to absorb the difference. In a
      narrow column, those gaps become the first thing the eye sees.</p>
      <pre><code>import { justify } from "justif";
import { hyphenateEnUS } from "justif/hyphenate/en-us";

const controller = justify(document.querySelectorAll("article p"), {
  hyphenate: hyphenateEnUS,
});

await controller.ready;</code></pre>
      <p><code>justify()</code> treats the paragraph as one problem. The
      Knuth–Plass algorithm compares feasible sets of breaks and chooses the
      sequence with the most even fit. The call above supplies
      <code>{ hyphenate: hyphenateEnUS }</code>, adding useful candidates;
      hanging punctuation cleans the edge; restrained spacing, tracking,
      and font-width adjustments refine each line without asking any one
      space to do all the work.</p>
      <p>The enhancement stays inside the elements you select. Links,
      <em>emphasis</em>, and inline <code>code</code> remain ordinary
      content: selectable, searchable, and copyable. The
      <code>&lt;pre&gt;</code> block above is not a paragraph, so it keeps its
      native layout. Resize the column and the controller lays out its
      paragraphs again; after fonts change, <code>controller.refresh()</code>
      repeats measurement, and <code>controller.destroy()</code> restores
      the original content.</p>`;
