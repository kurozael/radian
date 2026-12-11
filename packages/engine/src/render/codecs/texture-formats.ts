import type { CompiledTextureChannels } from "../../resources/compiled-assets.ts";

/** Which block-compressed texture families the GPU device was created with. */
export interface CompressionSupport {
  /** `texture-compression-bc`: BC1-7 (desktop). */
  bc: boolean;
  /** `texture-compression-etc2`: ETC2 / EAC (mobile, some integrated GPUs). */
  etc2: boolean;
  /** `texture-compression-astc`: ASTC (Apple, most mobile). */
  astc: boolean;
}

/** basist::transcoder_texture_format values used here. */
export const BasisFormat = {
  ETC1_RGB: 0,
  ETC2_RGBA: 1,
  BC1_RGB: 2,
  BC3_RGBA: 3,
  BC4_R: 4,
  BC5_RG: 5,
  BC7_RGBA: 6,
  ASTC_4x4_RGBA: 10,
  RGBA32: 13,
  ETC2_EAC_R11: 20,
  ETC2_EAC_RG11: 21,
} as const;

/** How a compiled texture is transcoded and uploaded on this device. */
export interface TranscodeTarget {
  /** basist::transcoder_texture_format to ask the transcoder for. */
  basisFormat: number;
  /** The GPU texture format the data uploads as. */
  gpuFormat: GPUTextureFormat;
  /** Block size in texels (1 for uncompressed formats). */
  blockSize: number;
  /** Bytes per block (per texel when uncompressed). */
  blockBytes: number;
  /**
   * Repack an RGBA32 transcode before upload: `r` keeps red (one byte per texel), `ra` keeps red and alpha as a
   * two-channel texel (normal maps stored as X in RGB, Y in alpha).
   */
  repack?: "r" | "ra";
}

/** Bytes per texel or block of every format {@link chooseTranscodeTarget} can return, for VRAM accounting. */
export function formatBlockInfo(format: GPUTextureFormat): { blockSize: number; blockBytes: number } {
  if (format.startsWith("bc1") || format.startsWith("bc4") || format === "etc2-rgb8unorm" || format === "etc2-rgb8unorm-srgb" || format === "eac-r11unorm")
    return { blockSize: 4, blockBytes: 8 };

  if (format.startsWith("bc") || format.startsWith("etc2") || format.startsWith("eac") || format.startsWith("astc-4x4"))
    return { blockSize: 4, blockBytes: 16 };

  if (format === "r8unorm")
    return { blockSize: 1, blockBytes: 1 };

  if (format === "rg8unorm")
    return { blockSize: 1, blockBytes: 2 };

  return { blockSize: 1, blockBytes: 4 };
}

/** Bytes a texture of `format` with a full mip chain from `width` x `height` occupies on the GPU. */
export function textureByteSize(format: GPUTextureFormat, width: number, height: number, mipLevelCount: number): number {
  const { blockSize, blockBytes } = formatBlockInfo(format);
  let total = 0;
  for (let level = 0; level < mipLevelCount; level++) {
    const w = Math.max(1, width >> level);
    const h = Math.max(1, height >> level);
    total += Math.ceil(w / blockSize) * Math.ceil(h / blockSize) * blockBytes;
  }

  return total;
}

/**
 * Pick the transcode target for a compiled texture: the smallest format that keeps the channels it holds, in
 * order BC (desktop), ASTC, ETC2, then uncompressed. `srgb` asks for the sRGB-decoding view of colour data.
 *
 * - Colour: BC1 for opaque ETC1S (it carries no more than BC1 can), BC7 for UASTC or alpha; ASTC 4x4; ETC2.
 * - One channel (`r`): BC4 or EAC R11, else R8. Asked for as sRGB it is treated as colour (no sRGB BC4 exists).
 * - Normal maps (`xy`): BC5 or EAC RG11, else RG8; never a four-channel format, so blue always samples 0.
 *
 * Mip 0 must be a whole number of 4x4 blocks for block compression; other sizes go uncompressed.
 */
export function chooseTranscodeTarget(channels: CompiledTextureChannels, codec: "etc1s" | "uastc", srgb: boolean, support: CompressionSupport, width: number, height: number): TranscodeTarget {
  const blockAligned = width % 4 === 0 && height % 4 === 0;
  const bc = support.bc && blockAligned;
  const etc2 = support.etc2 && blockAligned;
  const astc = support.astc && blockAligned;
  const suffix = srgb ? "-srgb" : "";

  if (channels === "xy") {
    if (bc)
      return { basisFormat: BasisFormat.BC5_RG, gpuFormat: "bc5-rg-unorm", blockSize: 4, blockBytes: 16 };

    if (etc2)
      return { basisFormat: BasisFormat.ETC2_EAC_RG11, gpuFormat: "eac-rg11unorm", blockSize: 4, blockBytes: 16 };

    return { basisFormat: BasisFormat.RGBA32, gpuFormat: "rg8unorm", blockSize: 1, blockBytes: 2, repack: "ra" };
  }

  if (channels === "r" && !srgb) {
    if (bc)
      return { basisFormat: BasisFormat.BC4_R, gpuFormat: "bc4-r-unorm", blockSize: 4, blockBytes: 8 };

    if (etc2)
      return { basisFormat: BasisFormat.ETC2_EAC_R11, gpuFormat: "eac-r11unorm", blockSize: 4, blockBytes: 8 };

    return { basisFormat: BasisFormat.RGBA32, gpuFormat: "r8unorm", blockSize: 1, blockBytes: 1, repack: "r" };
  }

  const alpha = channels === "rgba";
  if (bc) {
    if (codec === "etc1s" && !alpha)
      return { basisFormat: BasisFormat.BC1_RGB, gpuFormat: `bc1-rgba-unorm${suffix}`, blockSize: 4, blockBytes: 8 };

    return { basisFormat: BasisFormat.BC7_RGBA, gpuFormat: `bc7-rgba-unorm${suffix}`, blockSize: 4, blockBytes: 16 };
  }

  if (astc)
    return { basisFormat: BasisFormat.ASTC_4x4_RGBA, gpuFormat: `astc-4x4-unorm${suffix}`, blockSize: 4, blockBytes: 16 };

  if (etc2) {
    if (!alpha)
      return { basisFormat: BasisFormat.ETC1_RGB, gpuFormat: `etc2-rgb8unorm${suffix}`, blockSize: 4, blockBytes: 8 };

    return { basisFormat: BasisFormat.ETC2_RGBA, gpuFormat: `etc2-rgba8unorm${suffix}`, blockSize: 4, blockBytes: 16 };
  }

  return { basisFormat: BasisFormat.RGBA32, gpuFormat: `rgba8unorm${suffix}`, blockSize: 1, blockBytes: 4 };
}

/** The compression families `device` was created with. */
export function compressionSupport(device: GPUDevice): CompressionSupport {
  return {
    bc: device.features.has("texture-compression-bc"),
    etc2: device.features.has("texture-compression-etc2"),
    astc: device.features.has("texture-compression-astc"),
  };
}
