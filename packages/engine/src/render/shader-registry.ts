import type { TextureColorSpace, TextureFallback } from "./textures.ts";
import { BAKE_SLICE_WGSL } from "./bake-slice.ts";
import { COMMON_WGSL, FRAME_WGSL, MAX_POINT_LIGHTS } from "./shaders/common.ts";
import { LIGHTING_BINDINGS_WGSL, LIGHTING_WGSL } from "./shaders/lighting.ts";
import { SKY_VERTEX_WGSL } from "./shaders/sky.ts";
import { postMaterialPreludeWgsl } from "./shaders/post-material.ts";

/** A material parameter, read from the `.mat` file (one vec4 slot each in the material uniform). */
export interface ShaderParam {
  name: string;
  default: number | number[];
  /** Other `.mat` names that feed this parameter (e.g. `g_vColorTint` for `g_flTintColor`). */
  aliases?: string[];
}

/** A material texture slot. */
export interface ShaderTexture {
  name: string;
  colorSpace: TextureColorSpace;
  fallback: TextureFallback;
  aliases?: string[];
}

/**
 * A per-object value read from `ModelRenderer.sceneObject.attributes` (engine `Attribute("Name")`). When
 * the object never set it, a material parameter of the same name is used, then {@link default}.
 */
export interface ShaderAttribute {
  name: string;
  size: 1 | 2 | 3 | 4;
  default: number | number[];
}

/**
 * How a shader's output combines with the target (engine render states and `S_TRANSLUCENT` / `S_ALPHA_TEST`):
 *
 * - `opaque`: no blending, depth write, drawn in the opaque pass and casts shadows.
 * - `alphatest`: opaque, but the shader discards (engine `S_ALPHA_TEST`); alpha to coverage under MSAA.
 * - `translucent`: straight alpha (SrcBlend SRC_ALPHA, DstBlend INV_SRC_ALPHA), sorted back to front, no depth write.
 * - `premultiplied`: SrcBlend ONE, DstBlend INV_SRC_ALPHA, sorted back to front, no depth write.
 * - `additive`: SrcBlend ONE, DstBlend ONE, sorted back to front, no depth write.
 * - `alpha`: legacy name for `translucent`.
 */
export type ShaderBlendMode = "opaque" | "alphatest" | "translucent" | "premultiplied" | "additive" | "alpha";

/**
 * A WGSL port of an engine `.shader`, registered under the engine path so `.mat` files resolve to it.
 *
 * `source` is appended to a generated prelude that declares `frame`, `instances`, `material` (one
 * `vec4f` field per param, named after it), `t_<TextureName>` textures, `materialSampler`,
 * `attr_<Name>(inst)` accessors, the shared vertex stage `vs` and the engine lighting API
 * (`Material`, `ShadingModelStandard_Shade`, `EnvMap_From`, `Fog_Apply`, ... see `shaders/lighting.ts`). The
 * source must define `@fragment fn fs(in: VertexOut) -> @location(0) vec4f`.
 */
