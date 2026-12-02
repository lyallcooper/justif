import { expect, type Page, test } from "@playwright/test";

/**
 * A paragraph's life with a controller: who owns it, what survives a
 * transition between rendered and native layout, and what teardown gives back.
 *
 * The fixture globals (`window.__justif`, `window.__justifLines`) are typed
 * where the fixtures are documented, in justif.spec.ts.
 */

async function openFixture(page: Page): Promise<void> {
  await page.goto("/test-e2e/fixture.html");
  await page.waitForFunction(() => window.__ready === true);
}

test.beforeEach(async ({ page }) => {
  await openFixture(page);
});

test("a second controller leaves a paragraph another holds in native one-line layout alone", async ({
  page,
}) => {
  const r = await page.evaluate(async () => {
    const host = document.getElementById("host")!;
    host.replaceChildren();
    const p = document.createElement("p");
    // One line at this measure, opening on a mark that hangs: the owner sets it
    // natively, with the hang written as an inline `text-indent`.
    p.textContent = "“Short enough for one line.”";
    host.append(p);
    const { justify } = window.__justif;
    const a = justify(p, { hangingPunctuation: "first-line-and-line-ends" });
    await a.ready;
    const afterA = {
      indent: p.style.textIndent,
      managed: a.managed.length,
      enhanced: p.hasAttribute("data-justif"),
    };
    const b = justify(p, { hangingPunctuation: "first-line-and-line-ends" });
    await b.ready;
    const afterB = {
      indent: p.style.textIndent,
      aManaged: a.managed.length,
      bManaged: b.managed.length,
    };
    b.destroy();
    const afterBDestroyed = { indent: p.style.textIndent, aManaged: a.managed.length };
    a.destroy();
    return { afterA, afterB, afterBDestroyed, finalStyle: p.getAttribute("style") };
  });
  // The premise: a native one-line paragraph carrying a hang.
  expect(r.afterA.enhanced).toBe(false);
  expect(r.afterA.managed).toBe(1);
  expect(r.afterA.indent).toMatch(/^-\d/);
  // The second controller neither compounds the hang nor takes the paragraph.
  expect(r.afterB.indent).toBe(r.afterA.indent);
  expect(r.afterB.aManaged).toBe(1);
  expect(r.afterB.bManaged).toBe(0);
  // Tearing the bystander down changes nothing; tearing the owner down gives
  // the author's paragraph back with no hang left behind.
  expect(r.afterBDestroyed).toEqual({ indent: r.afterA.indent, aManaged: 1 });
  expect(r.finalStyle).toBeNull();
});
