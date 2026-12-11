import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The repository root. */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** The Cargo workspace holding the kernel crates. */
export const NATIVE_ROOT = join(REPO_ROOT, "native");

/** Workspace files that change how every crate compiles, so they count towards each crate's source hash. */
const WORKSPACE_INPUTS = ["Cargo.toml", ".cargo/config.toml", "rust-toolchain.toml"];

/** A kernel crate that builds to an embedded WebAssembly module. */
export interface WasmCrate {
  /** Cargo package name (`vast-aoi`). */
  name: string;
  /** Library target name: the `.wasm` file stem cargo writes (`vast_aoi`). */
  libName: string;
  /** Absolute crate directory. */
  dir: string;
  /** Absolute path of the generated TypeScript module (`[package.metadata.vast] wasm-module`). */
  modulePath: string;
}

/** A string value from a `key = "value"` line inside the `[section]` of a Cargo.toml. */
function tomlString(text: string, section: string, key: string): string | undefined {
  let inSection = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inSection = line === `[${section}]`;
      continue;
    }

    const match = inSection ? /^([\w-]+)\s*=\s*"([^"]*)"/.exec(line) : null;
    if (match && match[1] === key)
      return match[2];
  }

  return undefined;
}

/**
 * Every crate under `native/crates` that declares `[package.metadata.vast] wasm-module`. Read straight from the
 * manifests (no cargo needed), so tests can check the generated modules on machines without Rust.
 */
export function findWasmCrates(): WasmCrate[] {
  const cratesDir = join(NATIVE_ROOT, "crates");
  if (!existsSync(cratesDir))
    return [];

  const crates: WasmCrate[] = [];
  for (const entry of readdirSync(cratesDir).sort()) {
    const manifest = join(cratesDir, entry, "Cargo.toml");
    if (!existsSync(manifest))
      continue;

    const text = readFileSync(manifest, "utf8");
    const name = tomlString(text, "package", "name");
    const output = tomlString(text, "package.metadata.vast", "wasm-module");
    if (!name || !output)
      continue;

    crates.push({
      name,
      libName: tomlString(text, "lib", "name") ?? name.replaceAll("-", "_"),
      dir: join(cratesDir, entry),
      modulePath: resolve(REPO_ROOT, output),
    });
  }

  return crates;
}

/** Every file below `dir`, skipping build output and hidden folders, as sorted absolute paths. */
function listFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    if (entry === "target" || entry.startsWith("."))
      continue;

    const path = join(dir, entry);
    if (statSync(path).isDirectory())
      files.push(...listFiles(path));
    else
      files.push(path);
  }

  return files;
}

/**
 * Hash of everything a crate's module is built from: its own files and the workspace build settings, with line
 * endings normalised so a checkout on any platform hashes the same.
 */
export function crateSourceHash(crate: WasmCrate): string {
  const hash = createHash("sha256");
  const inputs = [...listFiles(crate.dir), ...WORKSPACE_INPUTS.map((file) => join(NATIVE_ROOT, file)).filter((file) => existsSync(file))];
  for (const file of inputs) {
    hash.update(relative(NATIVE_ROOT, file).replaceAll("\\", "/"));
    hash.update("\0");
    hash.update(readFileSync(file, "utf8").replaceAll("\r\n", "\n"));
    hash.update("\0");
  }

  return `sha256:${hash.digest("hex")}`;
}

/** The `sourceHash` recorded in a generated module, read as text so it works without importing the module. */
export function recordedSourceHash(modulePath: string): string | undefined {
  if (!existsSync(modulePath))
    return undefined;

  return /sourceHash:\s*"([^"]+)"/.exec(readFileSync(modulePath, "utf8"))?.[1];
}
