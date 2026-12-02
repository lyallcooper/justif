import { expect, test } from "@playwright/test";
import { openFixture } from "./helpers/fixture.js";

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

/**
 * `rescan()`: author CSS is a scan input, and the scan is otherwise read once.
 * Everything here changes styling AFTER enhancement — the case `refresh()`
 * cannot serve, because it re-measures from the cached scan.
 */
test("rescan() picks up author CSS changes and leaves the rest alone", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const text =
      "The extraordinarily complicated development of unquestionably " +
      "international typographical conventions demonstrates considerable " +
      "responsibility, naturally, whenever compositors compare alternatives.";
    const make = (id: string, extra = "") => {
      const p = document.createElement("p");
      p.id = id;
      p.setAttribute(
        "style",
        `width: 260px; text-align: justify; font: 17px Georgia, serif; hyphens: auto;` +
          ` margin: 0 0 1em; ${extra}`,
      );
      p.textContent = text;
      host.append(p);
      return p;
    };
    const subject = make("rescan-subject");
    const bystander = make("rescan-bystander");
    // Declined at scan time: `capitalize` renders by word position, which
    // words measured in isolation cannot reproduce.
    const declined = make("rescan-declined", "text-transform: capitalize;");
    const skips: string[] = [];
    const relayouts: string[] = [];
    const controller = window.__justif.justify([subject, bystander, declined], {
      hyphenate: window.__justif.hyphenateEnUS,
      expansion: false,
      tracking: false,
      onSkip: (p: HTMLElement) => skips.push(p.id),
      onRelayout: (p: HTMLElement) => relayouts.push(p.id),
    } as object);
    await controller.ready;

    const shape = (p: HTMLElement) => ({
      hyphens: p.querySelectorAll(".justif-hyphen").length,
      lines: window.__justifLines(p).lines.length,
      enhanced: p.hasAttribute("data-justif"),
    });
    const before = {
      subject: shape(subject),
      bystander: shape(bystander),
      declined: shape(declined),
      skips: [...skips],
    };

    // (1) A style change with nothing to notice: same key, so no work at all.
    subject.style.color = "darkred";
    const noop = controller.rescan().map((p) => p.id);

    // (2) A scan input, on one paragraph only.
    subject.style.hyphens = "none";
    relayouts.length = 0;
    const rescanned = controller.rescan().map((p) => p.id);
    const afterHyphens = {
      subject: shape(subject),
      bystander: shape(bystander),
      relayouts: [...relayouts],
    };

    // (3) The reason for the decline, removed: a rescan reconsiders it.
    declined.style.textTransform = "none";
    skips.length = 0;
    const retried = controller.rescan([declined]).map((p) => p.id);
    const afterRetry = { declined: shape(declined), skips: [...skips] };

    // (4) Released by hand: stays released, whatever its CSS does next.
    window.__justif.unjustify([bystander]);
    bystander.style.letterSpacing = "0.4px";
    const afterRelease = controller.rescan().map((p) => p.id);

    const managed = controller.managed.map((p) => (p as HTMLElement).id);
    controller.destroy();
    host.replaceChildren();
    return {
      before,
      noop,
      rescanned,
      afterHyphens,
      retried,
      afterRetry,
      afterRelease,
      managed,
    };
  });

  // The fixture has to hyphenate to start with, or nothing below is a signal.
  expect(result.before.subject.hyphens).toBeGreaterThan(0);
  expect(result.before.bystander.hyphens).toBe(result.before.subject.hyphens);
  expect(result.before.declined.enhanced).toBe(false);
  expect(result.before.skips).toEqual(["rescan-declined"]);

  // (1) Nothing the scan reads changed, so nothing was re-read.
  expect(result.noop).toEqual([]);

  // (2) `hyphens: none` now suppresses hyphenation — and only where it was set.
  expect(result.rescanned).toEqual(["rescan-subject"]);
  expect(result.afterHyphens.subject.hyphens).toBe(0);
  expect(result.afterHyphens.subject.enhanced).toBe(true);
  expect(result.afterHyphens.bystander.hyphens).toBe(result.before.bystander.hyphens);
  expect(result.afterHyphens.bystander.lines).toBe(result.before.bystander.lines);
  // Re-enhancing is a relayout, and reported as one — for the subject alone.
  expect(result.afterHyphens.relayouts).toEqual(["rescan-subject"]);

  // (3) The declined paragraph is enhanced now, and not re-reported as skipped.
  expect(result.retried).toEqual(["rescan-declined"]);
  expect(result.afterRetry.declined.enhanced).toBe(true);
  expect(result.afterRetry.skips).toEqual([]);

  // (4) A hand-torn-down paragraph is not re-adopted by a rescan.
  expect(result.afterRelease).toEqual([]);
  expect(result.managed).toEqual(["rescan-subject", "rescan-declined"]);
});