export interface ShaderDefinition {
  /** the engine path `.mat` files name, e.g. `shaders/complex.shader`. */
  name: string;
  /** Material parameters, one vec4 each in `material`. */
  params: ShaderParam[];
  /** Material textures, bound as `t_<Name>`. */
  textures: ShaderTexture[];
  /** Per-object attributes, read with `attr_<Name>(inst)`. */
  attributes: ShaderAttribute[];
  /** WGSL appended to the prelude. */
  source: string;
  /** Blend mode and render queue; defaults to `opaque`. */
  blend?: ShaderBlendMode;
  /** Exact blend state (engine `SrcBlend` / `DstBlend` / `BlendOp`), overriding the one {@link blend} implies. */
  blendState?: GPUBlendState;
  /** Draw in the translucent pass, sorted back to front (engine `S_TRANSLUCENT`). Defaults from {@link blend}. */
  translucent?: boolean;
  /**
   * Sample the live captured HDR background (`SceneColor_Sample(uv)`) for screen-space refraction. When true,
   * the renderer captures the resolved HDR scene (opaque + sky + non-refractive translucent + optional editor grid)
   * into a refraction snapshot and draws these batches in a dedicated refraction pass with that snapshot bound.
   */
  needsSceneColor?: boolean;
  /** Tie-break order for co-located translucent draws (higher draws later, e.g. clouds -> atmosphere -> rings). */
  translucentOrder?: number;
  /** Engine `CullMode`: defaults to `back`. */
  cullMode?: GPUCullMode;
  /** Engine `DepthWriteEnable`: defaults to true for opaque and alpha-tested shaders, false otherwise. */
  depthWrite?: boolean;
  /** Engine `DepthEnable`: false draws over everything. Defaults to true. */
  depthTest?: boolean;
  /** Render into shadow maps. Defaults to true for opaque and alpha-tested shaders. */
  castShadows?: boolean;
  /**
   * Set when `source` defines `@fragment fn fsDepth(in: VertexOut)` (no outputs) to discard in depth-only passes,
   * like an engine shader's `Depth` mode: shadow maps then see the same holes as the colour pass. It must not use
   * the lighting bindings (group 2).
   */
  depthFragment?: boolean;
  /**
   * Set when `source` defines `@fragment fn fsMrt(in: VertexOut) -> FragOut` writing `@location(0)` HDR colour and
   * `@location(1)` encoded `rgb10a2unorm` normals+roughness during the opaque forward pass when SSR is active.
   */
  mrtFragment?: boolean;
  /** Set when `source` provides its own `@vertex fn vs`. */
  customVertex?: boolean;
  /**
   * What the shader draws. `mesh` (the default) shades ModelRenderer meshes. `sky` is an engine sky material drawn
   * behind everything by a SkyBox2D (see `shaders/sky.ts`); `postprocess` is a fullscreen material that a
   * `BasePostProcess` draws with `blit` (see `shaders/post-material.ts`). Each kind gets its own prelude.
   */
  kind?: ShaderKind;
  /**
   * Whether the scene's volumetric fog covers this shader's pixels. Defaults to true: engine fogs a surface inside its
   * shader (`ShadingModelStandard::Shade` and `Fog::Apply`). Here opaque pixels are fogged by one composite after the
   * opaque pass and sky, weighted by the HDR alpha, and translucent draws fog themselves in `Fog_Apply`.
   * Set false for shaders whose HLSL returns its own colour without fog (or whose only material turns
   * `g_bFogEnabled` off): their opaque pixels stay out of the composite (alpha 0, see {@link blendStateFor}) and
   * translucent ones simply don't call `Fog_Apply`.
   */
  fog?: boolean;
  /** Engine static combos that `.mat` feature parameters switch on, each set compiling its own variant. */
  combos?: ShaderCombo[];
  /**
   * Optional WGSL defining `fn bakeSky(dir: vec3f) -> vec4f` for `kind: "sky"` shaders whose smooth backdrop
   * (nebulae, dust, atmosphere) depends only on direction and static sky attributes. When present,
   * {@link SkyShaderPass} bakes it once into an `rgba16float` cubemap whenever the sky's parameters or attributes
   * change and binds it to `fs` as `skyBakedCube: texture_cube<f32>`.
   */
  bakeSource?: string;
  /** Face size in texels of the baked sky cubemap when {@link bakeSource} is set (default 512). */
  bakeSize?: number;
  /**
   * Optional WGSL defining `fn bakeMeshCube(dir: vec3f, footprint: f32) -> MeshBakeOut` for `kind: "mesh"` shaders
   * (e.g. procedural planets/clouds) that bake static spherical data once into cubemap(s) bound as `meshBakedCube0`
   * (and `meshBakedCube1` when {@link meshBakeTargets} is 2) in Group 1.
   */
  meshBakeSource?: string;
  /** Number of baked cubemap targets for {@link meshBakeSource}: 1 (`rgba16float`) or 2 (`rgba16float` + `rgba8unorm`). */
  meshBakeTargets?: 1 | 2;
  /** Default face size in texels for {@link meshBakeSource} (default 1024; overridden per-material by `BakeSize`). */
  meshBakeSize?: number;
}

