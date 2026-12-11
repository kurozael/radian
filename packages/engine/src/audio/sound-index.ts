import { Log } from "../core/log.ts";
import { ResourceLibrary } from "../resources/resource-library.ts";

/** One `manifest.json` row the index reads. */
interface ManifestRow {
  /** Asset path. */
  path?: unknown;
  /** Size in bytes. */
  size?: unknown;
}

/**
 * What audio assets the project has, read once from the asset manifest (`manifest.json`, written by the importer and
 * by Publish): sound events by name, so `Sound.play("ui.hover")` finds `sound/ui/ui.hover.sound` like the engine's
 * `SoundEvent.Find` does by resource name, plus which audio files have loop settings (`.meta`) and how big each file
 * is (large compressed files stream instead of decoding up front). Without a manifest, names do not resolve and only
 * event paths work.
 */
export const SoundIndex = {
  /** True once the manifest has been read (or found missing). */
  loaded: false,

  /** True when the manifest was read, so a path it does not list does not exist. */
  available: false,

  /** Event path by lowercase event name (`ui.hover`). */
  events: new Map<string, string>(),

  /** Every asset path in the manifest. */
  paths: new Set<string>(),

  /** Asset sizes in bytes by path. */
  sizes: new Map<string, number>(),

  /** The pending manifest read. */
  pending: null as Promise<void> | null,

  /** Read the manifest once; resolves when the index is usable. */
  load(): Promise<void> {
    if (SoundIndex.loaded)
      return Promise.resolve();

    // Too early to read anything: a later call retries once an asset provider is set.
    if (!ResourceLibrary.provider)
      return Promise.resolve();

    SoundIndex.pending ??= SoundIndex.read();
    return SoundIndex.pending;
  },

  /** Fill the index from manifest rows (or plain paths). */
  fill(rows: Iterable<ManifestRow | string>): void {
    for (const row of rows) {
      const path = typeof row === "string" ? row : typeof row.path === "string" ? row.path : "";
      if (!path)
        continue;

      const lower = path.toLowerCase();
      SoundIndex.paths.add(lower);
      if (typeof row !== "string" && typeof row.size === "number")
        SoundIndex.sizes.set(lower, row.size);

      if (lower.endsWith(".sound")) {
        const name = lower.slice(lower.lastIndexOf("/") + 1, -".sound".length);
        if (!SoundIndex.events.has(name))
          SoundIndex.events.set(name, lower);
      }
    }

    SoundIndex.loaded = true;
  },

  /** The `.sound` path for an event name or path, or null when the index does not know it. */
  eventPath(name: string): string | null {
    const lower = name.trim().toLowerCase();
    if (lower.endsWith(".sound") || lower.includes("/"))
      return ResourceLibrary.normalizePath(lower.endsWith(".sound") ? lower : `${lower}.sound`);

    return SoundIndex.events.get(lower) ?? null;
  },

  /** Whether the manifest lists `path`. */
  has(path: string): boolean {
    return SoundIndex.paths.has(path.toLowerCase());
  },

  /** Size of `path` in bytes, or 0 when unknown. */
  size(path: string): number {
    return SoundIndex.sizes.get(path.toLowerCase()) ?? 0;
  },

  /** Forget everything (tests, project switches). */
  reset(): void {
    SoundIndex.loaded = false;
    SoundIndex.available = false;
    SoundIndex.pending = null;
    SoundIndex.events.clear();
    SoundIndex.paths.clear();
    SoundIndex.sizes.clear();
  },

  /** Read `manifest.json` through the asset provider (synchronously when it can). */
  async read(): Promise<void> {
    const provider = ResourceLibrary.provider;
    if (!provider)
      return;

    try {
      const text = provider.readTextSync ? provider.readTextSync("manifest.json") : await provider.readText("manifest.json");
      if (text == null)
        throw new Error("no manifest.json");

      const manifest = JSON.parse(text) as { assets?: ManifestRow[] };
      SoundIndex.fill(Array.isArray(manifest.assets) ? manifest.assets : []);
      SoundIndex.available = true;
      if (ResourceLibrary.manifest.length === 0)
        ResourceLibrary.manifest = [...SoundIndex.paths];
    } catch (error) {
      // Paths still resolve; names fall back to whatever ResourceLibrary.manifest lists.
      SoundIndex.fill(ResourceLibrary.manifest);
      Log.info(`Sound index: asset manifest unavailable (${error instanceof Error ? error.message : error}); sound names resolve from ${SoundIndex.events.size} known events`);
    }
  },
};