test("managed plus data-justif discriminates justified, idle, and declined", async ({
  page,
}) => {
  // The documented contract: `managed` answers "is the controller still
  // watching this paragraph?", the data-justif attribute answers "is
  // justif's rendering on the page right now?", and a managed paragraph
  // without the attribute is idle — watched, currently native.
  const result = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const text =
      "The extraordinarily complicated development of unquestionably " +
      "international typographical conventions demonstrates considerable " +
      "responsibility, naturally, whenever compositors compare alternatives.";
    const make = (id: string, content: string, extra = "") => {
      const p = document.createElement("p");
      p.id = id;
      p.setAttribute(
        "style",
        `width: 260px; text-align: justify; font: 17px Georgia, serif; margin: 0 0 1em; ${extra}`,
      );
      p.textContent = content;
      host.append(p);
      return p;
    };
    const long = make("state-long", text);
    const short = make("state-short", "A short line.");
    const declined = make("state-declined", text, "text-transform: capitalize;");
    const released = make("state-released", text);
    const controller = window.__justif.justify([long, short, declined, released]);
    await controller.ready;
    const shape = () => ({
      managed: controller.managed.map((el) => el.id),
      justified: [long, short, declined, released]
        .filter((p) => p.hasAttribute("data-justif"))
        .map((p) => p.id),
    });
    const initial = shape();
    window.__justif.unjustify([released]);
    const afterRelease = shape();
    controller.destroy();
    const afterDestroy = shape();
    host.replaceChildren();
    return { initial, afterRelease, afterDestroy };
  });
  // The one-line paragraph is managed yet unjustified — the idle state the
  // two signals together identify; the declined paragraph is neither.
  expect(result.initial).toEqual({
    managed: ["state-long", "state-short", "state-released"],
    justified: ["state-long", "state-released"],
  });
  expect(result.afterRelease).toEqual({
    managed: ["state-long", "state-short"],
    justified: ["state-long"],
  });
  expect(result.afterDestroy).toEqual({ managed: [], justified: [] });
});

/**
 * What a re-read must NOT cost, all of it invisible to the tests above because
 * they never rescan before tearing down:
 *
 * - the author's style attribute, restored byte-for-byte at teardown. Undoing
 *   justif's declarations one property at a time is what preserves the parts a
 *   CSSOM round trip would drop — a fallback declaration pair, a property this
 *   engine does not parse — while still honouring an inline edit the author made
 *   after the enhancement landed;
 * - the `!important` on the text-autosizing opt-out, whose whole purpose is that
 *   no later author rule may move the metrics measurement was taken from;
 * - the `onRelayout` report when a paragraph loses its rendered output.
 */
