import { Log } from "../../core/log.ts";
import type { GameObject } from "../../core/gameobject.ts";
import type { Material } from "../../resources/assets.ts";
import { CameraComponent } from "../../components/rendering.ts";
import { RenderStage, type BasePostProcess, type PostProcessContext } from "../../components/post-processing.ts";
import type { RenderAttributes } from "../../components/render-attributes.ts";
import { blendStateFor, ShaderRegistry, type CompiledShaderInfo } from "../shader-registry.ts";
import { materialParamsFloats, packAttributeSlots, packMaterialParams } from "../material-values.ts";
import { PostMaterialFrameLayout } from "../shaders/post-material.ts";
import type { PostFrame } from "./frame.ts";
import type { PostBinding, PostResource } from "./gpu.ts";
import type { WeightedEffect } from "./post-stack.ts";
import { POST_PRELUDE_WGSL } from "./wgsl.ts";

/** Copies the frame before a blended backbuffer blit draws over it. */
const COPY_WGSL = /* wgsl */ `
${POST_PRELUDE_WGSL}

@group(0) @binding(0) var<uniform> unused: vec4f;
@group(0) @binding(1) var source: texture_2d<f32>;

@fragment fn copy(in: ScreenOut) -> @location(0) vec4f {
  return textureLoad(source, vec2u(in.position.xy), 0);
}
`;

/** Bindings of a post process material before its textures (see `shaders/post-material.ts`). */
const MATERIAL_BINDINGS: readonly PostBinding[] = ["storage-read", "storage-read", "texture", "sampler", "texture-depth", "sampler"];

/** Hardware additive blend for postprocess blits: adds RGB directly onto the target while preserving alpha. */
const POST_ADDITIVE_BLEND: GPUBlendState = {
  color: { srcFactor: "one", dstFactor: "one", operation: "add" },
  alpha: { srcFactor: "zero", dstFactor: "one", operation: "add" },
};

/** Returns true when `next` differs from the previously uploaded `prev` buffer. */
function floatsDiffer(next: Float32Array, prev: Float32Array): boolean {
  if (prev.length !== next.length)
    return true;
  for (let i = 0; i < next.length; i++)
    if (next[i] !== prev[i])
      return true;
  return false;
}

/** The post stages that run, in frame order. Blits for other engine stages run in the nearest earlier one. */
const RUNNABLE_STAGES = [RenderStage.AfterTransparent, RenderStage.BeforePostProcess, RenderStage.Tonemapping, RenderStage.AfterPostProcess];

/** One scheduled blit and the GPU buffers it reuses frame to frame. */
class MaterialBlit {
  /** The material drawn. */
  material!: Material;
  /** Its post process shader. */
  info!: CompiledShaderInfo;
  /** The attributes it reads. */
  attributes!: RenderAttributes;
  /** Read the frame through "ColorBuffer". */
  wantsBackbuffer = false;
  /** Debug name. */
  name = "";
  /** `MaterialParams` storage buffer. */
  params: GPUBuffer | null = null;
  /** The `postObject` Instance storage buffer. */
  object: GPUBuffer | null = null;
  /** CPU staging for {@link params}. */
  paramsData = new Float32Array(4);
  /** Last uploaded copy of {@link paramsData} so static params skip per-frame queue.writeBuffer calls. */
  paramsUploaded = new Float32Array(0);
  /** CPU staging for {@link object}. */
  objectData = new Float32Array(24);
  /** Last uploaded copy of {@link objectData} so unchanged instance attributes skip writeBuffer. */
  objectUploaded = new Float32Array(0);
  /** Reusable resource array for bind group lookup. */
  readonly resources: PostResource[] = [];
  /** The scheduled pass, bound once so scheduling allocates no closures. */
  readonly run: (frame: PostFrame) => void;

  /** Create a blit slot that draws through `effects`. */
  constructor(effects: MaterialPostEffects) {
    this.run = (frame) => effects.draw(frame, this);
  }
}