/**
 * an engine static combo a material enables with a feature parameter (`"F_TRANSLUCENT": 1` in the `.mat`). The source
 * sees it as `const S_TRANSLUCENT: bool` (`F_` becomes `S_`), and {@link apply} changes the variant's render state,
 * as the engine combos switch `RenderState`s.
 */
export interface ShaderCombo {
  /** The feature parameter, e.g. `F_TRANSLUCENT`. */
  feature: string;
  /** Render state the combo overrides when enabled. */
  apply?: Partial<Pick<ShaderDefinition, "blend" | "blendState" | "translucent" | "needsSceneColor" | "cullMode" | "depthWrite" | "depthTest" | "castShadows" | "depthFragment">>;
  /**
   * Optional per-object attribute triggers: when any listed attribute on `sceneObject.attributes` (or
   * `material.params` fallback) is strictly greater than `gt`, this combo bit is activated per draw item while sharing
   * the same Group 1 material bind group.
   */
  triggerAttributes?: ReadonlyArray<{ name: string; gt: number }>;
}

/** The WGSL constant a combo's source sees: `F_TRANSLUCENT` -> `S_TRANSLUCENT`. */
function comboConstant(combo: ShaderCombo): string {
  return wgslIdentifier(combo.feature.replace(/^F_/, "S_"));
}

/** What a shader draws: see {@link ShaderDefinition.kind}. */
export type ShaderKind = "mesh" | "sky" | "postprocess";

/** True when a shader draws in the translucent pass (blended, sorted back to front). */
export function isTranslucent(definition: ShaderDefinition): boolean {
  if (definition.translucent !== undefined)
    return definition.translucent;

  if (definition.needsSceneColor)
    return true;

  const blend = definition.blend ?? "opaque";
  return blend !== "opaque" && blend !== "alphatest";
}

/** True when a shader samples the captured HDR scene colour (`SceneColor_Sample`) for screen-space refraction. */
export function needsSceneColor(definition: ShaderDefinition): boolean {
  return definition.needsSceneColor === true;
}

/** True when a shader renders into shadow maps. */
export function castsShadows(definition: ShaderDefinition): boolean {
  return definition.castShadows ?? !isTranslucent(definition);
}

/** The colour target blend state for a shader, or undefined for no blending. */
export function blendStateFor(definition: ShaderDefinition): GPUBlendState | undefined {
  const blend = renderStateBlend(definition);
  if (definition.fog !== false)
    return blend;

  // The HDR target's alpha carries the volumetric fog's weight (see post/volumetric-fog.ts): 1 where fogged shaders
  // drew (opaque ones output alpha 1, as the engine forces), 0 where unfogged opaque ones did. Unfogged blended surfaces
  // scale it by what shows through them, so the background keeps its share of fog; additive ones leave it alone.
  if (!blend)
    return { color: { srcFactor: "one", dstFactor: "zero" }, alpha: { srcFactor: "zero", dstFactor: "zero" } };

  const additive = blend.color.dstFactor === "one";
  return { color: blend.color, alpha: { srcFactor: "zero", dstFactor: additive ? "one" : "one-minus-src-alpha" } };
}

/** The blend state a shader's render states ask for, before the fog weight in alpha. */
function renderStateBlend(definition: ShaderDefinition): GPUBlendState | undefined {
  if (definition.blendState)
    return definition.blendState;

  switch (definition.blend ?? "opaque") {
    case "additive":
      return { color: { srcFactor: "one", dstFactor: "one" }, alpha: { srcFactor: "one", dstFactor: "one" } };
    case "premultiplied":
      return { color: { srcFactor: "one", dstFactor: "one-minus-src-alpha" }, alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" } };
    case "translucent":
    case "alpha":
      return { color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" }, alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" } };
    default:
      return undefined;
  }
}

/** Whether a shader writes depth. */
export function writesDepth(definition: ShaderDefinition): boolean {
  return definition.depthWrite ?? !isTranslucent(definition);
}

/** Whether a shader is drawn in the opaque depth prepass: opaque, writing and testing depth. */
export function wantsDepthPrepass(definition: ShaderDefinition): boolean {
  return !isTranslucent(definition) && writesDepth(definition) && definition.depthTest !== false;
}

