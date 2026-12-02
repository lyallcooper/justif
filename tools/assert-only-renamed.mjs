/**
 * The check tools/lower-dist.mjs runs on the drop-in bundle after terser has
 * renamed its bindings: that the renaming changed nothing else.
 */
import { parseSync, traverse } from "@babel/core";

// Positions, comments and printing details (raw spellings, parentheses,
// whether a property is written shorthand) are not behaviour.
const IGNORED = new Set([
  ...["start", "end", "loc", "range", "extra", "shorthand"],
  ...["comments", "leadingComments", "trailingComments", "innerComments"],
]);

/** @param {string} code */
function parse(code) {
  const ast = parseSync(code, { configFile: false, babelrc: false, sourceType: "module" });
  if (ast === null) throw new Error("Babel returned no syntax tree");
  return ast;
}

/**
 * Each variable reference or declaration in `ast`, mapped to the binding it
 * names, or to null for a free name (a global).
 * @param {import("@babel/core").types.File} ast
 */
function bindingsOf(ast) {
  /** @type {Map<object, object | null>} */
  const bindings = new Map();
  traverse(ast, {
    Identifier(path) {
      const referenced = path.isReferencedIdentifier();
      const declared = path.isBindingIdentifier();
      // The name a module exports something as is its interface, not a
      // binding, though Babel reports it as one.
      if ((!referenced && !declared) || path.key === "exported") return;
      // A declaration's own name lives in the scope around it, not in the
      // body that `path.scope` points to here.
      const parent = path.parentPath;
      const outer =
        path.key === "id" &&
        parent !== null &&
        (parent.isFunctionDeclaration() || parent.isClassDeclaration());
      const scope = (outer ? parent.scope.parent : undefined) ?? path.scope;
      bindings.set(path.node, scope.getBinding(path.node.name) ?? null);
    },
  });
  return bindings;
}

/**
 * Throws unless `after` is `before` with nothing changed but the names of its
 * bindings: the same syntax tree node for node, every literal, property name,
 * label and quoted key as it was, each binding of `before` renamed to exactly
 * one binding of `after` and back, and every free name (a global such as
 * `document`) spelled as before. A renaming that captured a reference, or any
 * rewrite beyond renaming, fails here instead of shipping.
 *
 * @param {string} before
 * @param {string} after
 */
export function assertOnlyRenamed(before, after) {
  const astBefore = parse(before);
  const astAfter = parse(after);
  const bindingsBefore = bindingsOf(astBefore);
  const bindingsAfter = bindingsOf(astAfter);
  const renamedTo = new Map();
  const renamedFrom = new Map();
  /**
   * @param {string} what
   * @param {any} [node]
   * @returns {never}
   */
  const fail = (what, node) => {
    const at = node?.loc ? ` (line ${node.loc.start.line}, column ${node.loc.start.column})` : "";
    throw new Error(`more than names changed: ${what}${at}`);
  };
  // The trees are compared as plain data, field by field, whatever the node.
  /** @type {[any, any][]} */
  const pending = [[astBefore.program, astAfter.program]];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [x, y] = next;
    if (x === y) continue;
    if (x === null || y === null || typeof x !== "object" || typeof y !== "object") {
      if (!Object.is(x, y)) fail(`${JSON.stringify(x)} became ${JSON.stringify(y)}`);
      continue;
    }
    if (Array.isArray(x) || Array.isArray(y)) {
      if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length) {
        fail("a list of nodes changed length");
      }
      for (let i = 0; i < x.length; i++) pending.push([x[i], y[i]]);
      continue;
    }
    if (x.type !== y.type) fail(`${x.type} became ${y.type}`, x);
    if (x.type === "TaggedTemplateExpression") {
      // A tag reads the raw text, which the cooked comparison below ignores.
      x.quasi.quasis.forEach((/** @type {any} */ quasi, /** @type {number} */ i) => {
        if (quasi.value.raw !== y.quasi.quasis[i]?.value.raw) fail("tagged template text", quasi);
      });
    }
    if (x.type === "TemplateElement") {
      // Untagged, only the cooked string is observable: an escaped `\n` and
      // a literal line break are the same text.
      if (x.value.cooked !== y.value.cooked || x.tail !== y.tail) fail("template text", x);
      continue;
    }
    if (x.type === "Identifier") {
      const bx = bindingsBefore.get(x);
      const by = bindingsAfter.get(y);
      if (bx === undefined || by === undefined || bx === null || by === null) {
        // A property name, label or free name: never renamed.
        if (bx !== by || x.name !== y.name) fail(`${x.name} became ${y.name}`, x);
      } else if ((renamedTo.get(bx) ?? by) !== by || (renamedFrom.get(by) ?? bx) !== bx) {
        fail(`${x.name} and ${y.name} do not name the same binding`, x);
      } else {
        renamedTo.set(bx, by);
        renamedFrom.set(by, bx);
      }
      continue;
    }
    for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) {
      if (!IGNORED.has(key)) pending.push([x[key] ?? null, y[key] ?? null]);
    }
  }
}
