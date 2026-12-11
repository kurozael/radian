// Builds Box3D (native/box3d/vendor, Erin Catto's C17 physics engine) plus the batch bridge (native/box3d/bridge.c) into a
// standalone wasm32-wasi reactor module with no imports, using `zig cc`, and writes the embedded TypeScript module the
// engine's Box3D backend loads. The generated module is committed, so a checkout without Zig still runs.
//
//   npm run build:box3d                     build the shipped module (WASM SIMD128, single precision)
//   npm run build:box3d -- --check          fail if the generated module is stale (needs no Zig)
//   npm run build:box3d -- --no-opt         skip wasm-opt
//   npm run build:box3d -- --variants       also write scalar and double-precision builds to native/box3d/dist
//                                           (for benchmarks; not committed)
//
// zig is taken from $ZIG, PATH, or ~/.zig/<version>/zig(.exe). wasm-opt (binaryen) is optional: --wasm-opt <path>,
// $WASM_OPT, PATH, or node_modules/binaryen.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

/** The repository root. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** native/box3d: the vendored sources, the bridge and the WASM SIMD kernel. */
const BOX3D_ROOT = join(REPO_ROOT, "native/box3d");

/** The generated module the engine imports. */
const MODULE_PATH = join(REPO_ROOT, "packages/engine/src/physics/box3d/box3d.wasm.ts");

/** Where optional variant builds go. */
const DIST_DIR = join(BOX3D_ROOT, "dist");

/** Characters of base64 per line in the generated module (whitespace is ignored when decoding). */
const BASE64_LINE = 120;

/**
 * Compiler flags shared by every variant. `-ffp-contract=off` keeps the compiler from fusing multiply-adds so results
 * match across builds and platforms (Box3D's own CMake sets it); WASM has no fused ops in its base SIMD set anyway.
 */
const COMMON_FLAGS = [
  "-target", "wasm32-wasi",
  "-mexec-model=reactor",
  "-std=c17",
  "-O3",
  "-DNDEBUG",
  "-ffp-contract=off",
  "-fno-math-errno",
  "-Ivendor/include",
  "-Ivendor/src",
  "-Isrc",
  "-Dprintf=b3x_printf",
  "-Wno-ignored-attributes",
  "-Wl,-z,stack-size=524288",
  "-s",
];

/** Build variants: the shipped one plus the benchmark comparisons. */
const VARIANTS = {
  simd: { flags: ["-msimd128"], description: "WASM SIMD128, single precision" },
  scalar: { flags: ["-DBOX3D_DISABLE_SIMD"], description: "scalar, single precision" },
  double: { flags: ["-msimd128", "-DBOX3D_DOUBLE_PRECISION"], description: "WASM SIMD128, double precision positions" },
} as const;

/** Variant names. */
type Variant = keyof typeof VARIANTS;

/** Features wasm-opt may assume: what zig's generic wasm32 CPU emits plus SIMD. */
const WASM_OPT_FEATURES = ["--enable-simd", "--enable-bulk-memory", "--enable-sign-ext", "--enable-nontrapping-float-to-int", "--enable-mutable-globals", "--enable-multivalue", "--enable-reference-types"];

/** A command to run: an executable plus any leading arguments (a node script runs as `node script`). */
interface Command {
  /** Executable. */
  file: string;
  /** Arguments that precede the caller's. */
  prefix: string[];
  /** Whether to go through the shell (Windows `.cmd` shims on PATH). */
  shell: boolean;
}

/** Run a command, inheriting stdio unless `capture`. */
function run(command: Command, args: string[], options: { cwd?: string; capture?: boolean } = {}): SpawnSyncReturns<string> {
  return spawnSync(command.file, [...command.prefix, ...args], { cwd: options.cwd, shell: command.shell, encoding: "utf8", stdio: options.capture ? "pipe" : "inherit" });
}

/** Whether `command <probe>` runs. */
function works(command: Command, probe: string): boolean {
  const result = run(command, [probe], { capture: true });
  return !result.error && result.status === 0;
}

