export default `
      <p class="has-float-card"><span class="float-card float-card-start"><span class="float-card-label">Width</span><span class="float-card-value">5½</span><span class="float-card-note">ems wide</span></span><span class="object-chip">ATOMIC</span> A leading float can share a
      paragraph with other rich inline content. This folio is a nested,
      bordered element; beside it, Euler’s identity
      <math aria-label="e to the i pi plus one equals zero"><mrow><msup><mi>e</mi><mrow><mi>i</mi><mi>π</mi></mrow></msup><mo>+</mo><mn>1</mn><mo>=</mo><mn>0</mn></mrow></math>
      remains one rigid object. Justif narrows only the lines overlapping the
      float, chooses breaks around the equation, then opens the paragraph to
      its full measure below.</p>
      <p class="has-float-card"><span class="float-card float-card-end"><span class="float-card-label">Direction</span><span class="float-card-value">↤</span><span class="float-card-note">inline end, not a physical side</span></span>The second card uses the logical
      opposite edge and a different height. A longer formula such as
      <math aria-label="x equals negative b plus or minus the square root of b squared minus four a c, over two a"><mrow><mi>x</mi><mo>=</mo><mfrac><mrow><mo>−</mo><mi>b</mi><mo>±</mo><msqrt><mrow><msup><mi>b</mi><mn>2</mn></msup><mo>−</mo><mn>4</mn><mi>a</mi><mi>c</mi></mrow></msqrt></mrow><mrow><mn>2</mn><mi>a</mi></mrow></mfrac></mrow></math>
      moves whole instead of wrapping through its fraction. Resize the
      column and both the intrusion geometry and the surrounding line breaks
      are calculated again.</p>
      <p><span class="object-chip">INLINE-BLOCK</span> Ordinary styled labels
      follow the same atomic model. Their padding, border, tracking, and
      internal white space remain untouched while links, <em>emphasis</em>,
      <code>inline code</code>, hyphenation, and hanging punctuation continue
      to participate in the surrounding paragraph: “everything keeps its own
      job.”</p>`;
