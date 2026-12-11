import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

/** One asset reference that does not resolve exactly on a case-sensitive file system. */
export interface AssetReferenceProblem {
  /** The file holding the reference, relative to the assets folder (or the scanned source file). */
  from: string;
  /** The reference as written. */
  reference: string;
  /** The normalized path the runtime asks for. */
  normalized: string;
  /** The file that exists with different letter case, when there is one. */
  actual?: string;
}

/** What {@link checkAssetCase} found. */
export interface AssetCaseReport {
  /** Files under the assets folder. */
  files: number;
  /** Asset files whose JSON was scanned for references. */
  scanned: number;
  /** References checked. */
  references: number;
  /** Files or folders whose names are not lowercase; the runtime lowercases every path, so Linux never finds them. */
  uppercaseNames: string[];
  /** References that only resolve case-insensitively: they work on Windows and fail on Linux. */
  caseMismatches: AssetReferenceProblem[];
  /** References to files that do not exist at all (in the extensions being checked). */
  missing: AssetReferenceProblem[];
  /** JSON assets that failed to parse. */
  unreadable: string[];
}

/** Options for {@link checkAssetCase}. */
export interface AssetCaseOptions {
  /** Only report missing references with these (normalized) extensions, e.g. the server's subset of assets. */
  extensions?: ReadonlySet<string>;
}

/** Folders inside an assets folder that are importer scratch space, never shipped or loaded. */
const IGNORED_FOLDERS = new Set([".import-cache"]);

/** Asset types stored as JSON, scanned for references to other assets. */
const JSON_ASSET_EXTENSIONS = new Set([".prefab", ".scene", ".mat", ".model", ".sound", ".json", ".item"]);

/**
 * Engine source extensions the runtime maps to the imported formats. Mirrors `EXTENSION_MAP` in
 * packages/engine/src/resources/resource-library.ts, which this check stands in for without loading the engine.
 */
const EXTENSION_MAP: ReadonlyArray<[string, string]> = [
  [".vmdl", ".model"],
  [".vmdl_c", ".model"],
  [".vmat", ".mat"],
  [".vmat_c", ".mat"],
  [".prefab_c", ".prefab"],
  [".scene_c", ".scene"],
  [".sound_c", ".sound"],
  [".vsnd", ".wav"],
  [".vsnd_c", ".wav"],
  [".vtex", ".png"],
  [".vtex_c", ".png"],
  [".tga", ".png"],
];

/** A string that is an asset path: path characters only, ending in an asset extension. */
export const ASSET_REFERENCE = /^[\w\-./\\][\w\-./\\ ]*\.(?:model|vmdl|vmdl_c|mat|vmat|vmat_c|prefab|prefab_c|scene|scene_c|sound|sound_c|vsnd|vsnd_c|wav|mp3|ogg|png|tga|vtex|vtex_c|jpg|jpeg|glb|ttf|item|json)$/i;

/** How the runtime turns a reference into a path: `ResourceLibrary.normalizePath`. */
export function normalizeAssetPath(path: string): string {
  let p = path.trim().replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  for (const [from, to] of EXTENSION_MAP) {
    if (p.endsWith(from)) {
      p = p.slice(0, -from.length) + to;
      break;
    }
  }

  return p;
}

/** The extension of an asset path, lowercase with the dot. */
function extensionOf(path: string): string {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  return dot > slash ? path.slice(dot).toLowerCase() : "";
}

/**
 * Whether a file in an assets folder is content the runtime loads, rather than importer bookkeeping: dotfiles such as
 * `.import-report.json` and the root `manifest.json` index (whose `source` records the importing machine's engine
 * folder) are neither loaded by the server nor references to check.
 */
export function isRuntimeAsset(path: string): boolean {
  return path !== "manifest.json" && !path.split("/").some((part) => part.startsWith("."));
}

/**
 * The asset index a published server ships as its `assets/manifest.json`: every runtime asset of the project, the
 * images, sounds and meshes the server folder leaves out included, so the server sees the content the browser does.
 * `Language` finds its phrase files through the index and `FileSystem.mounted` lists folders from it (the portraits a
 * new character may pick are PNGs). Rows come from the importer's manifest when there is one, as the client's do,
 * else from the folder itself; only paths are kept, none of the importer's record of where it imported from.
 * @param assetsRoot The project's assets folder.
 * @returns The index as JSON text.
 */