/**
 * Whether a shader's colour pipeline in the opaque pass with MRT normals tests the depth the prepass wrote instead of
 * writing it again. That pass only runs after the depth prepass, which drew every such shader with the same vertex
 * shader and the same discards, so a second write changes no depth value; but a shader that can discard and writes
 * depth makes the GPU defer its depth test until the fragment has run, so every hidden fragment of every overlapping
 * draw gets shaded (half the opaque pass of a dense asteroid field). Alpha-to-coverage shaders keep writing: the
 * prepass does not reproduce their sample coverage.
 */
export function testsPrepassDepth(definition: ShaderDefinition): boolean {
  return wantsDepthPrepass(definition) && definition.blend !== "alphatest";
}

/** Where an attribute lives inside the per-instance custom vec4 array. */
export interface AttributeSlot {
  attribute: ShaderAttribute;
  slot: number;
  offset: number;
}

/** Precomputed trigger combo entry for fast per-object variant switching in the renderer. */
export interface TriggerComboInfo {
  /** Bitmask for this combo (`1 << comboIndex`). */
  readonly bit: number;
  /** Attribute threshold checks (`value > gt`) that activate this combo bit. */
  readonly triggers: ReadonlyArray<{ name: string; gt: number }>;
}

/** A registered shader with its derived layout. */
export interface CompiledShaderInfo {
  definition: ShaderDefinition;
  /** The base (mask 0) shader info this variant belongs to (self when `comboMask === 0`). */
  base: CompiledShaderInfo;
  /** Enabled static combo bitmask. */
  comboMask: number;
  /** Per-object attribute-triggered combos on this shader, or null when none. */
  triggerCombos: ReadonlyArray<TriggerComboInfo> | null;
  /** Number of baked mesh cubemaps declared in Group 1 (`0`, `1`, or `2`). */
  meshBakeTargets: number;
  /** Number of custom vec4 slots per instance. */
  customSlots: number;
  attributeSlots: AttributeSlot[];
  /** Bytes per instance in the instance storage buffer. */
  instanceStride: number;
  /** Full WGSL module source. */
  code: string;
  /** Optional compute WGSL for baking a `kind: "sky"` (`bakeSource`) or `kind: "mesh"` (`meshBakeSource`) cubemap. */
  bakeCode?: string;
  /** The definition serialized, so re-registering an unchanged shader can keep its compiled pipelines. */
  signature: string;
}

const COMPONENTS = "xyzw";

/** Pack attributes first-fit into vec4 slots without splitting any attribute across slots. */
function packAttributes(attributes: ShaderAttribute[]): { slots: AttributeSlot[]; count: number } {
  const used: number[] = [];
  const slots: AttributeSlot[] = [];

  for (const attribute of attributes) {
    let slot = used.findIndex((u) => u + attribute.size <= 4);
    if (slot < 0) {
      slot = used.length;
      used.push(0);
    }

    slots.push({ attribute, slot, offset: used[slot] });
    used[slot] += attribute.size;
  }

  return { slots, count: used.length };
}

/** The `Instance` struct for a given number of custom vec4 slots. */
export function instanceStructWgsl(customSlots: number): string {
  const custom = customSlots > 0 ? `\n  custom: array<vec4f, ${customSlots}>,` : "";
  return `struct Instance {
  model: mat4x4f,
  tint: vec4f,
  // x: pick id (bitcast u32), y: selected flag.
  misc: vec4f,${custom}
};`;
}

/** Bytes per instance for a given number of custom slots. */
export function instanceStride(customSlots: number): number {
  return (16 + 4 + 4 + customSlots * 4) * 4;
}

function wgslIdentifier(name: string): string {
  return name.replace(/[^A-Za-z0-9_]/g, "_");
}