test("rescan() costs neither the author's style attribute nor its guarantees", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const text =
      "The extraordinarily complicated development of unquestionably " +
      "international typographical conventions demonstrates considerable " +
      "responsibility, naturally, whenever compositors compare alternatives.";
    // A fallback declaration pair and a property no engine parses, both of which
    // a serialize-and-restore round trip loses.
    const ATTRIBUTE =
      "width:260px;text-align:justify;font:17px Georgia, serif;hyphens:auto;" +
      "color:red;color:rgb(1, 2, 3);-moz-osx-font-smoothing:grayscale";
    const make = (id: string) => {
      const p = document.createElement("p");
      p.id = id;
      p.setAttribute("style", ATTRIBUTE);
      p.textContent = text;
      host.append(p);
      return p;
    };
    const subject = make("rescan-attr");
    const untouched = make("rescan-untouched");
    const demoted = make("rescan-demoted");
    const relayouts: string[] = [];
    const controller = window.__justif.justify([subject, untouched, demoted], {
      hyphenate: window.__justif.hyphenateEnUS,
      expansion: false,
      tracking: false,
      onRelayout: (p: HTMLElement) => relayouts.push(p.id),
    } as object);
    await controller.ready;

    // Both spellings: which one an engine accepts differs, and one of them
    // carrying `important` is the guarantee — whichever it is.
    const priorityOf = (p: HTMLElement) =>
      [
        p.style.getPropertyPriority("-webkit-text-size-adjust"),
        p.style.getPropertyPriority("text-size-adjust"),
      ].join("/");
    const before = { priority: priorityOf(subject) };

    // A rescan that finds nothing to do must still leave both intact.
    controller.rescan();
    const afterNoop = { priority: priorityOf(subject) };

    // And one that re-reads: an inline edit the author makes now is honoured,
    // not reverted.
    subject.style.letterSpacing = "0.2px";
    controller.rescan();
    const afterEdit = {
      priority: priorityOf(subject),
      letterSpacing: subject.style.letterSpacing,
      enhanced: subject.hasAttribute("data-justif"),
    };

    // A re-read driven from a STYLESHEET, leaving the attribute alone. This is
    // the case that has to come back byte-for-byte.
    const sheet = document.createElement("style");
    sheet.textContent = "#rescan-untouched { letter-spacing: 0.3px }";
    document.head.append(sheet);
    controller.rescan([untouched]);

    // A paragraph the re-read sends back to native rendering: its output is gone,
    // which is a layout change like any other.
    relayouts.length = 0;
    demoted.style.whiteSpace = "pre";
    controller.rescan([demoted]);
    const afterDemotion = {
      relayouts: [...relayouts],
      enhanced: demoted.hasAttribute("data-justif"),
      segments: demoted.querySelectorAll(".justif-seg").length,
    };

    controller.destroy();
    const restored = {
      untouched: untouched.getAttribute("style"),
      subject: subject.getAttribute("style"),
      demoted: demoted.getAttribute("style"),
    };
    sheet.remove();
    host.replaceChildren();
    return {
      before,
      afterNoop,
      afterEdit,
      afterDemotion,
      restored,
      expected: ATTRIBUTE,
      untouchedRescanned: untouched.hasAttribute("data-justif"),
    };
  });

  // The autosizing opt-out keeps the priority it was written with across both
  // kinds of rescan. Asserted as stability rather than as a literal, because
  // which spelling an engine accepts is its own business — and on the engines
  // that accept one, demoting it is exactly the regression this catches.
  expect(result.afterNoop.priority).toBe(result.before.priority);
  expect(result.afterEdit.priority).toBe(result.before.priority);
  if (result.before.priority !== "/") expect(result.before.priority).toContain("important");
  // The author's later inline edit survived the re-read that noticed it.
  expect(result.afterEdit.letterSpacing).toBe("0.2px");
  expect(result.afterEdit.enhanced).toBe(true);
  // Losing the enhancement is reported.
  expect(result.afterDemotion.enhanced).toBe(false);
  expect(result.afterDemotion.segments).toBe(0);
  expect(result.afterDemotion.relayouts).toEqual(["rescan-demoted"]);
  // Teardown returns the attribute the author wrote, character for character —
  // including the two parts no CSSOM round trip preserves — however many times the
  // paragraph has been re-read in between.
  expect(result.restored.untouched).toBe(result.expected);
  // Where the author DID write to the attribute, their value is what survives:
  // reverting it to reclaim the original text would be the worse trade.
  expect(result.restored.subject).toContain("letter-spacing: 0.2px");
  expect(result.restored.demoted).toContain("white-space: pre");
});

/**
 * A paragraph adopted by a rescan is a full member: the wrap guarantee's measured
 * correction reaches it. The correction parks until the paragraph is known to be
 * near the viewport, so one that nothing observes keeps its provisional safety pad
 * — every line 1.5px short of the measure — for good, and re-parks on every later
 * patch. Read as the corrective margins themselves, which is where an uncorrected
 * paragraph is unmistakable.
 */
