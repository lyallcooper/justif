// L. Masinter, IETF RFC 2324, “Hyper Text Coffee Pot Control Protocol”
// (1998). The excerpts are identified in the sample label; quotation
// marks and inline code are presentational markup.
export default `
      <p>“There is coffee all over the world. Increasingly, in a world in
      which computing is ubiquitous, the computists want to make coffee.
      Coffee brewing is an art, but the distributed intelligence of the
      web-connected world transcends art. Thus, there is a strong, dark, rich
      requirement for a protocol designed espressoly for the brewing of
      coffee. Coffee is brewed using coffee pots. Networked coffee pots
      require a control protocol if they are to be controlled.”</p>
      <p>Increasingly, home and consumer devices are being connected to the
      Internet. Early networking experiments demonstrated vending devices
      connected to the Internet for status monitoring
      [<span class="smcp">coke</span>]. One of the first remotely
      <em>operated</em> machine to be hooked up to the Internet, the Internet
      Toaster, (controlled via <span class="smcp">snmp</span>) was debuted in
      1990 [<span class="smcp">rfc</span>2235].</p>
      <p>The demand for ubiquitous appliance connectivity that is causing
      the consumption of the <span class="smcp">ipv4</span> address space.
      Consumers want remote control of devices such as coffee pots so that
      they may wake up to freshly brewed coffee, or cause coffee to be
      prepared at a precise time after the completion of dinner
      preparations.</p>
      <p>This document specifies a Hyper Text Coffee Pot Control Protocol
      (<span class="smcp">htcpcp</span>), which permits the full request and
      responses necessary to control all devices capable of making the
      popular caffeinated hot beverages.</p>
      <p><span class="smcp">http</span> 1.1
      ([<span class="smcp">rfc</span>2068]) permits the transfer of web
      objects from origin servers to clients. The web is world-wide.
      <span class="smcp">htcpcp</span> is based on
      <span class="smcp">http</span>. This is because
      <span class="smcp">http</span> is everywhere. It could not be so
      pervasive without being good. Therefore, <span class="smcp">http</span>
      is good. If you want good coffee, <span class="smcp">htcpcp</span>
      needs to be good. To make <span class="smcp">htcpcp</span> good, it is
      good to base <span class="smcp">htcpcp</span> on
      <span class="smcp">http</span>.</p>
      <p>The <span class="smcp">htcpcp</span> protocol is built on top of
      <span class="smcp">http</span>, with the addition of a few new methods,
      header fields and return codes. All <span class="smcp">htcpcp</span>
      servers should be referred to with the “<code>coffee:</code>”
      <span class="smcp">uri</span> scheme (Section 4).</p>
      <p>Any attempt to brew coffee with a teapot should result in the error
      code “<code>418 I’m a teapot</code>”. The resulting entity body
      <span class="smcp">may</span> be short and stout.</p>`;