/** zig from $ZIG, PATH, or the newest ~/.zig/<version>/ install (Zig is rarely on PATH on Windows). */
function findZig(): Command | null {
  const exe = process.platform === "win32" ? "zig.exe" : "zig";
  const candidates: string[] = [];
  if (process.env.ZIG)
    candidates.push(process.env.ZIG);

  candidates.push("zig");
  const home = join(homedir(), ".zig");
  if (existsSync(home)) {
    for (const entry of readdirSync(home).sort().reverse()) {
      const path = join(home, entry, exe);
      if (existsSync(path))
        candidates.push(path);
    }
  }

  for (const file of candidates) {
    const command: Command = { file, prefix: [], shell: false };
    if (works(command, "version"))
      return command;
  }

  return null;
}

/** wasm-opt from the command line, $WASM_OPT, PATH or an npm-installed binaryen, or null. */
function findWasmOpt(explicit: string | undefined): Command | null {
  const asCommand = (file: string): Command => (file.endsWith(".js") || /node_modules[\\/]binaryen[\\/]bin[\\/]wasm-opt$/.test(file) ? { file: process.execPath, prefix: [file], shell: false } : { file, prefix: [], shell: false });
  const candidates: Command[] = [];
  if (explicit)
    candidates.push(asCommand(explicit));
  if (process.env.WASM_OPT)
    candidates.push(asCommand(process.env.WASM_OPT));

  candidates.push({ file: "wasm-opt", prefix: [], shell: process.platform === "win32" });
  for (const local of [join(REPO_ROOT, "node_modules/binaryen/bin/wasm-opt"), join(REPO_ROOT, "node_modules/.bin/wasm-opt")])
    if (existsSync(local))
      candidates.push(asCommand(local));

  return candidates.find((command) => works(command, "--version")) ?? null;
}

/** Every source file below `dir` (C, headers), sorted, skipping build output. */
function listSources(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    if (entry === "dist" || entry.startsWith("."))
      continue;

    const path = join(dir, entry);
    if (statSync(path).isDirectory())
      files.push(...listSources(path));
    else if (/\.(c|h|inl)$/.test(entry))
      files.push(path);
  }

  return files;
}

/** Hash of everything the shipped module is built from: sources (line endings normalised) and the build flags. */
export function box3dSourceHash(): string {
  const hash = createHash("sha256");
  hash.update([...COMMON_FLAGS, ...VARIANTS.simd.flags].join(" "));
  hash.update("\0");
  for (const file of listSources(BOX3D_ROOT)) {
    hash.update(relative(BOX3D_ROOT, file).replaceAll("\\", "/"));
    hash.update("\0");
    hash.update(readFileSync(file, "utf8").replaceAll("\r\n", "\n"));
    hash.update("\0");
  }

  return `sha256:${hash.digest("hex")}`;
}

/** The `sourceHash` recorded in the generated module, read as text. */
export function recordedBox3dHash(): string | undefined {
  if (!existsSync(MODULE_PATH))
    return undefined;

  return /sourceHash:\s*"([^"]+)"/.exec(readFileSync(MODULE_PATH, "utf8"))?.[1];
}

/** The generated TypeScript module for the built bytes. */
function moduleSource(bytes: Uint8Array, sourceHash: string): string {
  const base64 = Buffer.from(bytes).toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < base64.length; i += BASE64_LINE)
    lines.push(base64.slice(i, i + BASE64_LINE));

  return `import type { EmbeddedWasm } from "../../native/native-module.ts";

/**
 * Box3D (native/box3d/vendor) and its batch bridge (native/box3d/bridge.c) compiled to WebAssembly with WASM SIMD128,
 * ${bytes.byteLength.toLocaleString("en-US")} bytes, embedded as base64. Generated by \`npm run build:box3d\`: edit the sources and rebuild rather
 * than editing this file.
 */
const wasm: EmbeddedWasm = {
  name: "box3d",
  size: ${bytes.byteLength},
  sourceHash: "${sourceHash}",
  base64: \`
${lines.join("\n")}
\`,
};

export default wasm;
`;
}

