import { Log } from "../core/log.ts";
import { ResourceLibrary } from "./resource-library.ts";
import { AssetDownloads } from "./downloads.ts";
import type { CompiledAssetManifest } from "./compiled-assets.ts";
import { ContentInstall } from "./content-install.ts";

/** Options for {@link AssetPrefetch.prefetch}. */
export interface PrefetchOptions {
  /** Fetch priority hint (default `low`, so prefetching never slows what is being drawn). */
  priority?: "low" | "high" | "auto";
  /** Files fetched at once (default 4). */
  concurrency?: number;
}

/** Asset references found in JSON: any string ending in an asset extension (engine ones included). */
const ASSET_REFERENCE = /\.(model|vmdl|mat|vmat|prefab|scene|sound|vsnd|png|jpe?g|tga|vtex|glb|wav|mp3|ogg|ktx2)$/i;

/** Descriptors whose references are followed. */
const DESCRIPTOR = /\.(model|mat|prefab|scene|sound)$/;

/** Collect every string in a JSON value that names an asset. */
function references(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    if (ASSET_REFERENCE.test(value) && !value.includes("://"))
      out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value)
      references(item, out);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value))
      references(item, out);
  }
}

/**
 * Prefetching: download what a view will need before it is shown, without building it. Given prefabs, scenes,
 * models, materials or sounds, {@link dependencies} follows their references (a prefab's models, a model's mesh and
 * materials, a material's textures, a sound event's files) to the files the renderer and the audio engine will fetch,
 * compiled variants preferred, and {@link prefetch} downloads them at low priority into the browser's cache, tracked by
 * {@link AssetDownloads}. Loading them later then needs no network. A game uses it for the next likely view (the
 * hangar while the player picks a character, the destination system during a warp).
 */
class AssetPrefetchImpl {
  /** URLs already fetched (or being fetched) this session. */
  private readonly fetched = new Set<string>();

  /**
   * The files `paths` lead to, as asset paths the provider can fetch: binary files (compiled variants where the build
   * has them) and the descriptors themselves.
   */
  async dependencies(paths: Iterable<string>): Promise<string[]> {
    const provider = ResourceLibrary.provider;
    if (!provider)
      return [];

    const compiled: CompiledAssetManifest | null = (await provider.compiled?.()) ?? null;
    const seen = new Set<string>();
    const files = new Set<string>();
    const queue = [...paths].map((p) => ResourceLibrary.normalizePath(p));

    while (queue.length > 0) {
      const path = queue.pop()!;
      if (!path || seen.has(path))
        continue;

      seen.add(path);
      if (!DESCRIPTOR.test(path)) {
        files.add(compiled?.textures[path]?.file ?? compiled?.meshes[path]?.file ?? path);
        continue;
      }

      files.add(path);
      let json: unknown;
      try {
        json = JSON.parse(await provider.readText(path));
      } catch {
        // A missing descriptor has nothing to follow.
        continue;
      }

      const found: string[] = [];
      references(json, found);
      for (const reference of found)
        queue.push(ResourceLibrary.normalizePath(reference));
    }

    return [...files];
  }

  /**
   * Download everything `paths` lead to (see {@link dependencies}) into the browser's cache, a few files at a time.
   * Files this session already fetched are skipped, and everything is once the content install has put the whole game
   * on the device. Failures are logged, not thrown. Resolves with what was fetched.
   */
  async prefetch(paths: Iterable<string>, options: PrefetchOptions = {}): Promise<{ files: number; bytes: number }> {
    const provider = ResourceLibrary.provider;
    if (!provider?.url || ContentInstall.complete)
      return { files: 0, bytes: 0 };

    const files = await this.dependencies(paths);
    const compiled = (await provider.compiled?.()) ?? null;
    const sizes = new Map<string, number>();
    if (compiled) {
      for (const entry of Object.values(compiled.textures))
        sizes.set(entry.file, entry.bytes);
      for (const entry of Object.values(compiled.meshes))
        sizes.set(entry.file, entry.bytes);
    }

    // Descriptors held in a pack need no request; everything else is fetched once.
    const packed = (provider as { hasPacked?: (path: string) => boolean }).hasPacked;
    const todo = files.filter((file) => !packed?.call(provider, file)).map((file) => ({ file, url: provider.url!(file) })).filter(({ url }) => !this.fetched.has(url));
    for (const { url } of todo)
      this.fetched.add(url);

    let bytes = 0;
    let count = 0;
    const init = { priority: options.priority ?? "low" } as RequestInit;
    const worker = async () => {
      for (let next = todo.shift(); next; next = todo.shift()) {
        try {
          const { body } = await AssetDownloads.fetch(next.url, next.file, sizes.get(next.file) ?? ResourceLibrary.manifestEntry(next.file)?.size ?? 0, init);
          bytes += body.byteLength;
          count++;
        } catch (error) {
          this.fetched.delete(next.url);
          Log.warning(`Prefetch of ${next.file} failed: ${error instanceof Error ? error.message : error}`);
        }
      }
    };

    await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 4) }, worker));
    return { files: count, bytes };
  }

  /** Forget what was fetched (tests). */
  reset(): void {
    this.fetched.clear();
  }
}

/** Process-wide prefetcher. */
export const AssetPrefetch = new AssetPrefetchImpl();