function compile(definition: ShaderDefinition, comboMask = 0, baseInfo?: CompiledShaderInfo): CompiledShaderInfo {
  const { slots, count } = packAttributes(definition.attributes);
  const comboConstants = (definition.combos ?? []).map((c, i) => `const ${comboConstant(c)}: bool = ${(comboMask & (1 << i)) !== 0};`).join("\n");
  let triggerCombos: TriggerComboInfo[] | null = null;
  if (definition.combos) {
    for (let i = 0; i < definition.combos.length; i++) {
      const triggers = definition.combos[i].triggerAttributes;
      if (triggers && triggers.length > 0) {
        triggerCombos ??= [];
        triggerCombos.push({ bit: 1 << i, triggers });
      }
    }
  }

  const paramFields = definition.params.length
    ? definition.params.map((p) => `  ${wgslIdentifier(p.name)}: vec4f,`).join("\n")
    : "  _unused: vec4f,";

  const textureDecls = definition.textures
    .map((t, i) => `@group(1) @binding(${i + 2}) var t_${wgslIdentifier(t.name)}: texture_2d<f32>;`)
    .join("\n");

  const accessors = slots
    .map(({ attribute, slot, offset }) => {
      const type = attribute.size === 1 ? "f32" : `vec${attribute.size}f`;
      const swizzle = COMPONENTS.slice(offset, offset + attribute.size);
      return `fn attr_${wgslIdentifier(attribute.name)}(inst: Instance) -> ${type} { return inst.custom[${slot}].${swizzle}; }`;
    })
    .join("\n");

  const kind = definition.kind ?? "mesh";
  const hasMeshBake = kind === "mesh" && !!definition.meshBakeSource;
  const meshBakeTargets = hasMeshBake ? (definition.meshBakeTargets === 2 ? 2 : 1) : 0;

  // HLSL has no derivative uniformity rule: engine shaders take derivatives (fwidth, Sample, the shading model) after
  // branching on per-object values, and ports keep that control flow, so WGSL's check is off as it is in HLSL.
  const info = (code: string, bakeCode?: string): CompiledShaderInfo => {
    const out: CompiledShaderInfo = {
      definition,
      base: null as unknown as CompiledShaderInfo,
      comboMask,
      triggerCombos,
      meshBakeTargets,
      customSlots: count,
      attributeSlots: slots,
      instanceStride: instanceStride(count),
      code: `diagnostic(off, derivative_uniformity);\n${comboConstants}\n${code}`,
      bakeCode,
      signature: JSON.stringify(definition),
    };
    out.base = baseInfo ?? out;
    return out;
  };

  if (kind === "postprocess") {
    const prelude = postMaterialPreludeWgsl(instanceStructWgsl(count), paramFields, definition.textures.map((t) => wgslIdentifier(t.name)), accessors, COMMON_WGSL);
    return info(`${prelude}\n${definition.source}\n`);
  }

  // A sky reads its SkyBox2D's values from one Instance after the material's textures (see shaders/sky.ts).
  const hasSkyBake = kind === "sky" && !!definition.bakeSource;
  const skyObject = kind === "sky" ? `@group(1) @binding(${definition.textures.length + 2}) var<uniform> skyObject: Instance;` : "";
  const skyBakedCube = hasSkyBake ? `\n@group(1) @binding(${definition.textures.length + 3}) var skyBakedCube: texture_cube<f32>;` : "";
  const meshBakedCubes = hasMeshBake
    ? `@group(1) @binding(${definition.textures.length + 2}) var meshBakedCube0: texture_cube<f32>;`
      + (meshBakeTargets === 2 ? `\n@group(1) @binding(${definition.textures.length + 3}) var meshBakedCube1: texture_cube<f32>;` : "")
    : "";
  const vertex = kind === "sky" ? SKY_VERTEX_WGSL : definition.customVertex ? "" : STANDARD_VERTEX_WGSL;

  // Inline volumetric fog on opaque/sky shaders when `fog !== false` (avoids separate 1x->4x MSAA fog composite pass).
  const lightingWgsl = definition.fog === false
    ? LIGHTING_WGSL.replace("const S_INLINE_OPAQUE_VOLUMETRIC_FOG: bool = true;", "const S_INLINE_OPAQUE_VOLUMETRIC_FOG: bool = false;")
    : LIGHTING_WGSL;
  let shaderSource = definition.source;
  const skyFsRe = /@fragment\s+fn\s+fs\s*\(([^)]*)\)\s*->\s*@location\(0\)\s*(?:vec4f|vec4<f32>)/;
  if (kind === "sky" && definition.fog !== false && skyFsRe.test(shaderSource)) {
    shaderSource = shaderSource.replace(skyFsRe, "fn _skyFs($1) -> vec4f")
      + `\n@fragment fn fs(in: SkyVertexOut) -> @location(0) vec4f {\n  let c = _skyFs(in);\n  return Fog_ApplySkyVolumetric(c, in.position.xy);\n}\n`;
  }

  const instanceIdsDecl = kind === "mesh" ? "\n@group(0) @binding(2) var<storage, read> instanceIds: array<u32>;" : "";
  const code = `${FRAME_WGSL}
${instanceStructWgsl(count)}

struct MaterialParams {
${paramFields}
};

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> instances: array<Instance>;${instanceIdsDecl}
@group(1) @binding(0) var<uniform> material: MaterialParams;
@group(1) @binding(1) var materialSampler: sampler;
${textureDecls}
${skyObject}${skyBakedCube}${meshBakedCubes}
${LIGHTING_BINDINGS_WGSL}

${accessors}

${COMMON_WGSL}

${lightingWgsl}

${vertex}

${shaderSource}
`;

  let bakeCode: string | undefined;
  if (hasSkyBake) {
    const bakeSize = Math.max(64, Math.trunc(definition.bakeSize ?? 512));
    const bakeTextureDecls = definition.textures
      .map((t, i) => `@group(0) @binding(${i + 2}) var t_${wgslIdentifier(t.name)}: texture_2d<f32>;`)
      .join("\n");
    bakeCode = `diagnostic(off, derivative_uniformity);
${comboConstants}
${instanceStructWgsl(count)}

struct MaterialParams {
${paramFields}
};

@group(0) @binding(0) var<uniform> material: MaterialParams;
@group(0) @binding(1) var materialSampler: sampler;
${bakeTextureDecls}
@group(0) @binding(${definition.textures.length + 2}) var<uniform> skyObject: Instance;
@group(0) @binding(${definition.textures.length + 3}) var skyBakeOutput: texture_storage_2d_array<rgba16float, write>;
${BAKE_SLICE_WGSL}

${accessors}

${COMMON_WGSL}

fn skyCubeDir(uv: vec2f, face: u32) -> vec3f {
  switch face {
    case 0u: { return vec3f(1.0, uv.y, -uv.x); }
    case 1u: { return vec3f(-1.0, uv.y, uv.x); }
    case 2u: { return vec3f(uv.x, 1.0, -uv.y); }
    case 3u: { return vec3f(uv.x, -1.0, uv.y); }
    case 4u: { return vec3f(uv.x, uv.y, 1.0); }
    default: { return vec3f(-uv.x, uv.y, -1.0); }
  }
}

${definition.bakeSource}

@compute @workgroup_size(8, 8, 1)
fn bake(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(skyBakeOutput).x;
  let x = id.x;
  let y = id.y + bakeSlice.x;
  let face = id.z + bakeSlice.y;
  if (x >= size || y >= size || face >= 6u) {
    return;
  }
  let uv = vec2f((f32(x) * 2.0 + 1.0) / f32(size) - 1.0, -(f32(y) * 2.0 + 1.0) / f32(size) + 1.0);
  let dir = normalize(skyCubeDir(uv, face));
  textureStore(skyBakeOutput, vec2u(x, y), face, bakeSky(dir));
}
`;
  } else if (hasMeshBake) {
    const out1Field = meshBakeTargets === 2 ? "\n  out1: vec4f," : "";
    const out1Binding = meshBakeTargets === 2 ? "\n@group(0) @binding(2) var meshBakeOut1: texture_storage_2d_array<rgba8unorm, write>;" : "";
    const out1Store = meshBakeTargets === 2 ? "\n  textureStore(meshBakeOut1, vec2u(x, y), face, res.out1);" : "";
    bakeCode = `diagnostic(off, derivative_uniformity);
${comboConstants}
struct MaterialParams {
${paramFields}
};

struct MeshBakeOut {
  out0: vec4f,${out1Field}
};

@group(0) @binding(0) var<uniform> material: MaterialParams;
@group(0) @binding(1) var meshBakeOut0: texture_storage_2d_array<rgba16float, write>;${out1Binding}
${BAKE_SLICE_WGSL}

${COMMON_WGSL}

fn skyCubeDir(uv: vec2f, face: u32) -> vec3f {
  switch face {
    case 0u: { return vec3f(1.0, uv.y, -uv.x); }
    case 1u: { return vec3f(-1.0, uv.y, uv.x); }
    case 2u: { return vec3f(uv.x, 1.0, -uv.y); }
    case 3u: { return vec3f(uv.x, -1.0, uv.y); }
    case 4u: { return vec3f(uv.x, uv.y, 1.0); }
    default: { return vec3f(-uv.x, uv.y, -1.0); }
  }
}

${definition.meshBakeSource}

@compute @workgroup_size(8, 8, 1)
fn bake(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(meshBakeOut0).x;
  let x = id.x;
  let y = id.y + bakeSlice.x;
  let face = id.z + bakeSlice.y;
  if (x >= size || y >= size || face >= 6u) {
    return;
  }
  let uv = vec2f((f32(x) * 2.0 + 1.0) / f32(size) - 1.0, -(f32(y) * 2.0 + 1.0) / f32(size) + 1.0);
  let rawDir = skyCubeDir(uv, face);
  let dir = normalize(rawDir);
  let footprint = 2.0 / (f32(size) * sqrt(dot(rawDir, rawDir)));
  let res = bakeMeshCube(dir, footprint);
  textureStore(meshBakeOut0, vec2u(x, y), face, res.out0);${out1Store}
}
`;
  }

  return info(code, bakeCode);
}

