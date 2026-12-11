import type { Scene } from "../../core/scene.ts";
import type { GameObject } from "../../core/gameobject.ts";
import type { Vector3 } from "../../math/vector3.ts";
import type { Rotation } from "../../math/rotation.ts";
import { Bloom, Sharpen, type BasePostProcess } from "../../components/post-processing.ts";
import type { TextureCache } from "../textures.ts";
import { BloomEffect, warmBloomPipelines } from "./bloom.ts";
import { DepthOfFieldEffect } from "./depth-of-field.ts";
import type { PostEffect } from "./effect.ts";
import { createSimpleEffects, warmAfterPostPipelines } from "./effects.ts";
import { PostFrame, RenderStage, type PostLighting } from "./frame.ts";
import { PostGpu } from "./gpu.ts";
import { PostProcessStack } from "./post-stack.ts";
import { MaterialPostEffects } from "./material-blit.ts";
import { ExposureState, TonemappingEffect, renderTonemap, warmTonemapPipelines } from "./tonemapping.ts";
import { VolumetricFogRenderer } from "./volumetric-fog.ts";
import { POST_PRELUDE_WGSL } from "./wgsl.ts";

/**
 * Copies the display-referred buffer to the swap chain, sRGB-encoding when the swap chain format does not and
 * applying subtle post-gamma <= 0.5 LSB Interleaved Gradient Noise dithering to prevent 8-bit banding on dark
 * gradients without adding linear-HDR grain.
 */
const PRESENT_WGSL = /* wgsl */ `
${POST_PRELUDE_WGSL}

struct PresentParams {
  // x: 1 to encode sRGB and apply <= 0.5 LSB post-gamma dithering in the shader.
  settings: vec4f,
};

@group(0) @binding(0) var<uniform> p: PresentParams;
@group(0) @binding(1) var source: texture_2d<f32>;

@fragment fn present(in: ScreenOut) -> @location(0) vec4f {
  let c = saturate(textureLoad(source, vec2u(in.position.xy), 0).rgb);
  if (p.settings.x > 0.5) {
    let ign = fract(52.9829189 * fract(dot(in.position.xy, vec2f(0.06711056, 0.00583715))));
    let dither = (ign - 0.5) / 255.0;
    let srgb = linearToSrgb(c);
    return vec4f(saturate(srgb + vec3f(dither) * step(vec3f(1e-5), srgb)), 1.0);
  }
  return vec4f(c, 1.0);
}
`;

/** One view to post process. */
export interface PostProcessInput {
  /** Scene being rendered. */
  scene: Scene;
  /** GameObject whose post process components apply (the camera's, when its EnablePostProcessing is on). */
  effectsFrom: GameObject | null;
  /**
   * Whether the scene's post process volumes apply too (default true). engine adds them to a camera's stack only when
   * the camera post processes at all.
   */
  volumes?: boolean;
  /** Identity for per-camera history (auto exposure, last view-projection): the camera or its GameObject. */
  historyKey: object;
  /**
   * The view is a camera with its post processing off. Its auto exposure keeps running on the settings its
   * Tonemapping effect last gave it, as the engine's `CameraComponent.AutoExposure` and native tonemap system do, without
   * being applied to this frame.
   */
  keepExposure?: boolean;
  /** Resolved single-sample HDR colour of the main pass. */
  color: GPUTexture;
  /** Resolved single-sample depth of the main pass, or null. */
  depth: GPUTexture | null;
  /** The effects bloom layer (bloom-flagged particles, sprites and lines) for Bloom to add, or null. */
  bloomLayer?: GPUTextureView | null;
  /** Swap chain view to present into. */
  output: GPUTextureView;
  /** Camera position. */
  position: Vector3;
  /** Camera rotation. */
  rotation: Rotation;
  /** Vertical FOV in degrees. */
  verticalFov: number;
  /** Near plane. */
  zNear: number;
  /** Camera-relative view-projection (column-major, as uploaded to the frame uniform). */
  viewProjection: Float32Array;
  /** Its inverse. */
  inverseViewProjection: Float32Array;
  /** The sun as the main pass lit it. */
  lighting: PostLighting;
  /** Game time in seconds. */
  time: number;
  /** Real seconds since the last frame. */
  deltaTime: number;
}

/** What a camera carries between frames. */
interface ViewHistory {
  /** Auto exposure. */
  exposure: ExposureState;
  /** Last frame's camera-relative view-projection. */
  viewProjection: Float32Array;
  /** Last frame's camera position. */
  position: [number, number, number] | null;
}

