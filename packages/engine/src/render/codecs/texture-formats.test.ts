import { describe, expect, it } from "vitest";
import { BasisFormat, chooseTranscodeTarget, textureByteSize, type CompressionSupport } from "./texture-formats.ts";

const BC: CompressionSupport = { bc: true, etc2: false, astc: false };
const MOBILE: CompressionSupport = { bc: false, etc2: true, astc: true };
const ETC2: CompressionSupport = { bc: false, etc2: true, astc: false };
const NONE: CompressionSupport = { bc: false, etc2: false, astc: false };

describe("chooseTranscodeTarget", () => {
  it("picks the smallest BC format that keeps the channels", () => {
    expect(chooseTranscodeTarget("rgb", "etc1s", true, BC, 1024, 1024).gpuFormat).toBe("bc1-rgba-unorm-srgb");
    expect(chooseTranscodeTarget("rgb", "uastc", true, BC, 1024, 1024).gpuFormat).toBe("bc7-rgba-unorm-srgb");
    expect(chooseTranscodeTarget("rgba", "etc1s", false, BC, 1024, 1024).gpuFormat).toBe("bc7-rgba-unorm");
    expect(chooseTranscodeTarget("r", "etc1s", false, BC, 1024, 1024)).toMatchObject({ gpuFormat: "bc4-r-unorm", basisFormat: BasisFormat.BC4_R, blockBytes: 8 });
    expect(chooseTranscodeTarget("xy", "uastc", false, BC, 1024, 1024)).toMatchObject({ gpuFormat: "bc5-rg-unorm", basisFormat: BasisFormat.BC5_RG, blockBytes: 16 });
  });

  it("treats a one-channel texture asked for as sRGB as colour", () => {
    expect(chooseTranscodeTarget("r", "etc1s", true, BC, 256, 256).gpuFormat).toBe("bc1-rgba-unorm-srgb");
  });

  it("falls back to ASTC, then ETC2, then uncompressed", () => {
    expect(chooseTranscodeTarget("rgb", "uastc", true, MOBILE, 512, 512).gpuFormat).toBe("astc-4x4-unorm-srgb");
    expect(chooseTranscodeTarget("xy", "uastc", false, MOBILE, 512, 512).gpuFormat).toBe("eac-rg11unorm");
    expect(chooseTranscodeTarget("rgb", "etc1s", false, ETC2, 512, 512).gpuFormat).toBe("etc2-rgb8unorm");
    expect(chooseTranscodeTarget("rgba", "etc1s", true, ETC2, 512, 512).gpuFormat).toBe("etc2-rgba8unorm-srgb");
    expect(chooseTranscodeTarget("rgb", "etc1s", true, NONE, 512, 512)).toMatchObject({ gpuFormat: "rgba8unorm-srgb", basisFormat: BasisFormat.RGBA32, blockSize: 1 });
  });

  it("repacks uncompressed normal maps and masks to their channels", () => {
    expect(chooseTranscodeTarget("xy", "uastc", false, NONE, 64, 64)).toMatchObject({ gpuFormat: "rg8unorm", repack: "ra", blockBytes: 2 });
    expect(chooseTranscodeTarget("r", "etc1s", false, NONE, 64, 64)).toMatchObject({ gpuFormat: "r8unorm", repack: "r", blockBytes: 1 });
  });

  it("keeps sizes that are not whole blocks uncompressed", () => {
    expect(chooseTranscodeTarget("rgb", "etc1s", false, BC, 6, 4).gpuFormat).toBe("rgba8unorm");
    expect(chooseTranscodeTarget("xy", "uastc", false, BC, 2, 2).gpuFormat).toBe("rg8unorm");
  });
});

describe("textureByteSize", () => {
  it("counts whole blocks down the mip chain", () => {
    // 8x8 BC1: 4 blocks + 1 block (4x4) + 1 block (2x2) + 1 block (1x1), 8 bytes each.
    expect(textureByteSize("bc1-rgba-unorm", 8, 8, 4)).toBe((4 + 1 + 1 + 1) * 8);
    expect(textureByteSize("rgba8unorm", 4, 4, 3)).toBe((16 + 4 + 1) * 4);
    expect(textureByteSize("bc7-rgba-unorm", 2048, 2048, 12)).toBe(5592432);
  });
});