/** The shared vertex stage: camera-relative world position, TBN and uv. */
export const STANDARD_VERTEX_WGSL = /* wgsl */ `
struct VertexIn {
  @location(0) position: vec3f,
  @location(1) normal: vec3f,
  @location(2) tangent: vec4f,
  @location(3) uv: vec2f,
};

struct VertexOut {
  // @invariant guarantees bit-identical clip-space Z between vsDepth (depth prepass) and vs (color pass).
  @invariant @builtin(position) position: vec4f,
  // Camera-relative world position (the camera sits at the origin).
  @location(0) worldPos: vec3f,
  @location(1) normal: vec3f,
  @location(2) tangent: vec4f,
  @location(3) uv: vec2f,
  // Model-space position, for object-anchored noise.
  @location(4) localPos: vec3f,
  @location(5) @interpolate(flat) instance: u32,
};

@vertex fn vs(v: VertexIn, @builtin(instance_index) ii: u32) -> VertexOut {
  let slot = instanceIds[ii];
  let inst = instances[slot];
  let world = vec4f((inst.model * vec4f(v.position, 1.0)).xyz - frame.anchorOffset.xyz, 1.0);
  var out: VertexOut;
  out.position = frame.viewProj * world;
  let nm = normalMatrix(inst.model);
  out.worldPos = world.xyz;
  out.normal = normalize(nm * v.normal);
  out.tangent = vec4f(normalize((inst.model * vec4f(v.tangent.xyz, 0.0)).xyz), v.tangent.w);
  out.uv = v.uv;
  out.localPos = v.position;
  out.instance = slot;
  return out;
}

// Position-only vertex stage for vertex-only depth prepass and shadow cascade passes (skips 3x3 cofactor normalMatrix + TBN).
@vertex fn vsDepth(@location(0) position: vec3f, @builtin(instance_index) ii: u32) -> @invariant @builtin(position) vec4f {
  let slot = instanceIds[ii];
  let inst = instances[slot];
  let world = vec4f((inst.model * vec4f(position, 1.0)).xyz - frame.anchorOffset.xyz, 1.0);
  return frame.viewProj * world;
}

// Engine Material::Init( PixelInput ): positions, normal and tangent basis from the standard vertex stage.
fn Material_From(in: VertexOut) -> Material {
  var m = Material_Init(in.worldPos, in.position);
  let n = normalize(in.normal);
  let tangentU = normalize(in.tangent.xyz - n * dot(n, in.tangent.xyz));
  m.Normal = n;
  m.GeometricNormal = n;
  m.WorldTangentU = tangentU;
  // the engine's tangent V points down the image (+V); glTF bitangents (cross(N, T) * w) point up it.
  m.WorldTangentV = -cross(n, tangentU) * in.tangent.w;
  m.TextureCoords = in.uv;
  return m;
}
`;

