import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import v8 from "node:v8";
import { build, transform } from "esbuild";
import { hasLoweredFields, inlineLoweredFields } from "./class-fields.mjs";
import { lowerDecorators } from "./index.mjs";
import { REPO_ROOT } from "./project.mjs";

v8.setFlagsFromString("--allow-natives-syntax");

/** `%HasFastProperties`: false while V8 keeps an object in dictionary (hash-table) mode. */
const hasFastProperties = new Function("object", "return %HasFastProperties(object)") as (object: object) => boolean;

/**
 * Classes whose field definitions differ between define and set semantics in every way esbuild's helper handles: an
 * inherited setter, getter-only accessor and accessor pair, a read-only prototype property, own properties a base
 * constructor made (one non-writable), an uninitialized field, a field initializer that reads the accessor it
 * shadows, a decorated accessor whose decorator stores an own symbol property, a non-identifier name, a reserved word,
 * a nested decorated class expression and a directive prologue. It returns every own property descriptor and the
 * order things ran in, as `result`.
 */
const SEMANTICS_FIXTURE = `
"use strict";
const log = [];
function dec(_value, _context) {}
function slot(_value, context) {
  return { init(value) { this[Symbol.for("slot." + String(context.name))] = value; return value; } };
}
class Base {
  set setterOnly(value) { log.push("setter " + value); }
  get getterOnly() { return 1; }
  get both() { return "proto"; }
  set both(value) { log.push("both " + value); }
  constructor() {
    this.fromBase = "base";
    Object.defineProperty(this, "frozenOwn", { value: 1, writable: false, configurable: true });
  }
}
Object.defineProperty(Base.prototype, "readonlyProto", { value: 1, writable: false });
class Fixture extends Base {
  @dec plain = (log.push("init plain"), 1);
  uninit;
  setterOnly = 5;
  getterOnly = 6;
  both = (log.push("both reads " + this.both), 7);
  fromBase = "derived";
  frozenOwn = 8;
  readonlyProto = 9;
  default = 10;
  @slot accessor replicated = 11;
  "not-ident" = 12;
  nested = new (class Inner { @dec y = 1; z = /* @__PURE__ */ new Map(); })();
  constructor() { "use strict"; super(); log.push("ctor body"); }
}
const describe = (o) => Reflect.ownKeys(o).map((k) => {
  const d = Object.getOwnPropertyDescriptor(o, k);
  return String(k) + "=" + (d.get || d.set ? "accessor" : typeof d.value === "object" ? "object" : JSON.stringify(d.value)) + ":" + (d.writable ? "w" : "") + (d.enumerable ? "e" : "") + (d.configurable ? "c" : "");
}).join(" ");
const instance = new Fixture();
var result = describe(instance) + " | nested " + describe(instance.nested) + " | " + log.join(", ");
`;

/** esbuild's decorator lowering as vastDecorators runs it, without the field rewrite. */
async function lowerOnly(code: string, minifyWhitespace = false): Promise<string> {
  const result = await transform(code, { loader: "ts", target: "es2022", minifyWhitespace, tsconfigRaw: { compilerOptions: { useDefineForClassFields: true, verbatimModuleSyntax: true } } });
  return result.code;
}

/** Runs a fixture's compiled code and returns its `result`. */
function run(code: string): unknown {
  return new Function(`${code}
return result;`)();
}

/** A class with `count` decorated fields, with an instance as `result`. */
function wideFixture(count: number): string {
  const fields = Array.from({ length: count }, (_, i) => `@dec field${i} = ${i};`).join("\n");
  return `function dec(_value, _context) {}\nclass Wide { ${fields} }\nfor (let i = 0; i < 10; i++) new Wide();\nvar result = new Wide();`;
}

/** Spawns Node with natives syntax on and returns its stdout parsed as JSON. */
function runNode(args: string[]): unknown {
  const child = spawnSync(process.execPath, ["--allow-natives-syntax", ...args], { cwd: REPO_ROOT, encoding: "utf8" });
  expect(child.status, child.stderr).toBe(0);
  return JSON.parse(child.stdout.trim().split("\n").at(-1)!);
}

/** Module code that constructs the named registered types and prints whether each instance has fast properties. */
const LAYOUT_CHECK = `
const hasFastProperties = new Function("object", "return %HasFastProperties(object)");
const names = ["ParticleEffect", "ModelRenderer", "CameraComponent", "PrimitiveMesh", "SpinMotion", "OrbitMotion"];
const fast = {};
for (const type of TypeLibrary.all()) {
  if (names.includes(type.className))
    fast[type.className] = hasFastProperties(new type.ctor());
}
console.log(JSON.stringify(fast));
`;

/** What {@link LAYOUT_CHECK} prints when every listed type is fast. */
const ALL_FAST = { ParticleEffect: true, ModelRenderer: true, CameraComponent: true, PrimitiveMesh: true, SpinMotion: true, OrbitMotion: true };