/** Compile one variant with zig and return the module bytes (stripped, optionally wasm-opt'ed). */
function compile(zig: Command, variant: Variant, wasmOpt: Command | null): { bytes: Uint8Array; rawSize: number } {
  const sources = [...readdirSync(join(BOX3D_ROOT, "vendor/src")).filter((f) => f.endsWith(".c")).sort().map((f) => `vendor/src/${f}`), "bridge.c"];
  const output = join(tmpdir(), `vast-box3d-${process.pid}-${variant}.wasm`);
  const result = run(zig, ["cc", ...COMMON_FLAGS, ...VARIANTS[variant].flags, ...sources, "-o", output], { cwd: BOX3D_ROOT });
  if (result.status !== 0)
    throw new Error(`zig cc failed for the ${variant} build (exit ${result.status})`);

  let bytes: Uint8Array = readFileSync(output);
  const rawSize = bytes.byteLength;
  if (wasmOpt) {
    const optimized = `${output}.opt.wasm`;
    const opt = run(wasmOpt, ["-O3", "--strip-debug", "--strip-producers", ...WASM_OPT_FEATURES, output, "-o", optimized]);
    if (opt.status !== 0)
      throw new Error(`wasm-opt failed for the ${variant} build (exit ${opt.status})`);

    bytes = readFileSync(optimized);
    rmSync(optimized, { force: true });
  }

  rmSync(output, { force: true });

  // Compiling here catches a module this Node cannot load; the bridge is designed to need no imports at all.
  const module = new WebAssembly.Module(bytes as Uint8Array<ArrayBuffer>);
  const imports = WebAssembly.Module.imports(module);
  if (imports.length > 0)
    throw new Error(`The ${variant} build imports ${imports.map((i) => `${i.module}.${i.name}`).join(", ")}; the bridge must stay import-free`);

  return { bytes, rawSize };
}

/** Parse the command line and build or check. */
function main(): void {
  const { values: args } = parseArgs({
    strict: true,
    options: {
      check: { type: "boolean", default: false },
      "no-opt": { type: "boolean", default: false },
      "wasm-opt": { type: "string" },
      variants: { type: "boolean", default: false },
    },
  });

  const expected = box3dSourceHash();
  if (args.check) {
    const recorded = recordedBox3dHash();
    const state = recorded === expected ? "up to date" : recorded ? "STALE (sources changed since the last build)" : "MISSING";
    process.stdout.write(`box3d: ${relative(REPO_ROOT, MODULE_PATH)} ${state}\n`);
    if (recorded !== expected) {
      process.stdout.write("Run `npm run build:box3d` and commit the regenerated module.\n");
      process.exit(1);
    }

    return;
  }

  const zig = findZig();
  if (!zig)
    throw new Error("zig not found ($ZIG, PATH or ~/.zig/<version>/). Install Zig 0.17+, or keep using the committed module.");

  const wasmOpt = args["no-opt"] ? null : findWasmOpt(args["wasm-opt"]);
  if (!args["no-opt"] && !wasmOpt)
    process.stdout.write("wasm-opt not found (optional: npm i -D binaryen, or set WASM_OPT); writing zig's output as is.\n");

  const report = (variant: Variant, built: { bytes: Uint8Array; rawSize: number }, path: string): void => {
    const sizes = wasmOpt ? `${built.rawSize} -> ${built.bytes.byteLength} bytes (wasm-opt)` : `${built.bytes.byteLength} bytes`;
    process.stdout.write(`box3d ${variant} (${VARIANTS[variant].description}): ${sizes} -> ${relative(REPO_ROOT, path)}\n`);
  };

  const shipped = compile(zig, "simd", wasmOpt);
  mkdirSync(dirname(MODULE_PATH), { recursive: true });
  writeFileSync(MODULE_PATH, moduleSource(shipped.bytes, expected));
  report("simd", shipped, MODULE_PATH);

  if (args.variants) {
    mkdirSync(DIST_DIR, { recursive: true });
    for (const variant of Object.keys(VARIANTS) as Variant[]) {
      const built = variant === "simd" ? shipped : compile(zig, variant, wasmOpt);
      const path = join(DIST_DIR, `box3d-${variant}.wasm`);
      writeFileSync(path, built.bytes);
      report(variant, built, path);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main();