test("rescan() gives an adopted paragraph the wrap guarantee", async ({ page }) => {
  const margins = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    const text =
      "The extraordinarily complicated development of unquestionably " +
      "international typographical conventions demonstrates considerable " +
      "responsibility, naturally, whenever compositors compare alternatives.";
    const make = (id: string, extra = "") => {
      const p = document.createElement("p");
      p.id = id;
      p.setAttribute(
        "style",
        `width: 260px; text-align: justify; font: 17px Georgia, serif; margin: 0 0 1em; ${extra}`,
      );
      p.textContent = text;
      host.append(p);
      return p;
    };
    const control = make("wrap-control");
    // Declined at first scan, so it is not among the paragraphs the observers
    // were given.
    const adopted = make("wrap-adopted", "text-transform: capitalize;");
    const controller = window.__justif.justify([control, adopted], {
      hyphenate: window.__justif.hyphenateEnUS,
      expansion: false,
      tracking: false,
    });
    await controller.ready;
    // Let the viewport observers report first: adopting DURING the initial flush
    // is the easy case, since the synchronous seed still covers what is on screen.
    await new Promise((resolve) => setTimeout(resolve, 400));

    adopted.style.textTransform = "none";
    controller.rescan([adopted]);
    await new Promise((resolve) => setTimeout(resolve, 800));

    const corrections = (p: HTMLElement) =>
      [...p.querySelectorAll<HTMLElement>(".justif-seg")]
        .map((seg) => +parseFloat(getComputedStyle(seg).marginInlineEnd || "0").toFixed(2))
        .filter((margin) => margin !== 0);
    const out = { control: corrections(control), adopted: corrections(adopted) };
    controller.destroy();
    host.replaceChildren();
    return out;
  });

  // Identical text at an identical measure, so identical corrections. Uncorrected,
  // the adopted paragraph carries -1.5px pads its control does not have.
  expect(margins.control.length).toBeGreaterThan(0);
  expect(margins.adopted).toEqual(margins.control);
});

/**
 * A rescan of ONE paragraph must not cost the others their font convergence: the
 * controller's probes describe everything it holds, so a face arriving later
 * still re-measures the paragraphs waiting for it. Replacing the probe set with
 * the rescanned subset left them on their fallback line breaks for good.
 */
test("rescan() keeps font convergence for the paragraphs it did not read", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const FACE = "JunicodeAfterRescan";
    const host = document.getElementById("host")!;
    const make = (id: string, family: string) => {
      const p = document.createElement("p");
      p.id = id;
      p.style.cssText = `font-family:${family};text-align:justify;width:300px;margin:0 0 1em`;
      p.textContent =
        "them the that this then they there their theme thence thermal took time " +
        "these those through thought thorough threshold therefore thereafter";
      host.append(p);
      return p;
    };
    // The face is absent, so this first justifies in the fallback.
    const waiting = make("probe-waiting", `"${FACE}", monospace`);
    const other = make("probe-other", "Georgia, serif");
    const lines = (p: HTMLElement) =>
      [...p.querySelectorAll<HTMLElement>(".justif-seg")].map((s) =>
        (s.textContent ?? "").trim(),
      );

    const controller = window.__justif.justify([waiting, other], { hyphenate: undefined });
    await controller.ready;
    const beforeLoad = lines(waiting);

    // A rescan driven by the OTHER paragraph entirely.
    other.style.letterSpacing = "0.3px";
    const rescanned = controller.rescan().map((p) => p.id);

    const face = new FontFace(FACE, 'url("/demo/fonts/Junicode-Roman.ttf")');
    document.fonts.add(face);
    await face.load();
    await new Promise((resolve) => setTimeout(resolve, 600));
    const afterLoad = lines(waiting);
    controller.destroy();
    host.replaceChildren();
    return { rescanned, beforeLoad, afterLoad };
  });

  expect(result.rescanned).toEqual(["probe-other"]);
  expect(result.beforeLoad.length).toBeGreaterThan(2);
  // The waiting paragraph re-measured on the real face, despite never being the
  // subject of the rescan.
  expect(result.afterLoad).not.toEqual(result.beforeLoad);
});
