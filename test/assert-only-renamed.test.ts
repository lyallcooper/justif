import { transform } from "esbuild";
import { minify } from "terser";
import { describe, expect, it } from "vitest";
import { assertOnlyRenamed } from "../tools/assert-only-renamed.mjs";

/** The build's renaming pass, as tools/lower-dist.mjs runs it on auto.js. */
async function rename(code: string): Promise<string> {
  const minified = await transform(code, {
    format: "esm",
    loader: "js",
    charset: "utf8",
    minify: true,
  });
  const renamed = await minify(minified.code, {
    module: true,
    ecma: 2020,
    compress: false,
    mangle: { toplevel: true },
    format: { ascii_only: false, comments: "some", keep_quoted_props: true },
  });
  assertOnlyRenamed(minified.code, renamed.code!);
  return renamed.code!;
}

describe("assertOnlyRenamed", () => {
  it("accepts terser's renaming of esbuild's output", async () => {
    // A function whose body declares a local that terser may give the
    // function's own name, a shadowed binding, a free global, shorthand
    // properties, a quoted key and an untagged template with a line break.
    const renamed = await rename(`
      const table = { "ȷ": "j", plain: 1 };
      export function lookup(word, depth) {
        const found = table[word];
        if (found !== undefined) return { found, depth };
        for (const word of ["a", "b"]) document.title = \`\${word}
\${depth}\`;
        return lookup(word.slice(1), depth + 1);
      }
    `);
    expect(renamed).toContain('"ȷ":');
  });

  it("accepts the same tree under different binding names", () => {
    expect(() =>
      assertOnlyRenamed(
        "let a=1;function f(b){return a+b}export{f};",
        "let x=1;function y(z){return x+z}export{y as f};",
      ),
    ).not.toThrow();
  });

  it("rejects a renaming that captures a reference", () => {
    expect(() =>
      assertOnlyRenamed(
        "let a=1;export function f(b){return a+b}",
        "let a=1;export function f(a){return a+a}",
      ),
    ).toThrow(/do not name the same binding/);
  });

  it("rejects one binding split into two", () => {
    expect(() =>
      assertOnlyRenamed(
        "export function f(a){return a+a}",
        "export function f(a){let b=a;return a+b}",
      ),
    ).toThrow(/more than names changed/);
    expect(() =>
      assertOnlyRenamed("export function f(a,b){return a+b}", "export function f(a,b){return a+a}"),
    ).toThrow(/do not name the same binding/);
  });

  it("rejects a renamed global, property, label or export", () => {
    expect(() => assertOnlyRenamed("let a=1;export{a}", "let a=1;export{a as b}")).toThrow(
      /a became b/,
    );
    expect(() => assertOnlyRenamed("document.title=1", "doc.title=1")).toThrow(
      /document became doc/,
    );
    expect(() => assertOnlyRenamed("let a={};a.foo=1", "let a={};a.bar=1")).toThrow(
      /foo became bar/,
    );
    expect(() => assertOnlyRenamed("x:for(;;)break x", "y:for(;;)break y")).toThrow(/x became y/);
  });

  it("rejects a quoted key written as an identifier", () => {
    expect(() => assertOnlyRenamed('let a={"ȷ":1}', "let a={ȷ:1}")).toThrow(
      /StringLiteral became Identifier/,
    );
  });

  it("rejects changed literals and rewritten syntax", () => {
    expect(() => assertOnlyRenamed('f("a")', 'f("b")')).toThrow(/"a" became "b"/);
    expect(() => assertOnlyRenamed("f(0.1+0.2)", "f(0.3)")).toThrow(
      /BinaryExpression became NumericLiteral/,
    );
    expect(() => assertOnlyRenamed("if(a)b()", "a&&b()")).toThrow(
      /IfStatement became ExpressionStatement/,
    );
    expect(() => assertOnlyRenamed("a.b", 'a["b"]')).toThrow(/more than names changed/);
  });

  it("compares untagged templates by their cooked text, tagged ones by their raw text", () => {
    expect(() => assertOnlyRenamed("f(`a\\nb`)", "f(`a\nb`)")).not.toThrow();
    expect(() => assertOnlyRenamed("String.raw`a\\nb`", "String.raw`a\nb`")).toThrow(
      /tagged template text/,
    );
  });

  it("ignores printing differences that are not behaviour", () => {
    expect(() => assertOnlyRenamed("f(1e3,'a',(b))", 'f(1000,"a",b)')).not.toThrow();
  });
});