export async function serverAssetIndex(assetsRoot: string): Promise<string> {
  let paths: string[] = [];
  const manifestFile = join(assetsRoot, "manifest.json");
  if (existsSync(manifestFile)) {
    const manifest = JSON.parse(await readFile(manifestFile, "utf8")) as { assets?: unknown };
    for (const row of Array.isArray(manifest.assets) ? manifest.assets : []) {
      const path = typeof row === "string" ? row : typeof (row as { path?: unknown })?.path === "string" ? (row as { path: string }).path : "";
      if (path && isRuntimeAsset(path))
        paths.push(path);
    }
  } else {
    paths = (await listAssetFiles(assetsRoot)).files.filter(isRuntimeAsset);
  }

  return JSON.stringify({ version: 1, assets: [...new Set(paths)].sort() });
}

/** Every file under `root` as a forward-slash path relative to it, skipping importer scratch folders. */
export async function listAssetFiles(root: string): Promise<{ files: string[]; folders: string[] }> {
  const files: string[] = [];
  const folders: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (IGNORED_FOLDERS.has(entry.name))
        continue;

      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        folders.push(path);
        await walk(join(dir, entry.name), path);
      } else {
        files.push(path);
      }
    }
  };

  await walk(root, "");
  return { files, folders };
}

/** Exact and lowercased lookups over an assets folder's files, for resolving references. */
export class AssetIndex {
  /** Every file, exact case. */
  readonly exact: ReadonlySet<string>;
  /** Lowercased path to the file as it exists on disk. */
  readonly folded: ReadonlyMap<string, string>;

  /** Index a list of forward-slash relative file paths. */
  constructor(files: readonly string[]) {
    this.exact = new Set(files);
    this.folded = new Map(files.map((file) => [file.toLowerCase(), file]));
  }

  /**
   * Resolve a reference the way the runtime does. "ok" when the normalized path exists exactly, "case" when only a
   * different-case file exists (fine on Windows, missing on Linux), "missing" otherwise.
   */
  resolve(reference: string): { status: "ok" | "case" | "missing"; normalized: string; actual?: string } {
    const normalized = normalizeAssetPath(reference);
    if (this.exact.has(normalized))
      return { status: "ok", normalized };

    const actual = this.folded.get(normalized.toLowerCase());
    return actual ? { status: "case", normalized, actual } : { status: "missing", normalized };
  }
}

/** Call `visit` for every string value in a parsed JSON document. */
export function forEachJsonString(value: unknown, visit: (text: string) => void): void {
  if (typeof value === "string") {
    visit(value);
  } else if (Array.isArray(value)) {
    for (const item of value)
      forEachJsonString(item, visit);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value))
      forEachJsonString(item, visit);
  }
}

/**
 * Check an assets folder for anything that works on Windows but breaks on a case-sensitive Linux file system: names
 * that are not lowercase (the runtime lowercases every path it asks for) and references inside JSON assets (prefabs,
 * scenes, materials, models, sounds) that only resolve case-insensitively. References to files that do not exist at
 * all are listed separately - they are broken everywhere, not a Linux problem.
 */
export async function checkAssetCase(assetsDir: string, options: AssetCaseOptions = {}): Promise<AssetCaseReport> {
  const report: AssetCaseReport = { files: 0, scanned: 0, references: 0, uppercaseNames: [], caseMismatches: [], missing: [], unreadable: [] };
  if (!existsSync(assetsDir))
    return report;

  const { files, folders } = await listAssetFiles(assetsDir);
  report.files = files.length;
  for (const path of [...folders, ...files])
    if (path !== path.toLowerCase())
      report.uppercaseNames.push(path);

  const index = new AssetIndex(files);
  for (const file of files) {
    if (!JSON_ASSET_EXTENSIONS.has(extensionOf(file)) || !isRuntimeAsset(file))
      continue;

    let json: unknown;
    try {
      json = JSON.parse((await readFile(join(assetsDir, ...file.split("/")), "utf8")).replace(/^﻿/, ""));
    } catch {
      report.unreadable.push(file);
      continue;
    }

    report.scanned++;
    forEachJsonString(json, (text) => {
      if (!ASSET_REFERENCE.test(text))
        return;

      report.references++;
      const result = index.resolve(text);
      if (result.status === "case")
        report.caseMismatches.push({ from: file, reference: text, normalized: result.normalized, actual: result.actual });
      else if (result.status === "missing" && (!options.extensions || options.extensions.has(extensionOf(result.normalized))))
        report.missing.push({ from: file, reference: text, normalized: result.normalized });
    });
  }

  return report;
}