/**
 * The post-processing pipeline, structured like the engine's `PostProcessSystem` and render stages (MIT): gather the
 * camera's weighted effects ({@link PostProcessStack}), let each effect type schedule passes into its stage, then run
 * AfterTransparent and BeforePostProcess in HDR, measure auto exposure, tonemap (or copy) into the 8-bit sRGB
 * display buffer, run AfterPostProcess, and present.
 *
 * Effects for custom `BasePostProcess` components can be added with {@link register}.
 */
export class PostProcessPipeline {
  /** Effects by component type. */
  readonly effects = new Map<Function, PostEffect>();

  /**
   * Volumetric fog (scene-wide, not a post process component). The renderer builds and composites it inside the main
   * pass, before translucency, so translucent surfaces fog themselves at their own depth.
   */
  readonly fog = new VolumetricFogRenderer();

  /** Master switch, like the engine's `r_postprocess`; the tonemap still runs (as a plain copy) when off. */
  enabled = true;

  /** Whether {@link Bloom} components run in this pipeline. */
  bloomEnabled = true;

  /** Whether {@link Sharpen} components run in this pipeline. */
  sharpenEnabled = true;

  /** Device helpers. */
  private readonly gpu: PostGpu;
  /** Per-view state, reused every view. */
  private readonly frame: PostFrame;
  /** The weighted effect groups for the current view. */
  private readonly stack = new PostProcessStack();
  /** The tonemapping effect, which also measures auto exposure. */
  private readonly tonemapping = new TonemappingEffect();
  /** Effects without a built-in renderer: their own `render` blits post process materials. */
  private readonly materialEffects = new MaterialPostEffects();
  /** Per-camera history. */
  private readonly histories = new WeakMap<object, ViewHistory>();
  /** Reusable camera-delta vector for {@link scratchFrameInput}. */
  private readonly scratchCameraDelta: [number, number, number] = [0, 0, 0];
  /** Reusable per-frame post input object, avoiding per-frame allocations. */
  private readonly scratchFrameInput = {
    scene: null as unknown as Scene,
    color: null as unknown as GPUTexture,
    depth: null as GPUTexture | null,
    bloomLayer: null as GPUTextureView | null,
    view: {
      position: null as unknown as Vector3,
      rotation: null as unknown as Rotation,
      verticalFov: 0,
      zNear: 0,
      viewProjection: null as unknown as Float32Array,
      inverseViewProjection: null as unknown as Float32Array,
      previousViewProjection: null as unknown as Float32Array,
      cameraDelta: null as unknown as [number, number, number],
    },
    lighting: null as unknown as PostLighting,
    time: 0,
    deltaTime: 0,
  };

  constructor(device: GPUDevice, private readonly outputFormat: GPUTextureFormat, textures: TextureCache) {
    this.gpu = new PostGpu(device);
    this.frame = new PostFrame(this.gpu, textures);
    this.scratchFrameInput.view.cameraDelta = this.scratchCameraDelta;
    this.register(this.tonemapping);
    this.register(new BloomEffect());
    this.register(new DepthOfFieldEffect());
    for (const effect of createSimpleEffects())
      this.register(effect);

    // Prewarm core post-processing pipelines asynchronously on boot so first rendered frames never stall.
    void this.prewarmPipelines().catch(() => {});
  }

  /** Asynchronously prewarm core bloom, tonemap, exposure histogram, AfterPostProcess, and present pipelines. */
  prewarmPipelines(): Promise<unknown> {
    return Promise.all([
      warmBloomPipelines(this.gpu),
      warmTonemapPipelines(this.gpu, this.outputFormat),
      warmAfterPostPipelines(this.gpu, this.outputFormat),
      this.gpu.renderPipelineAsync(`present-${this.outputFormat}`, {
        code: PRESENT_WGSL,
        entry: "present",
        bindings: ["texture-unfilterable"],
        format: this.outputFormat,
      }),
    ]);
  }

  /** Render `effect.type` components with `effect` (replacing any built-in renderer for that type). */
  register<T extends BasePostProcess>(effect: PostEffect<T>): void {
    this.effects.set(effect.type, effect as unknown as PostEffect);
  }

  /** The history for a camera, created on first use. */
  private history(key: object, viewProjection: Float32Array): ViewHistory {
    let history = this.histories.get(key);
    if (!history) {
      history = { exposure: new ExposureState(), viewProjection: new Float32Array(viewProjection), position: null };
      this.histories.set(key, history);
    }

    return history;
  }