/**
 * Draws the post process components the pipeline has no built-in renderer for, the way engine runs a custom
 * `BasePostProcess`: the first component of each type builds (`render`), and every material it `blit`s is drawn as a
 * fullscreen pass with its post process shader (`ShaderDefinition.kind = "postprocess"`), the effect's attributes and,
 * for backbuffer blits, the frame so far as `g_tColorBuffer`.
 */
export class MaterialPostEffects {
  /** The context handed to `BasePostProcess.build`, reused every build. */
  private readonly context: PostProcessContext = { camera: null, components: [], blits: [] };
  /** Blit slots; the first {@link used} are scheduled this view. */
  private readonly slots: MaterialBlit[] = [];
  /** Slots used this view. */
  private used = 0;
  /** Unique ids for compiled shaders, so a hotloaded shader gets new pipelines. */
  private readonly shaderIds = new WeakMap<CompiledShaderInfo, number>();
  /** Next shader id. */
  private nextShaderId = 1;
  /** The post process shader each name draws with: the newest one that compiled. */
  private readonly live = new Map<string, CompiledShaderInfo>();
  /** Hotloaded shaders being validated (or that failed to). */
  private readonly pending = new WeakSet<CompiledShaderInfo>();
  /** Materials already reported as not having a post process shader. */
  private readonly reported = new WeakSet<Material>();
  /** Depth bound when the main pass provides none. */
  private fallbackDepth: GPUTextureView | null = null;
  /** Cached binding layouts indexed by extra material texture count. */
  private readonly bindingsByTexCount: Array<readonly PostBinding[]> = [MATERIAL_BINDINGS];
  /** Cached pipeline blend-key suffix per compiled shader info to avoid JSON.stringify every frame. */
  private readonly blendKeys = new WeakMap<CompiledShaderInfo, string>();
  /** Reusable single-element resource array for the backbuffer copy pass. */
  private readonly scratchCopyRes: [PostResource] = [null as unknown as PostResource];

  /** Start a view: forget last view's blits. */
  begin(): void {
    this.used = 0;
  }

  /** Build the group's first effect for the camera on `owner` and schedule its blits. */
  build(frame: PostFrame, group: readonly WeightedEffect[], owner: GameObject | null): void {
    const context = this.context;
    context.camera = owner?.getComponent(CameraComponent) ?? null;
    context.components = group as ReadonlyArray<{ effect: BasePostProcess; weight: number }>;
    context.blits.length = 0;
    group[0].effect.build(context);

    for (const blit of context.blits) {
      const material = blit.mode.material;
      if (!material?.isLoaded)
        continue;

      const info = ShaderRegistry.resolve(material.shader);
      if (info.definition.kind !== "postprocess") {
        if (!this.reported.has(material)) {
          this.reported.add(material);
          Log.warning(`${blit.debugName}: ${material.shader} is not a post process shader`);
        }

        continue;
      }

      let slot = this.slots[this.used];
      if (!slot) {
        slot = new MaterialBlit(this);
        this.slots.push(slot);
      }

      this.used++;
      slot.material = material;
      slot.info = this.liveShader(info, frame.device);
      slot.attributes = blit.attributes;
      slot.wantsBackbuffer = blit.mode.wantsBackbuffer;
      slot.name = blit.debugName;

      // Later engine stages (UI, AfterUI) run after the stage they collapse into, keeping their relative order.
      const stage = blit.mode.renderStage;
      let runnable = RUNNABLE_STAGES[0];
      for (const candidate of RUNNABLE_STAGES)
        if (stage >= candidate)
          runnable = candidate;

      frame.insert(runnable, blit.mode.order + (stage - runnable) * 1000, blit.debugName, slot.run);
    }
  }

