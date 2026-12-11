/**
 * Turns the instance fields esbuild lowers for classes with decorated members back into `this.name = value`
 * assignments V8 can count, without changing what they do.
 *
 * A class with a decorated member (`@property`, `@replicated() accessor`, `@Entity.host`) has every field lowered to
 * `__publicField(this, "name", value)`. V8 sizes a new object's in-object property area from the `this.name = ...`
 * assignments its parser counts in the constructors, and it cannot see through the helper call, so such an instance
 * started with no in-object room; the helper's keyed stores then switched any object with more than about a dozen
 * fields to dictionary (hash-table) mode, making every property access on it a lookup.
 *
 * esbuild's helper is `key in obj ? Object.defineProperty(obj, key, <data descriptor>) : obj[key] = value`, and each
 * call becomes the same thing written out with a named store:
 *
 * ```js
 * __publicField(this, "speed", 5)  ->  (__vastField = ( 5), "speed" in this ? __publicField(this, "speed", __vastField) : this.speed = __vastField)
 * __publicField(this, "target")    ->  ("target" in this ? __publicField(this, "target") : this.target = void 0)
 * ```
 *
 * The value is still evaluated first, a name that already resolves on the object (an inherited accessor, a field a
 * base class set) still goes through `Object.defineProperty`, and a new one is the same plain assignment the helper
 * made, so the semantics are esbuild's define semantics exactly; only the store is now one V8 counts and caches.
 * `__vastField` is a `var` declared in the enclosing function, so nested constructions cannot share it. The rewrite
 * keeps every line where it was, so source maps stay line-accurate. It runs only on output that declares esbuild's
 * helpers in exactly the form above, and leaves anything else alone.
 *
 * Used by every path that lowers decorators: `vastDecorators` (Vite client, editor, vitest), the server bundle
 * (`apps/server/build.mjs`) and the loader hook for tsx (`@radianengine/build/register`).
 */

/** esbuild's field helper, as emitted: the rewrite is exact only against this definition. */
const PUBLIC_FIELD_HELPER = 'var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);';

/** The helper `__publicField` calls, as emitted. */
const DEF_NORMAL_PROP_HELPER = "var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;";

/** The helper `__defNormalProp` calls, as emitted. */
const DEF_PROP_HELPER = "var __defProp = Object.defineProperty;";

/** The per-function temporary that keeps the value evaluated before the `in` test. */
const TEMP = "__vastField";

/** Present in rewritten output, so a second pass (two hooks on one module) leaves it alone. */
const REWRITTEN = ` in this ? __publicField(this, `;

