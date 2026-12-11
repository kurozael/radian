import { Log } from "../core/log.ts";
import { Json } from "../core/json.ts";
import type { CompiledAssetManifest } from "./compiled-assets.ts";

/**
 * Where asset bytes come from. The dedicated server and tools read the project's `assets/` folder
 * synchronously; browsers fetch over HTTP and must preload anything gameplay reads synchronously.
 */
export interface AssetProvider {
  readText(path: string): Promise<string>;
  readBinary(path: string): Promise<ArrayBuffer>;
  /** Synchronous read, or null when missing. Only node-side providers implement this. */
  readTextSync?(path: string): string | null;
  readBinarySync?(path: string): ArrayBuffer | null;
  /** The files in a folder (names, or paths relative to it when recursive). Only node-side providers implement this. */
  listSync?(folder: string, recursive: boolean): string[];
  /** URL the browser can fetch the asset from (textures, audio). */
  url?(path: string): string;
  /**
   * GPU-ready compiled variants of source assets (KTX2 textures, meshopt meshes), or null when there are none.
   * The renderer prefers them; providers without compiled assets leave this out.
   */
  compiled?(): Promise<CompiledAssetManifest | null>;
  /** {@link compiled} once it has been read, null before that or when there is none (synchronous URL lookups). */
  compiledNow?(): CompiledAssetManifest | null;
}

/** Extension renames from the engine source formats to this project's compiled formats. */
const EXTENSION_MAP: Record<string, string> = {
  ".vmdl": ".model",
  ".vmdl_c": ".model",
  ".vmat": ".mat",
  ".vmat_c": ".mat",
  ".prefab_c": ".prefab",
  ".scene_c": ".scene",
  ".sound_c": ".sound",
  ".vsnd": ".wav",
  ".vsnd_c": ".wav",
  ".vtex": ".png",
  ".vtex_c": ".png",
  ".tga": ".png",
};

/** Base class for every loadable asset. */
export abstract class Resource {
  /** Normalized asset path, e.g. `models/ships/mule.model`. */
  readonly path: string;

  state: "unloaded" | "loading" | "loaded" | "error" = "unloaded";

  /** Bumped whenever the content changes (hot reload, runtime edits) so renderers re-upload. */
  version = 0;

  private readyPromise: Promise<this> | null = null;

  constructor(path: string) {
    this.path = path;
  }

  get isLoaded(): boolean {
    return this.state === "loaded";
  }

  /** Engine `IsValid` - a resource that failed to load is invalid. */
  get isValid(): boolean {
    return this.state !== "error";
  }

  /** File name without folders or extension (engine `Path.GetFileNameWithoutExtension`: `ship.warp.begin.wav` is `ship.warp.begin`). */
  get resourceName(): string {
    const file = this.path.slice(this.path.lastIndexOf("/") + 1);
    const dot = file.lastIndexOf(".");
    return dot >= 0 ? file.slice(0, dot) : file;
  }

  /** Resolves once loaded (or failed - check {@link isValid}). */
  get ready(): Promise<this> {
    return this.readyPromise ?? this.startLoad();
  }

  /** @internal Begin loading, synchronously when the provider allows it. */
  startLoad(): Promise<this> {
    if (this.readyPromise)
      return this.readyPromise;

    const provider = ResourceLibrary.provider;
    if (!provider) {
      // Loaded before the runtime set its provider (a module-level `Material.load` runs at import): wait for it
      // rather than fail for good, as the engine has its content mounted before any game code runs.
      this.readyPromise = new Promise<this>((resolve) => {
        ResourceLibrary.onProvider(() => {
          this.readyPromise = null;
          void this.startLoad().then(resolve);
        });
      });
      return this.readyPromise;
    }

    this.state = "loading";

    if (provider.readTextSync && this.loadSync(provider)) {
      this.state = "loaded";
      this.version++;
      return (this.readyPromise = Promise.resolve(this));
    }

    this.readyPromise = this.loadAsync(provider)
      .then(() => {
        this.state = "loaded";
        this.version++;
        return this;
      })
      .catch((error) => {
        this.state = "error";
        Log.warning(`Failed to load ${this.path}: ${error instanceof Error ? error.message : error}`);
        return this;
      });

    return this.readyPromise;
  }