describe("inlineLoweredFields", () => {
  it("keeps esbuild's define semantics exactly", async () => {
    const lowered = await lowerOnly(SEMANTICS_FIXTURE);
    const rewritten = await inlineLoweredFields(lowered);
    expect(rewritten).not.toBeNull();
    expect(rewritten!.fields).toBe(12);
    const before = run(lowered);
    expect(run(rewritten!.code)).toBe(before);
    // Define semantics: own data properties shadow the accessors (no setter ran), and the read-only names were redefined.
    expect(before).toContain("setterOnly=5:wec getterOnly=6:wec both=7:wec");
    expect(before).toContain("frozenOwn=8:wec");
    expect(before).toContain("readonlyProto=9:wec");
    expect(before).toContain("init plain, both reads proto, ctor body");
  });

  it("keeps the semantics in tsx's whitespace-minified output", async () => {
    const lowered = await lowerOnly(SEMANTICS_FIXTURE, true);
    const rewritten = await inlineLoweredFields(lowered);
    expect(rewritten?.fields).toBe(12);
    expect(run(rewritten!.code)).toBe(run(lowered));
  });

  it("keeps every line in place, so source maps still hold", async () => {
    const lowered = await lowerOnly(SEMANTICS_FIXTURE);
    const rewritten = await inlineLoweredFields(lowered);
    expect(rewritten!.code.split("\n").length).toBe(lowered.split("\n").length);
  });

  it("runs once, and only on esbuild's helpers as it knows them", async () => {
    const lowered = await lowerOnly(SEMANTICS_FIXTURE);
    const rewritten = await inlineLoweredFields(lowered);
    expect(hasLoweredFields(rewritten!.code)).toBe(false);
    expect(await inlineLoweredFields(rewritten!.code)).toBeNull();
    expect(await inlineLoweredFields(lowered.replace("writable: true, value }", "writable: false, value }"))).toBeNull();
    expect(await inlineLoweredFields("class A { x = 1; }")).toBeNull();
  });

  it("gives a decorated class with many fields fast properties, which esbuild's lowering alone does not", async () => {
    const lowered = await lowerOnly(wideFixture(40));
    expect(hasFastProperties(run(lowered) as object)).toBe(false);
    const rewritten = await inlineLoweredFields(lowered);
    expect(hasFastProperties(run(rewritten!.code) as object)).toBe(true);
  });

  it("is part of vastDecorators (the Vite client, editor and vitest path)", async () => {
    const { code } = await lowerDecorators(wideFixture(40), "wide.ts");
    expect(hasFastProperties(run(code) as object)).toBe(true);
  });

  it("covers the tsx path through @radianengine/build/register", () => {
    const script = `import { TypeLibrary } from "@radianengine/engine";\nimport "@radianengine/sandbox";\n${LAYOUT_CHECK}`;
    expect(runNode(["--import", "tsx", "--import", "@radianengine/build/register", "--input-type=module", "-e", script])).toEqual(ALL_FAST);
  }, 120_000);

  it("covers an esbuild bundle (the server build)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vast-fields-"));
    try {
      const outfile = join(dir, "bundle.mjs");
      const contents = `import { TypeLibrary } from "@radianengine/engine";\nimport "@radianengine/sandbox";\n${LAYOUT_CHECK}`;
      const result = await build({ stdin: { contents, resolveDir: REPO_ROOT, sourcefile: "layout-check.ts", loader: "ts" }, bundle: true, platform: "node", format: "esm", target: "es2022", conditions: ["source"], write: false, outfile, external: ["node-datachannel"], logLevel: "silent", banner: { js: "import { createRequire as __vastCreateRequire } from 'node:module'; const require = __vastCreateRequire(import.meta.url);" } });
      const bundled = result.outputFiles[0].text;
      const rewritten = await inlineLoweredFields(bundled);
      expect(rewritten!.fields).toBeGreaterThan(50);
      writeFileSync(outfile, rewritten!.code);
      expect(runNode([outfile])).toEqual(ALL_FAST);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("is applied by apps/server/build.mjs", () => {
    const dir = mkdtempSync(join(tmpdir(), "vast-server-build-"));
    try {
      const outfile = join(dir, "main.js");
      const child = spawnSync(process.execPath, [join(REPO_ROOT, "apps/server/build.mjs"), "--outfile", outfile], { cwd: REPO_ROOT, encoding: "utf8" });
      expect(child.status, child.stderr).toBe(0);
      const bundled = readFileSync(outfile, "utf8");
      expect(bundled).toContain(` in this ? __publicField(this, `);
      expect(hasLoweredFields(bundled)).toBe(false);
      expect(/(?<!\? )__publicField\(this, /.test(bundled)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