/** Property names written as `this.name` (anything else keeps the helper call). */
const IDENTIFIER_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * Parses JavaScript to an ESTree program whose nodes carry UTF-16 `start` / `end` offsets (rolldown's `parseAst`).
 * @typedef {(code: string) => any} FieldParser
 */

/** The parser, loaded on first use so importing `@radianengine/build` never loads it. */
let parser = null;

/**
 * Loads the parser {@link inlineLoweredFieldsWith} needs (rolldown's, which Vite already depends on).
 * @returns {Promise<FieldParser>}
 */
export async function loadFieldParser() {
  parser ??= (await import("rolldown/parseAst")).parseAst;
  return parser;
}

/**
 * Whether `code` may hold lowered instance fields this module rewrites: esbuild's helpers in their known form, at
 * least one `__publicField(this, ...)` call, and no earlier rewrite.
 * @param {string} code
 * @returns {boolean}
 */
export function hasLoweredFields(code) {
  return LOWERED_CALL.test(code) && !code.includes(REWRITTEN) && declares(code, "__publicField", PUBLIC_FIELD_HELPER) && declares(code, "__defNormalProp", DEF_NORMAL_PROP_HELPER) && declares(code, "__defProp", DEF_PROP_HELPER);
}

/** A lowered instance field call, in esbuild's spaced or whitespace-minified (tsx) output. */
const LOWERED_CALL = /__publicField\(this,/;

/**
 * Whether `code`'s first declaration of `name` is `expected`, ignoring whitespace (tsx minifies it away).
 * @param {string} code
 * @param {string} name
 * @param {string} expected
 * @returns {boolean}
 */
function declares(code, name, expected) {
  const match = new RegExp(`var\\s+${name.replaceAll("$", "\\$")}\\s*=[^;]*;`).exec(code);
  return match !== null && match[0].replace(/\s+/g, "") === expected.replace(/\s+/g, "");
}

/**
 * Rewrites esbuild's lowered instance fields in `code` (esbuild output: a transformed module or a bundle) to named
 * stores, as described on this module.
 * @param {string} code JavaScript as esbuild emitted it.
 * @returns {Promise<{ code: string, fields: number } | null>} The rewritten code and how many fields changed, or null
 * when there was nothing to rewrite.
 */
export async function inlineLoweredFields(code) {
  return hasLoweredFields(code) ? inlineLoweredFieldsWith(code, await loadFieldParser()) : null;
}

/**
 * {@link inlineLoweredFields} with the parser given, for synchronous callers (the tsx loader hook).
 * @param {string} code JavaScript as esbuild emitted it.
 * @param {FieldParser} parse From {@link loadFieldParser}.
 * @returns {{ code: string, fields: number } | null}
 */
export function inlineLoweredFieldsWith(code, parse) {
  if (!hasLoweredFields(code))
    return null;

  let program;
  try {
    program = parse(code);
  } catch {
    // Not a module this parser reads (esbuild's output always is): left as it was, which behaves the same.
    return null;
  }

  /** @type {Array<{ start: number, end: number, text: string }>} */
  const edits = [];
  /** @type {Set<object>} Function bodies that need the temporary declared. */
  const needsTemp = new Set();
  let fields = 0;

  /**
   * @param {any} node
   * @param {any} body The block body of the nearest enclosing function, or null outside one (or in an arrow with an
   * expression body, which cannot declare the temporary).
   */
  const visit = (node, body) => {
    if (node === null || typeof node !== "object")
      return;

    if (Array.isArray(node)) {
      for (const child of node)
        visit(child, body);
      return;
    }

    if (typeof node.type !== "string")
      return;

    if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression")
      body = node.body?.type === "BlockStatement" ? node.body : null;
    else if (node.type === "StaticBlock" || node.type === "PropertyDefinition")
      body = null;

    if (node.type === "CallExpression" && body !== null) {
      const rewritten = rewriteCall(code, node);
      if (rewritten !== null) {
        edits.push(...rewritten.edits);
        fields++;
        if (rewritten.value === null)
          return;

        // The value's own text is kept, so lowered fields inside it (a class expression) are rewritten too.
        needsTemp.add(body);
        visit(rewritten.value, body);
        return;
      }
    }

    for (const key in node) {
      if (key !== "type" && key !== "start" && key !== "end")
        visit(node[key], body);
    }
  };

  visit(program, null);
  if (edits.length === 0)
    return null;

  for (const body of needsTemp)
    edits.push({ start: tempInsertion(body), end: tempInsertion(body), text: ` var ${TEMP};` });

  // An insertion (empty range) sorts before a call starting at the same offset.
  edits.sort((a, b) => a.start - b.start || (a.end - a.start) - (b.end - b.start));
  const parts = [];
  let at = 0;
  for (const edit of edits) {
    parts.push(code.slice(at, edit.start), edit.text);
    at = edit.end;
  }

  parts.push(code.slice(at));
  return { code: parts.join(""), fields };
}

/**
 * The edits that rewrite one `__publicField(this, "name"[, value])` call, or null when `call` is not one. With a
 * value, the call's head (up to the comma before the value) and its closing parenthesis are replaced and the value's
 * text, with any parentheses and comments around it, stays where it is.
 * @param {string} code
 * @param {any} call
 * @returns {{ edits: Array<{ start: number, end: number, text: string }>, value: any } | null} The edits, and the
 * value node (null for a field without one).
 */
function rewriteCall(code, call) {
  const args = call.arguments;
  if (call.callee?.type !== "Identifier" || call.callee.name !== "__publicField" || call.optional || args.length < 2 || args.length > 3)
    return null;

  if (args[0].type !== "ThisExpression" || args[1].type !== "Literal" || typeof args[1].value !== "string" || !IDENTIFIER_NAME.test(args[1].value))
    return null;

  if (code[call.end - 1] !== ")")
    return null;

  const name = args[1].value;
  const key = JSON.stringify(name);
  if (args.length === 2)
    return { edits: [{ start: call.start, end: call.end, text: `(${key} in this ? __publicField(this, ${key}) : this.${name} = void 0)` }], value: null };

  const comma = args[1].end;
  if (args[2].type === "SpreadElement" || code[comma] !== ",")
    return null;

  return {
    edits: [
      { start: call.start, end: comma + 1, text: `(${TEMP} = (` },
      { start: call.end - 1, end: call.end, text: `), ${key} in this ? __publicField(this, ${key}, ${TEMP}) : this.${name} = ${TEMP})` },
    ],
    value: args[2],
  };
}

/**
 * Where to declare the temporary in a function body: after its directive prologue (a declaration before a
 * `"use strict"` would turn the directive into a plain expression), else just inside the brace.
 * @param {any} body
 * @returns {number}
 */
function tempInsertion(body) {
  let at = body.start + 1;
  for (const statement of body.body) {
    if (statement.type !== "ExpressionStatement" || typeof statement.directive !== "string")
      break;
    at = statement.end;
  }

  return at;
}
