import { ResourceLibrary, type AssetProvider } from "./resource-library.ts";
import { COMPILED_MANIFEST_PATH, parseCompiledManifest, type CompiledAssetManifest } from "./compiled-assets.ts";
import { AssetDownloads, AssetFetchError } from "./downloads.ts";

/**
 * An asset pack: many small text assets in one file, so a browser fetches the prefabs, data, model and material
 * descriptors and phrase tables a session needs in one request instead of hundreds. Published builds write them
 * (`@radianengine/build`'s publish step) under content-hashed names; the boot config lists them.
 */
export interface AssetPackJson {
  /** {@link ASSET_PACK_VERSION}. */
  version: number;
  /** Asset path to the file's text. */
  files: Record<string, string>;
}

/** Pack format version; a client ignores packs of any other version. */
export const ASSET_PACK_VERSION = 1;

/** Options for {@link HttpAssetProvider}. */
export interface HttpAssetProviderOptions {
  /** Use compiled textures and meshes when the server has them (default true). */
  compiled?: boolean;
  /** Attempts per request before a transient failure (network error, 5xx) is given up on (default 3). */
  attempts?: number;
}

/** Wait `ms` milliseconds. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fetches assets over HTTP from a base URL (default `/assets/`), the browser's asset provider. Every request is
 * tracked by {@link AssetDownloads} (loading screens show its bytes) and retried on transient failures. Files from a
 * loaded {@link AssetPackJson pack} read without a request. URLs carry the manifest's content hash (`?v=`) when a
 * published manifest lists one, so hosts can cache them forever and a new build still fetches what changed.
 */
export class HttpAssetProvider implements AssetProvider {
  /** Where assets are served from, ending in a slash. */
  readonly baseUrl: string;

  /** Whether compiled assets are used when the server has them. */
  readonly useCompiled: boolean;

  /** Attempts per request. */
  private readonly attempts: number;

  /** The compiled-asset manifest request, made once. */
  private manifest: Promise<CompiledAssetManifest | null> | null = null;

  /** The compiled-asset manifest once read (from a pack as it loads, else when {@link compiled} resolves). */
  private manifestNow: CompiledAssetManifest | null = null;

  /** Text of every file from loaded packs, by asset path. */
  private readonly packed = new Map<string, string>();

  /** `options.compiled: false` ignores compiled assets and always loads sources. */
  constructor(baseUrl = "/assets/", options: HttpAssetProviderOptions = {}) {
    this.baseUrl = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
    this.useCompiled = options.compiled ?? true;
    this.attempts = Math.max(1, options.attempts ?? 3);
  }

  /** How many files loaded packs hold. */
  get packedFiles(): number {
    return this.packed.size;
  }

  /** Whether a loaded pack holds `path`. */
  hasPacked(path: string): boolean {
    return this.packed.has(ResourceLibrary.normalizePath(path));
  }

  /**
   * Download a pack (an absolute URL or one relative to the page) and serve its files from memory from then on.
   * `expectedBytes` is its size when known, for progress. Resolves with the number of files it held.
   */
  async loadPack(url: string, expectedBytes = 0): Promise<number> {
    const label = url.split(/[?#]/)[0].split("/").pop() || "pack.json";
    const { body } = await this.request(url, label, expectedBytes);
    const pack = JSON.parse(new TextDecoder().decode(body)) as Partial<AssetPackJson>;
    if (pack.version !== ASSET_PACK_VERSION || !pack.files || typeof pack.files !== "object")
      throw new Error(`${label} is not a version ${ASSET_PACK_VERSION} asset pack`);

    let count = 0;
    for (const [path, text] of Object.entries(pack.files)) {
      if (typeof text !== "string")
        continue;

      this.packed.set(ResourceLibrary.normalizePath(path), text);
      count++;
    }

    // A pack holding the compiled manifest makes it readable at once, so the first UI image already resolves to its
    // compiled variant.
    const manifest = this.useCompiled ? this.packed.get(COMPILED_MANIFEST_PATH) : undefined;
    if (manifest !== undefined && !this.manifestNow) {
      try {
        this.manifestNow = parseCompiledManifest(JSON.parse(manifest));
      } catch {
        // compiled() reports it as missing.
      }
    }

    return count;
  }

  /** The compiled-asset manifest (`_compiled/manifest.json`, from a pack when one holds it), or null when there is none. */
  compiled(): Promise<CompiledAssetManifest | null> {
    this.manifest ??= !this.useCompiled
      ? Promise.resolve(null)
      : this.readText(COMPILED_MANIFEST_PATH)
          .then((text) => parseCompiledManifest(JSON.parse(text)))
          .catch(() => null)
          .then((manifest) => (this.manifestNow = manifest));

    return this.manifest;
  }

  /** The compiled-asset manifest if it has been read, else null (see {@link compiled}). */
  compiledNow(): CompiledAssetManifest | null {
    return this.manifestNow;
  }

  /** URL of an asset, with `?v=<hash>` when the manifest lists its content hash. */
  url(path: string): string {
    const clean = path.replace(/^\/+/, "");
    const hash = ResourceLibrary.manifestEntry(clean)?.hash;
    const url = this.baseUrl + clean.split("/").map(encodeURIComponent).join("/");
    return hash ? `${url}?v=${hash}` : url;
  }

  /** An asset's text: from a pack when one holds it, else fetched. */
  async readText(path: string): Promise<string> {
    const packed = this.packed.get(ResourceLibrary.normalizePath(path));
    if (packed !== undefined)
      return packed;

    return new TextDecoder().decode(await this.readBinary(path));
  }

  /** An asset's bytes. */
  async readBinary(path: string): Promise<ArrayBuffer> {
    const packed = this.packed.get(ResourceLibrary.normalizePath(path));
    if (packed !== undefined)
      return new TextEncoder().encode(packed).buffer as ArrayBuffer;

    const { body } = await this.request(this.url(path), path, ResourceLibrary.manifestEntry(path)?.size ?? 0);
    return body;
  }

  /** Fetch with download tracking, retrying transient failures with a growing pause. */
  private async request(url: string, path: string, expectedBytes: number): Promise<{ body: ArrayBuffer }> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await AssetDownloads.fetch(url, path, expectedBytes);
      } catch (error) {
        const transient = error instanceof AssetFetchError ? error.transient : true;
        if (!transient || attempt >= this.attempts)
          throw error;

        await delay(400 * attempt * attempt);
      }
    }
  }
}