  /** Reload from disk (editor hot reload). */
  reload(): Promise<this> {
    this.readyPromise = null;
    this.state = "unloaded";
    return this.startLoad();
  }

  /** Synchronous load. Return true on success; the default parses JSON via {@link parse}. */
  protected loadSync(provider: AssetProvider): boolean {
    const text = provider.readTextSync?.(this.path);
    if (text == null) {
      this.state = "error";
      return false;
    }

    try {
      this.parse(Json.parse(text));
      return true;
    } catch (error) {
      Log.warning(`Failed to parse ${this.path}`, error);
      this.state = "error";
      return false;
    }
  }

  protected async loadAsync(provider: AssetProvider): Promise<void> {
    this.parse(Json.parse(await provider.readText(this.path)));
  }

  /** Fill this resource from its JSON file. */
  protected abstract parse(json: unknown): void;
}

type ResourceCtor<T extends Resource> = new (path: string) => T;

/** What the asset manifest says about one file beyond its path. */
export interface ManifestEntry {
  /** Bytes on disk (0 when unknown). */
  size: number;
  /** Content hash (published builds), or null. */
  hash: string | null;
}

class ResourceLibraryImpl {
  provider: AssetProvider | null = null;

  /** Every asset path in the build, from `manifest.json` (optional). */
  manifest: string[] = [];

  /** Size and content hash of manifest rows that list them, by path. */
  private readonly manifestEntries = new Map<string, ManifestEntry>();

  private readonly cache = new Map<string, Resource>();

  /**
   * Raw path -> normalized key. The renderer resolves model materials by path every frame (one `get` per drawn
   * submesh), and normalizing - trim, two regex replaces, lower-casing, the extension scan - cost ~2 us each time.
   */
  private readonly normalized = new Map<string, string>();

  /** True once a published manifest (one with `versions`) was read: it then names every file the build ships. */
  private manifestExhaustive = false;

  /** The pending or finished {@link ensureManifest} read for the current provider. */
  private manifestRead: Promise<void> | null = null;

  /** Loads waiting for the first provider (see {@link onProvider}). */
  private readonly providerWaiters: (() => void)[] = [];

  setProvider(provider: AssetProvider): void {
    this.provider = provider;
    this.manifestRead = null;
    for (const start of this.providerWaiters.splice(0))
      start();
  }

  /** @internal Run `start` once a provider is set (now when one already is). */
  onProvider(start: () => void): void {
    if (this.provider)
      start();
    else
      this.providerWaiters.push(start);
  }

  /**
   * Fill {@link manifest} from the provider's `manifest.json` (rows of paths or `{ path }` objects) unless something
   * already listed it. Read once per provider; a build without a manifest leaves the list empty.
   */
  ensureManifest(): Promise<void> {
    if (this.manifest.length > 0)
      return Promise.resolve();

    const provider = this.provider;
    if (!provider)
      return Promise.resolve();

    this.manifestRead ??= (async () => {
      try {
        const text = provider.readTextSync ? provider.readTextSync("manifest.json") : await provider.readText("manifest.json");
        const json = text == null ? {} : (JSON.parse(text) as { assets?: unknown; versions?: unknown });
        const rows = json.assets;
        if (this.manifest.length > 0 || !Array.isArray(rows))
          return;

        // Published builds version files the list leaves out too (`versions`: path to content hash).
        this.manifestExhaustive = !!json.versions && typeof json.versions === "object";
        if (json.versions && typeof json.versions === "object") {
          for (const [path, hash] of Object.entries(json.versions as Record<string, unknown>))
            if (typeof hash === "string") this.manifestEntries.set(path, { size: 0, hash });
        }

        const paths: string[] = [];
        for (const row of rows) {
          const path = typeof row === "string" ? row : typeof (row as { path?: unknown })?.path === "string" ? (row as { path: string }).path : "";
          if (!path)
            continue;

          paths.push(path);
          const { size, hash } = (typeof row === "object" ? row : {}) as { size?: unknown; hash?: unknown };
          if (typeof size === "number" || typeof hash === "string")
            this.manifestEntries.set(path, { size: typeof size === "number" ? size : 0, hash: typeof hash === "string" ? hash : null });
        }

        this.manifest = paths;
      } catch {
        // No manifest: callers fall back to what they can resolve by path.
      }
    })();

    return this.manifestRead;
  }

