/**
 * Compiled assets: GPU-ready variants of source assets (the engine's `_c` files). Textures become Basis Universal KTX2,
 * meshes become meshopt-compressed GLBs and UI images become web images sized for the screen (opaque ones JPEG, the
 * rest PNG); the source PNG/JPG/GLB stays the editable original. A manifest maps
 * each source path to its compiled file. The dev servers build it from the `.cache/compiled` cache, and a published
 * client ships it next to the compiled files.
 */

/** Folder under the assets root that compiled files are served from. Mirrored in tools/build/index.mjs. */
export const COMPILED_FOLDER = "_compiled";

/** The manifest's asset path. */
export const COMPILED_MANIFEST_PATH = `${COMPILED_FOLDER}/manifest.json`;

/** Manifest format version; a client ignores manifests of any other version. */
export const COMPILED_MANIFEST_VERSION = 1;

/**
 * What a compiled texture holds, which picks its GPU format at load:
 * - `rgb` / `rgba`: colour, with or without alpha;
 * - `r`: one channel (greyscale masks), red only on the GPU;
 * - `xy`: a tangent-space normal map stored as X in RGB and Y in alpha, loaded as a two-channel texture whose blue
 *   samples as 0 (the shader rebuilds Z).
 */
export type CompiledTextureChannels = "rgb" | "rgba" | "r" | "xy";

/** One compiled texture. */
export interface CompiledTextureEntry {
  /** Compiled KTX2 file, relative to the assets root. */
  file: string;
  /** Basis Universal codec the file was encoded with. */
  codec: "etc1s" | "uastc";
  /** Channel layout. */
  channels: CompiledTextureChannels;
  /** Size of mip 0. */
  width: number;
  /** Size of mip 0. */
  height: number;
  /** Bytes of the compiled file. */
  bytes: number;
}

/** One compiled mesh. */
export interface CompiledMeshEntry {
  /** Compiled GLB, relative to the assets root. */
  file: string;
  /** Bytes of the compiled file. */
  bytes: number;
}

/** One compiled UI image: what `<img>` and stylesheet `url()` load in place of the source. */
export interface CompiledImageEntry {
  /** Compiled PNG or JPEG, relative to the assets root. */
  file: string;
  /** Pixel size after any downscale. */
  width: number;
  /** Pixel size after any downscale. */
  height: number;
  /** Bytes of the compiled file. */
  bytes: number;
}

/** Source asset path (normalized) to compiled variant. */
export interface CompiledAssetManifest {
  /** {@link COMPILED_MANIFEST_VERSION}. */
  version: number;
  /** Compiled textures by source path. */
  textures: Record<string, CompiledTextureEntry>;
  /** Compiled meshes by source path. */
  meshes: Record<string, CompiledMeshEntry>;
  /** Compiled UI images by source path (absent in manifests from before UI images were compiled). */
  images?: Record<string, CompiledImageEntry>;
}

/** Validate parsed manifest JSON, returning null when it is not a manifest this client understands. */
export function parseCompiledManifest(json: unknown): CompiledAssetManifest | null {
  if (!json || typeof json !== "object")
    return null;

  const manifest = json as Partial<CompiledAssetManifest>;
  if (manifest.version !== COMPILED_MANIFEST_VERSION || typeof manifest.textures !== "object" || typeof manifest.meshes !== "object")
    return null;

  return { version: manifest.version, textures: manifest.textures ?? {}, meshes: manifest.meshes ?? {}, images: manifest.images && typeof manifest.images === "object" ? manifest.images : {} };
}