  /** Record one blit. */
  draw(frame: PostFrame, blit: MaterialBlit): void {
    const gpu = frame.gpu;
    const device = frame.device;
    const info = blit.info;
    const def = info.definition;

    const paramFloats = materialParamsFloats(def);
    if (blit.paramsData.length !== paramFloats)
      blit.paramsData = new Float32Array(paramFloats);

    if (!blit.params || blit.params.size !== paramFloats * 4) {
      blit.params?.destroy();
      blit.params = device.createBuffer({ label: `${blit.name} params`, size: paramFloats * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      blit.paramsUploaded = new Float32Array(0);
    }

    const objectFloats = info.instanceStride / 4;
    if (blit.objectData.length !== objectFloats)
      blit.objectData = new Float32Array(objectFloats);

    if (!blit.object || blit.object.size !== info.instanceStride) {
      blit.object?.destroy();
      blit.object = device.createBuffer({ label: `${blit.name} object`, size: info.instanceStride, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      blit.objectUploaded = new Float32Array(0);
    }

    packMaterialParams(def, blit.material, blit.paramsData);
    if (floatsDiffer(blit.paramsData, blit.paramsUploaded)) {
      if (blit.paramsUploaded.length !== paramFloats)
        blit.paramsUploaded = new Float32Array(paramFloats);
      blit.paramsUploaded.set(blit.paramsData);
      device.queue.writeBuffer(blit.params, 0, blit.paramsData);
    }

    const object = blit.objectData;
    object.fill(0, 0, 24);
    object[0] = object[5] = object[10] = object[15] = 1;
    object[16] = object[17] = object[18] = object[19] = 1;
    packAttributeSlots(info, blit.attributes, blit.material, object, 0);
    if (floatsDiffer(object, blit.objectUploaded)) {
      if (blit.objectUploaded.length !== objectFloats)
        blit.objectUploaded = new Float32Array(objectFloats);
      blit.objectUploaded.set(object);
      device.queue.writeBuffer(blit.object, 0, object);
    }

    const L = PostMaterialFrameLayout;
    const u = frame.uniforms(L.size * 4);
    const f = u.f, base = u.base;
    const view = frame.input.view;
    const lighting = frame.input.lighting;
    const forward = view.rotation.forward;
    f.set(view.viewProjection, base + L.viewProj);
    f.set(view.inverseViewProjection, base + L.invViewProj);
    f.set(lighting.sunDirection, base + L.sunDirection);
    f[base + L.sunDirection + 3] = (lighting.sunDirection[0] !== 0 || lighting.sunDirection[1] !== 0 || lighting.sunDirection[2] !== 0) ? 1 : 0;
    f.set(lighting.sunColor, base + L.sunColor);
    f[base + L.viewport] = frame.width;
    f[base + L.viewport + 1] = frame.height;
    f[base + L.viewport + 2] = 1 / frame.width;
    f[base + L.viewport + 3] = 1 / frame.height;
    f[base + L.timeParams] = frame.input.time;
    f[base + L.timeParams + 1] = frame.input.deltaTime;
    f[base + L.timeParams + 3] = frame.exposure;
    f[base + L.cameraWorld] = view.position.x;
    f[base + L.cameraWorld + 1] = view.position.y;
    f[base + L.cameraWorld + 2] = view.position.z;
    f[base + L.cameraDir] = forward.x;
    f[base + L.cameraDir + 1] = forward.y;
    f[base + L.cameraDir + 2] = forward.z;
    f[base + L.cameraDir + 3] = view.zNear;

    const blend = !def.blendState && def.blend === "additive" ? POST_ADDITIVE_BLEND : blendStateFor(def);
    let blendKey = this.blendKeys.get(info);
    if (blendKey === undefined) {
      blendKey = blend ? JSON.stringify(blend) : "replace";
      this.blendKeys.set(info, blendKey);
    }

    const texCount = def.textures.length;
    let bindings = this.bindingsByTexCount[texCount];
    if (!bindings) {
      const next: PostBinding[] = [...MATERIAL_BINDINGS];
      for (let i = 0; i < texCount; i++)
        next.push("texture");
      bindings = next;
      this.bindingsByTexCount[texCount] = bindings;
    }

    const format = frame.format;
    const pipeline = gpu.renderPipeline(`material ${def.name} #${this.shaderId(info)} ${format} ${blendKey}`, {
      code: info.code,
      entry: "fs",
      bindings,
      format,
      blend,
    });

    const depth = frame.depth ?? this.depthFallback(device);
    const res = blit.resources;
    res.length = 6 + texCount;
    res[0] = blit.params!;
    res[1] = blit.object!;
    res[3] = gpu.bilinearMirror;
    res[4] = depth;
    res[5] = gpu.trilinearMirror;
    for (let i = 0; i < texCount; i++) {
      const slot = def.textures[i];
      let path: string | null = null;
      const direct = blit.material.textures[slot.name] ?? blit.material.params[slot.name];
      if (typeof direct === "string") {
        path = direct;
      } else if (slot.aliases) {
        for (let j = 0; j < slot.aliases.length; j++) {
          const alias = slot.aliases[j];
          const value = blit.material.textures[alias] ?? blit.material.params[alias];
          if (typeof value === "string") {
            path = value;
            break;
          }
        }
      }
      res[6 + i] = frame.textures.get(path, slot.colorSpace, slot.fallback).view;
    }

    if (!blit.wantsBackbuffer) {
      res[2] = frame.textures.fallback("black");
      gpu.fullscreen(frame.encoder, blit.name, pipeline, u.offset, res, frame.color, blend !== undefined);
      return;
    }

    // Engine copies the frame to ColorBuffer and draws on the frame itself, blending with the material's render
    // state. Writing a fresh target reads the same: replace outright, or copy first and blend over the copy.
    const source = frame.color;
    const target = frame.write();
    if (blend) {
      const copy = gpu.renderPipeline(`material copy ${format}`, { code: COPY_WGSL, entry: "copy", bindings: ["texture-unfilterable"], format });
      this.scratchCopyRes[0] = source;
      gpu.fullscreen(frame.encoder, `${blit.name} backbuffer`, copy, frame.uniforms(16).offset, this.scratchCopyRes, target);
    }

    res[2] = source;
    gpu.fullscreen(frame.encoder, blit.name, pipeline, u.offset, res, target, blend !== undefined);
  }

  /**
   * The shader to draw for `info`'s name. A hotloaded replacement takes over once its module validates, as the
   * renderer does for mesh shaders, so saving a shader with a WGSL error logs it and keeps the previous version.
   */
  private liveShader(info: CompiledShaderInfo, device: GPUDevice): CompiledShaderInfo {
    const name = info.definition.name;
    const current = this.live.get(name);
    if (!current || current === info) {
      this.live.set(name, info);
      return info;
    }

    if (!this.pending.has(info)) {
      this.pending.add(info);
      device.pushErrorScope("validation");
      device.createShaderModule({ label: name, code: info.code });
      void device.popErrorScope().then((error) => {
        if (error)
          Log.error(`Shader ${name} failed to hotload: ${error.message}`);
        else
          this.live.set(name, info);
      });
    }

    return current;
  }

  /** A stable id for a compiled shader. */
  private shaderId(info: CompiledShaderInfo): number {
    let id = this.shaderIds.get(info);
    if (!id) {
      id = this.nextShaderId++;
      this.shaderIds.set(info, id);
    }

    return id;
  }

  /** A 1x1 depth texture holding 0 (nothing drawn), for views without depth. */
  private depthFallback(device: GPUDevice): GPUTextureView {
    this.fallbackDepth ??= device
      .createTexture({ label: "post material depth fallback", size: [1, 1], format: "depth32float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT })
      .createView();
    return this.fallbackDepth;
  }
}