/**
 * Shaders by engine path. Registering a name again replaces the shader: that is how hotloading works, since Vite
 * re-evaluates an edited shader module and its `register` call runs again. Renderers resolve a material's shader
 * every frame and rebuild their pipelines when the resolved {@link CompiledShaderInfo} is a new object, so a
 * replacement shows up on the next frame. Re-registering an identical definition keeps the existing info, so
 * hotloading unrelated code never recompiles pipelines.
 */
class ShaderRegistryImpl {
  private readonly shaders = new Map<string, CompiledShaderInfo>();
  /** Compiled combo variants per registered shader, by enabled-combo mask; dropped with the shader on replace. */
  private readonly variants = new WeakMap<CompiledShaderInfo, Map<number, CompiledShaderInfo>>();
  private fallbackName = "shaders/complex.shader";

  /** Bumped whenever a shader is added or replaced. */
  version = 0;

  /** Register a shader under its engine path, replacing any shader already registered under that path. */
  register(definition: ShaderDefinition): CompiledShaderInfo {
    const key = definition.name.toLowerCase();
    const existing = this.shaders.get(key);
    const info = compile(definition);
    if (existing && existing.signature === info.signature)
      return existing;

    this.shaders.set(key, info);
    this.version++;
    return info;
  }

  /**
   * The shader for an engine path, falling back to the standard shader. Given a material's parameters, it is the
   * variant for the static combos they enable (see {@link ShaderCombo}), named `<path>#S_A+S_B`.
   */
  resolve(name: string | null | undefined, params?: Readonly<Record<string, unknown>>): CompiledShaderInfo {
    const base = this.shaders.get((name ?? "").toLowerCase()) ?? this.shaders.get(this.fallbackName)!;
    const combos = base.definition.combos;
    if (!combos || !params)
      return base;

    let mask = 0;
    for (let i = 0; i < combos.length; i++) {
      const value = params[combos[i].feature];
      if (value === true || (typeof value === "number" && value !== 0))
        mask |= 1 << i;
    }

    if (mask === 0)
      return base;

    return this.variantForMask(base, mask);
  }

