/**
 * The renderer's graphics settings, ported from the engine `engine/Sandbox.Engine/Systems/Render/Settings`
 * (`EffectQuality.cs`, `RenderSettings.PostProcess.cs`) and the convars `game/core/cfg/quality_profiles.json` sets
 * for each level (engine, MIT). Defaults are the engine's High preset.
 */

/** Engine `EffectQuality`: one ladder shared by the post-processing effects. */
export enum EffectQuality {
  /** The effect doesn't run at all. */
  Off = -1,
  /** The cheapest level. */
  Low = 0,
  /** The middle level. */
  Medium = 1,
  /** The default level. */
  High = 2,
}

/** Renderer-wide quality switches (engine `RenderSettings` and the convars behind it). */
export interface RenderSettings {
  /**
   * Screen-space reflections (`RenderSettings.ScreenSpaceReflectionQuality`). Every camera traces them; this only
   * picks the resolution or turns them off. SSR has no Medium rung, so Medium reads as Low.
   */
  screenSpaceReflectionQuality: EffectQuality;
  /** `r.shadows.contact.enabled`: screen-space contact shadows for directional lights with ContactShadows on. */
  contactShadows: boolean;
  /** `RenderSettings.AmbientOcclusionQuality`: how the AmbientOcclusion component runs, when a camera has one. */
  ambientOcclusionQuality: EffectQuality;
  /**
   * What screen-space reflections sample as last frame's colour.
   *
   * - `scene` (default) is the engine's: the camera's lit scene after opaque (`ScreenSpaceReflectionsPass.CaptureHistory`
   *   grabbing `LastFrameColor` with `Graphics.GrabFrameTexture`), so reflections show the geometry they hit. With a
   *   single camera rendering, the engine's SSR changes `mule_detail` by MAE 0.13 with no tint
   *   (reference captures).
   * - `clear` reproduces an engine artifact when several cameras render in one frame: `LastFrameColor` is a pooled
   *   temporary released at frame end, so a camera's history is really another camera's opaque frame, mostly that
   *   camera's #557685 clear colour, and glossy metal picks up a flat blue sheen. Here the history is filled with this
   *   camera's clear colour. It matched the multi-camera captures (`mule_detail` MAE 3.00 to 2.30) but not views
   *   where the other cameras' frames held geometry (`mule_into_sun` 0.78 to 1.27).
   */
  screenSpaceReflectionHistory: "scene" | "clear";
  /** Whether post-process Bloom runs (and receives the effects bloom layer). */
  bloom: boolean;
  /** Whether post-process Sharpen runs. */
  sharpen: boolean;
  /**
   * Maximum texture side length in texels (`MaxSide` in Borealis `TextureStreamer`).
   * KTX2 transcoding skips mips larger than this cap so Low/Medium presets save 2x-4x VRAM.
   */
  maxTextureDimension: number;
  /**
   * Soft VRAM ceiling in MiB for `TextureCache` LRU eviction of textures idle > 30s.
   * Set to 0 to disable automatic eviction.
   */
  textureVramBudgetMb: number;
  /**
   * Screen-space geometric error budget in pixels for mesh LOD selection (higher = more aggressive LODs).
   * Set to 0 to force LOD 0.
   */
  meshLodBias: number;
  /**
   * Screen-size culling threshold as a fraction of viewport size (e.g. 0.004 = 0.4%).
   * Set to 0 to disable screen-size culling.
   */
  sizeCullThreshold: number;
}

/** the engine's defaults: every effect on High (SSR at `r_ssr_downsample_ratio 2`). */
export function defaultRenderSettings(): RenderSettings {
  return {
    screenSpaceReflectionQuality: EffectQuality.High,
    contactShadows: true,
    ambientOcclusionQuality: EffectQuality.High,
    screenSpaceReflectionHistory: "scene",
    bloom: true,
    sharpen: true,
    maxTextureDimension: 4096,
    textureVramBudgetMb: 512,
    meshLodBias: 1.5,
    sizeCullThreshold: 0.004,
  };
}

/** Map a quality rung to a Borealis-style texture max-side cap (Low=512, Medium=1024, High=4096). */
export function maxTextureDimensionForQuality(quality: EffectQuality): number {
  switch (quality) {
    case EffectQuality.Off:
    case EffectQuality.Low:
      return 512;
    case EffectQuality.Medium:
      return 1024;
    default:
      return 4096;
  }
}

/** `RenderSettings.SsrLevel`: SSR has no Medium rung, so it reads as Low; unknown levels read as High. */
export function ssrLevel(quality: EffectQuality): EffectQuality {
  if (quality === EffectQuality.Medium)
    return EffectQuality.Low;

  return quality in EffectQuality ? quality : EffectQuality.High;
}

/** `r_ssr_downsample_ratio` for a quality level (quality_profiles.json): 0 off, 4 for Low, 2 for High. */
export function ssrDownsampleRatio(quality: EffectQuality): number {
  switch (ssrLevel(quality)) {
    case EffectQuality.Off:
      return 0;
    case EffectQuality.Low:
      return 4;
    default:
      return 2;
  }
}

/** Mips of the SSR result: compositing samples mip sqrt(roughness) * 4, so rougher surfaces get a blurrier one. */
export const SSR_REFLECTION_MIPS = 5;

/**
 * `ScreenSpaceReflectionsPass.Ratio`: the trace lands in mip log2(ratio), so only powers of two that fit the chain
 * line up. 0 when SSR is off.
 */
export function ssrRatio(downsampleRatio: number): number {
  if (downsampleRatio < 1)
    return 0;

  let pow2 = 1;
  while (pow2 < downsampleRatio)
    pow2 *= 2;

  return Math.min(pow2, 1 << (SSR_REFLECTION_MIPS - 1));
}