  /**
   * The manifest's size and content hash for an asset (published builds hash every file, so URLs can carry the hash
   * and be cached forever), or undefined when the manifest does not list them.
   */
  manifestEntry(path: string): ManifestEntry | undefined {
    return this.manifestEntries.get(this.normalizePath(path));
  }

  /**
   * Whether the build's manifest names every file it ships (a published build's does) and leaves `path` out, so a
   * request for it could only fail. False whenever no such manifest has been read.
   */
  isUnlisted(path: string): boolean {
    return this.manifestExhaustive && !this.manifestEntries.has(this.normalizePath(path));
  }

  /** Lowercase, forward slashes, no leading slash, engine extensions mapped to ours. */
  normalizePath(path: string): string {
    const known = this.normalized.get(path);
    if (known !== undefined)
      return known;

    // Bounded so arbitrary generated paths cannot grow it forever; asset paths are a small fixed set.
    if (this.normalized.size >= 8192)
      this.normalized.clear();

    const normal = this.normalizeUncached(path);
    this.normalized.set(path, normal);
    return normal;
  }

  /** {@link normalizePath} without the memo. */
  private normalizeUncached(path: string): string {
    let p = path.trim().replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
    for (const [from, to] of Object.entries(EXTENSION_MAP)) {
      if (p.endsWith(from)) {
        p = p.slice(0, -from.length) + to;
        break;
      }
    }

    return p;
  }

  /** Cached resource handle for `path`, loading it on first request. */
  get<T extends Resource>(type: ResourceCtor<T>, path: string): T {
    const key = this.normalizePath(path);
    let resource = this.cache.get(key);

    if (!resource || !(resource instanceof type)) {
      resource = new type(key);
      this.cache.set(key, resource);
      void resource.startLoad();
    }

    return resource as T;
  }

  /** A cached handle if one exists, without loading. */
  peek<T extends Resource>(path: string): T | undefined {
    return this.cache.get(this.normalizePath(path)) as T | undefined;
  }

  /** Load a set of resources and wait for all of them (client loading screens). */
  async preload<T extends Resource>(type: ResourceCtor<T>, paths: Iterable<string>): Promise<T[]> {
    return Promise.all([...paths].map((p) => this.get(type, p).ready));
  }

  /** Every cached resource (editor asset browser, hot reload). */
  loaded(): Iterable<Resource> {
    return this.cache.values();
  }

  /** Reload a changed file if it is cached. */
  async reload(path: string): Promise<void> {
    await this.cache.get(this.normalizePath(path))?.reload();
  }

  /** Drop a cached handle so the next get() re-reads it. */
  evict(path: string): void {
    this.cache.delete(this.normalizePath(path));
  }

  /** Read and parse a JSON asset outside the cache (tools, editor). */
  async readJson<T = unknown>(path: string): Promise<T> {
    if (!this.provider)
      throw new Error("No asset provider");

    return Json.parse<T>(await this.provider.readText(this.normalizePath(path)));
  }
}

/** Process-wide asset cache (engine `ResourceLibrary`). */
export const ResourceLibrary = new ResourceLibraryImpl();
