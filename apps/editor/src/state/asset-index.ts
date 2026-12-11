import type { AssetEntry } from "./api-client.ts";

/** One flattened file entry with pre-computed lowercase search fields. */
export interface IndexedAssetFile {
  /** The underlying file entry from the tree. */
  entry: AssetEntry;
  /** Which tree root the file came from. */
  root: "assets" | "code";
  /** Lower-cased relative path for case-insensitive substring search. */
  lowerPath: string;
  /** Lower-cased file name for fast name matching. */
  lowerName: string;
  /** Lower-cased extension including leading dot, or "". */
  ext: string;
}

/** Cached flat index for a root `AssetEntry[]` array (rebuilt automatically whenever the tree refreshes). */
const flatAssetsCache = new WeakMap<AssetEntry[], IndexedAssetFile[]>();
const flatCodeCache = new WeakMap<AssetEntry[], IndexedAssetFile[]>();

/** Cached recursive file count for any `AssetEntry[]` array. */
const fileCountCache = new WeakMap<AssetEntry[], number>();

/** Cached folder path map for O(1) folder lookups on an `AssetEntry[]` tree. */
const folderMapCache = new WeakMap<AssetEntry[], Map<string, AssetEntry[]>>();

/** Cached flat file index per folder array for instant subfolder searches. */
const folderFlatCache = new WeakMap<AssetEntry[], Map<"assets" | "code", IndexedAssetFile[]>>();

/** Extract lower-case extension including the leading dot, or "". */
export function assetExtension(path: string): string {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  return dot > slash ? path.slice(dot).toLowerCase() : "";
}

/** Build a flat list of indexed files under `entries`. */
function buildFlatFiles(entries: AssetEntry[], root: "assets" | "code", out: IndexedAssetFile[] = []): IndexedAssetFile[] {
  for (const entry of entries) {
    if (entry.type === "file") {
      const lowerPath = entry.path.toLowerCase();
      out.push({
        entry,
        root,
        lowerPath,
        lowerName: entry.name.toLowerCase(),
        ext: assetExtension(lowerPath),
      });
    } else if (entry.children) {
      buildFlatFiles(entry.children, root, out);
    }
  }

  return out;
}

/** Return the cached flat file index for `entries` under `root`. */
export function getIndexedFiles(entries: AssetEntry[], root: "assets" | "code"): readonly IndexedAssetFile[] {
  const cache = root === "assets" ? flatAssetsCache : flatCodeCache;
  let list = cache.get(entries);
  if (!list) {
    list = buildFlatFiles(entries, root);
    cache.set(entries, list);
  }

  return list;
}

/** Return the cached flat file index for a subfolder's `entries` array. */
export function getIndexedSubtree(entries: AssetEntry[], root: "assets" | "code"): readonly IndexedAssetFile[] {
  let byRoot = folderFlatCache.get(entries);
  if (!byRoot) {
    byRoot = new Map();
    folderFlatCache.set(entries, byRoot);
  }

  let list = byRoot.get(root);
  if (!list) {
    list = buildFlatFiles(entries, root);
    byRoot.set(root, list);
  }

  return list;
}

/** Build a map from folder path to its direct children array for O(1) lookup. */
function buildFolderMap(entries: AssetEntry[], map: Map<string, AssetEntry[]>): void {
  for (const entry of entries) {
    if (entry.type === "dir") {
      const children = entry.children ?? [];
      map.set(entry.path, children);
      buildFolderMap(children, map);
    }
  }
}

/** Return the direct entries of the folder at `path` (or `entries` itself for ""), using a cached path map. */
export function findFolderEntries(entries: AssetEntry[], path: string): AssetEntry[] {
  if (!path)
    return entries;

  let map = folderMapCache.get(entries);
  if (!map) {
    map = new Map<string, AssetEntry[]>();
    buildFolderMap(entries, map);
    folderMapCache.set(entries, map);
  }

  return map.get(path) ?? [];
}

/** Cached direct subfolders for any `AssetEntry[]` array. */
const subfolderCache = new WeakMap<AssetEntry[], AssetEntry[]>();

/** Return the cached direct subfolder entries under `entries`. */
export function getSubfolders(entries: AssetEntry[]): readonly AssetEntry[] {
  let dirs = subfolderCache.get(entries);
  if (!dirs) {
    dirs = entries.filter((entry) => entry.type === "dir");
    subfolderCache.set(entries, dirs);
  }

  return dirs;
}

/** Return the cached recursive file count under `entries`. */
export function countTreeFiles(entries: AssetEntry[]): number {
  const cached = fileCountCache.get(entries);
  if (cached !== undefined)
    return cached;

  let count = 0;
  for (const entry of entries)
    count += entry.type === "file" ? 1 : countTreeFiles(entry.children ?? []);

  fileCountCache.set(entries, count);
  return count;
}