  /** Record every post pass for one view into `encoder`, ending with the swap chain write. */
  render(encoder: GPUCommandEncoder, input: PostProcessInput): void {
    const gpu = this.gpu;
    const frame = this.frame;
    gpu.uniforms.begin();

    const history = this.history(input.historyKey, input.viewProjection);
    const delta = this.scratchCameraDelta;
    if (history.position) {
      delta[0] = input.position.x - history.position[0];
      delta[1] = input.position.y - history.position[1];
      delta[2] = input.position.z - history.position[2];
    } else {
      delta[0] = 0;
      delta[1] = 0;
      delta[2] = 0;
    }

    const fi = this.scratchFrameInput;
    fi.scene = input.scene;
    fi.color = input.color;
    fi.depth = input.depth;
    fi.bloomLayer = input.bloomLayer ?? null;
    fi.view.position = input.position;
    fi.view.rotation = input.rotation;
    fi.view.verticalFov = input.verticalFov;
    fi.view.zNear = input.zNear;
    fi.view.viewProjection = input.viewProjection;
    fi.view.inverseViewProjection = input.inverseViewProjection;
    fi.view.previousViewProjection = history.viewProjection;
    fi.lighting = input.lighting;
    fi.time = input.time;
    fi.deltaTime = input.deltaTime;
    frame.reset(encoder, fi);

    this.stack.collect(input.volumes === false ? null : input.scene, this.enabled ? input.effectsFrom : null, input.position);
    this.materialEffects.begin();
    for (let i = 0; i < this.stack.count; i++) {
      const group = this.stack.groups[i];
      const ctor = group[0].effect.constructor;
      if (ctor === Bloom && !this.bloomEnabled)
        continue;
      if (ctor === Sharpen && !this.sharpenEnabled)
        continue;

      const effect = this.effects.get(ctor);
      if (effect)
        effect.build(frame, group);
      else
        this.materialEffects.build(frame, group, input.effectsFrom);
    }

    const exposure = history.exposure;
    if (frame.exposureSettings)
      exposure.copySettings(frame.exposureSettings);
    else if (!input.keepExposure)
      exposure.settings = null;

    const exposureSettings = frame.exposureSettings ?? exposure.settings;
    frame.exposure = TonemappingEffect.updateExposure(exposure, exposureSettings, input.deltaTime);

    frame.runStage(RenderStage.AfterTransparent);
    frame.runStage(RenderStage.BeforePostProcess);

    // Engine measures exposure between BeforePostProcess and Tonemapping; the result steers later frames.
    if (exposureSettings)
      this.tonemapping.measure(frame, exposure, frame.color);

    // When no AfterPostProcess effects are scheduled, let Tonemapping write straight into the swap chain to skip a
    // full-screen present copy pass. Otherwise hand directOutput to AfterPostProcess so its final pass (ColorGrading
    // or Sharpen) fuses sRGB encoding + IGN dither directly into the swap chain.
    const hasAfterPost = frame.hasStage(RenderStage.AfterPostProcess);
    if (!hasAfterPost) {
      frame.directOutput = input.output;
      frame.directOutputFormat = this.outputFormat;
    }

    frame.runStage(RenderStage.Tonemapping);
    if (!frame.isDisplayReferred)
      renderTonemap(frame, 0, 0, 1);

    if (hasAfterPost) {
      frame.directOutput = input.output;
      frame.directOutputFormat = this.outputFormat;
    }
    frame.runStage(RenderStage.AfterPostProcess);
    if (!frame.presented)
      this.present(frame, input.output);

    // Reclaim pooled post textures idle for >= 12 frames (with fine-grained bind group invalidation).
    frame.evictIdleTextures();

    gpu.uniforms.flush();
    history.viewProjection.set(input.viewProjection);
    if (history.position) {
      history.position[0] = input.position.x;
      history.position[1] = input.position.y;
      history.position[2] = input.position.z;
    } else {
      history.position = [input.position.x, input.position.y, input.position.z];
    }
  }

  /** Copy the display-referred buffer to the swap chain. */
  private present(frame: PostFrame, output: GPUTextureView): void {
    const u = frame.uniforms(16);
    u.f[u.base] = this.outputFormat.endsWith("-srgb") ? 0 : 1;
    const pipeline = this.gpu.renderPipeline(`present-${this.outputFormat}`, { code: PRESENT_WGSL, entry: "present", bindings: ["texture-unfilterable"], format: this.outputFormat });
    this.gpu.fullscreen(frame.encoder, "present", pipeline, u.offset, [frame.color], output);
  }

  /** Release GPU resources. */
  destroy(): void {
    this.frame.destroy();
  }
}