  /**
   * Resolve a combo variant obtained by OR-ing `extraMask` onto an already-resolved shader info (used by the renderer
   * for per-object `triggerAttributes` combos while sharing the same Group 1 material bind group).
   */
  resolveWithExtraMask(info: CompiledShaderInfo, extraMask: number): CompiledShaderInfo {
    const mask = info.comboMask | extraMask;
    if (mask === info.comboMask)
      return info;
    return this.variantForMask(info.base, mask);
  }

  private variantForMask(base: CompiledShaderInfo, mask: number): CompiledShaderInfo {
    const combos = base.definition.combos;
    if (!combos || mask === 0)
      return base;

    let variants = this.variants.get(base);
    if (!variants) {
      variants = new Map();
      this.variants.set(base, variants);
    }

    let variant = variants.get(mask);
    if (!variant) {
      const enabled = combos.filter((_, i) => (mask & (1 << i)) !== 0);
      const definition: ShaderDefinition = { ...base.definition, name: `${base.definition.name}#${enabled.map(comboConstant).join("+")}` };
      for (const combo of enabled)
        Object.assign(definition, combo.apply);

      variant = compile(definition, mask, base);
      variants.set(mask, variant);
    }

    return variant;
  }

  /** True when a shader is registered under this engine path. */
  has(name: string): boolean {
    return this.shaders.has(name.toLowerCase());
  }

  /** Which shader unknown names resolve to. */
  setFallback(name: string): void {
    this.fallbackName = name.toLowerCase();
  }

  /** Every registered shader. */
  all(): Iterable<CompiledShaderInfo> {
    return this.shaders.values();
  }
}

/** Process-wide shader registry. The engine registers its standard shader; games register their ports here. */
export const ShaderRegistry = new ShaderRegistryImpl();

export { MAX_POINT_LIGHTS };
