import { ENVMAP_MIP_COUNT, filterCoefficients, filterTapCount, GGXFilterType } from "./envmap-coeffs.ts";
import { SKY_EQUIRECT_WGSL } from "./shaders/passes.ts";

export { coefficientIndex, ENVMAP_MIP_COUNT, filterCoefficients, filterTapCount, GGXFilterType } from "./envmap-coeffs.ts";

/** HDR format of envmap cubes. */
export const ENVMAP_FORMAT: GPUTextureFormat = "rgba16float";

/** Cube face texel to direction (engine `get_dir`, the D3D/WebGPU cube face layout). uv is -1..1 with +v up. */
const GET_DIR_WGSL = /* wgsl */ `
fn get_dir(uv: vec2f, face: u32) -> vec3f {
  switch face {
    case 0u: { return vec3f(1.0, uv.y, -uv.x); }
    case 1u: { return vec3f(-1.0, uv.y, uv.x); }
    case 2u: { return vec3f(uv.x, 1.0, -uv.y); }
    case 3u: { return vec3f(uv.x, -1.0, uv.y); }
    case 4u: { return vec3f(uv.x, uv.y, 1.0); }
    default: { return vec3f(-uv.x, uv.y, -1.0); }
  }
}
`;

/** Equirectangular sky (mapped like the sky pass, {@link SKY_EQUIRECT_WGSL}) into cube mip 0. */
const EQUIRECT_TO_CUBE_WGSL = /* wgsl */ `
${GET_DIR_WGSL}
${SKY_EQUIRECT_WGSL}
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var sourceSampler: sampler;
@group(0) @binding(2) var destination: texture_storage_2d_array<rgba16float, write>;
// x face size, y source lod.
@group(0) @binding(3) var<uniform> params: vec4f;

@compute @workgroup_size(8, 8, 1) fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = u32(params.x);
  if (id.x >= size || id.y >= size) {
    return;
  }

  let uv = vec2f((f32(id.x) * 2.0 + 1.0) / f32(size) - 1.0, -(f32(id.y) * 2.0 + 1.0) / f32(size) + 1.0);
  let dir = normalize(get_dir(uv, id.z));
  let color = textureSampleLevel(source, sourceSampler, skyEquirectUv(dir), params.y).rgb;
  textureStore(destination, id.xy, id.z, vec4f(color, 1.0));
}
`;

/** Engine `DownsampleCubemap` (envmap_filtering.hlsl): a weighted 4-tap downsample of one mip into the next. */
const DOWNSAMPLE_WGSL = /* wgsl */ `
${GET_DIR_WGSL}
@group(0) @binding(0) var DownsampleInput: texture_cube<f32>;
@group(0) @binding(1) var LinearSampler: sampler;
@group(0) @binding(2) var DownsampleOutput: texture_storage_2d_array<rgba16float, write>;
// x output size.
@group(0) @binding(3) var<uniform> params: vec4f;

fn calcWeight(u: f32, v: f32) -> f32 {
  let val = u * u + v * v + 1.0;
  return val * sqrt(val);
}

@compute @workgroup_size(8, 8, 1) fn main(@builtin(global_invocation_id) id: vec3u) {
  let resLo = u32(params.x);
  if (id.x >= resLo || id.y >= resLo) {
    return;
  }

  let invResLo = 1.0 / f32(resLo);
  let u0 = (f32(id.x) * 2.0 + 1.0 - 0.75) * invResLo - 1.0;
  let u1 = (f32(id.x) * 2.0 + 1.0 + 0.75) * invResLo - 1.0;
  let v0 = (f32(id.y) * 2.0 + 1.0 - 0.75) * -invResLo + 1.0;
  let v1 = (f32(id.y) * 2.0 + 1.0 + 0.75) * -invResLo + 1.0;

  var weights = array<f32, 4>(calcWeight(u0, v0), calcWeight(u1, v0), calcWeight(u0, v1), calcWeight(u1, v1));
  let wsum = 0.5 / (weights[0] + weights[1] + weights[2] + weights[3]);
  for (var i = 0; i < 4; i++) {
    weights[i] = weights[i] * wsum + 0.125;
  }

  var color = textureSampleLevel(DownsampleInput, LinearSampler, get_dir(vec2f(u0, v0), id.z), 0.0) * weights[0];
  color += textureSampleLevel(DownsampleInput, LinearSampler, get_dir(vec2f(u1, v0), id.z), 0.0) * weights[1];
  color += textureSampleLevel(DownsampleInput, LinearSampler, get_dir(vec2f(u0, v1), id.z), 0.0) * weights[2];
  color += textureSampleLevel(DownsampleInput, LinearSampler, get_dir(vec2f(u1, v1), id.z), 0.0) * weights[3];
  textureStore(DownsampleOutput, id.xy, id.z, color);
}
`;

/**
 * Engine `FilterCubemapFast` (envmap_filtering.hlsl, after Activision's fast GGX filtering) for one destination mip.
 * Engine writes mips 1-6 from one dispatch through six storage textures; WebGPU's default limit is four storage
 * textures per stage, so this dispatches once per mip with the same per-texel maths.
 */
const FILTER_WGSL = /* wgsl */ `
${GET_DIR_WGSL}
@group(0) @binding(0) var Source: texture_cube<f32>;
@group(0) @binding(1) var LinearSampler: sampler;
@group(0) @binding(2) var<storage, read> coeffs: array<vec4f>;
// x BaseResolution, y NUM_TAPS, z destination mip level.
@group(0) @binding(3) var<uniform> params: vec4u;
@group(0) @binding(4) var Destination: texture_storage_2d_array<rgba16float, write>;

fn GetCoeff(mipLevel: i32, axis: i32, superTap: i32, j: i32) -> vec4f {
  let taps = i32(params.y);
  return coeffs[(mipLevel * 5 + j) * (3 * taps / 4) + (taps / 4) * axis + superTap];
}

@compute @workgroup_size(64, 1, 1) fn main(@builtin(global_invocation_id) dispatchId: vec3u) {
  let mipLevel = i32(params.z);
  let res = params.x >> params.z;
  let linear = dispatchId.x;
  if (linear >= res * res) {
    return;
  }

  let face = dispatchId.y;
  let y = linear / res;
  let x = linear - y * res;

  let uv = vec2f((f32(x) * 2.0 + 1.0) / f32(res) - 1.0, -(f32(y) * 2.0 + 1.0) / f32(res) + 1.0);
  let dir = get_dir(uv, face);
  let frameZ = normalize(dir);
  let adir = abs(dir);

  var color = vec4f(0.0);
  let superTaps = i32(params.y) / 4;
  for (var axis = 0; axis < 3; axis++) {
    let otherAxis0 = 1 - (axis & 1) - (axis >> 1u);
    let otherAxis1 = 2 - (axis >> 1u);
    let frameWeight = (max(adir[otherAxis0], adir[otherAxis1]) - 0.75) / 0.25;
    if (frameWeight > 0.0) {
      var upVector = vec3f(0.0, 0.0, 1.0);
      if (axis == 0) {
        upVector = vec3f(1.0, 0.0, 0.0);
      } else if (axis == 1) {
        upVector = vec3f(0.0, 1.0, 0.0);
      }
      let frameX = normalize(cross(upVector, frameZ));
      let frameY = cross(frameZ, frameX);

      for (var superTap = 0; superTap < superTaps; superTap++) {
        let coeffsDir0 = GetCoeff(mipLevel, axis, superTap, 0);
        let coeffsDir1 = GetCoeff(mipLevel, axis, superTap, 1);
        let coeffsDir2 = GetCoeff(mipLevel, axis, superTap, 2);
        let coeffsLevel = GetCoeff(mipLevel, axis, superTap, 3);
        let coeffsWeight = GetCoeff(mipLevel, axis, superTap, 4);
        for (var subTap = 0; subTap < 4; subTap++) {
          var sampleDir = frameX * coeffsDir0[subTap] + frameY * coeffsDir1[subTap] + frameZ * coeffsDir2[subTap];
          var sampleLevel = coeffsLevel[subTap];
          let sampleWeight = coeffsWeight[subTap] * frameWeight;

          // Adjust for the cube's jacobian, then sample a bit higher to reduce fireflies.
          sampleDir /= max(abs(sampleDir.x), max(abs(sampleDir.y), abs(sampleDir.z)));
          sampleLevel += 0.75 * log2(dot(sampleDir, sampleDir));
          sampleLevel += f32(mipLevel) / 5.0;

          let texel = textureSampleLevel(Source, LinearSampler, sampleDir, sampleLevel).xyz;
          color += vec4f(pow(max(texel, vec3f(0.0)), vec3f(1.0 / 2.2)) * sampleWeight, sampleWeight);
        }
      }
    }
  }

  color /= color.w;
  color = vec4f(max(color.xyz, vec3f(0.0)), 1.0);
  textureStore(Destination, vec2u(x, y), face, pow(color, vec4f(2.2)));
}
`;

/**
 * Builds GGX-prefiltered environment cubemaps the way engine does (`CubemapRendering.Filter`): mip 0 from a source,
 * mips 1-6 box-downsampled (`DownsampleCubemap`), then the GGX filter (`FilterCubemapFast`) run twice. engine runs
 * the filter in place; here the two passes ping-pong between two cubes, which is the result the engine's second pass
 * converges to without its read/write race.
 */
export class EnvmapFilter {
  private readonly equirectPipeline: GPUComputePipeline;
  private readonly downsamplePipeline: GPUComputePipeline;
  private readonly filterPipeline: GPUComputePipeline;
  private readonly linearSampler: GPUSampler;
  private readonly bilinearSampler: GPUSampler;
  private readonly equirectSampler: GPUSampler;
  private readonly coefficientBuffers = new Map<GGXFilterType, GPUBuffer>();

  constructor(private readonly device: GPUDevice) {
    const make = (label: string, code: string) =>
      device.createComputePipeline({ label, layout: "auto", compute: { module: device.createShaderModule({ label, code }), entryPoint: "main" } });

    this.equirectPipeline = make("envmap equirect", EQUIRECT_TO_CUBE_WGSL);
    this.downsamplePipeline = make("envmap downsample", DOWNSAMPLE_WGSL);
    this.filterPipeline = make("envmap ggx filter", FILTER_WGSL);

    this.linearSampler = device.createSampler({ label: "envmap linear", magFilter: "linear", minFilter: "linear", mipmapFilter: "linear" });
    // envmap_filtering.hlsl's LinearSampler is Filter( BILINEAR ): linear within a mip, nearest between mips.
    this.bilinearSampler = device.createSampler({ label: "envmap bilinear", magFilter: "linear", minFilter: "linear", mipmapFilter: "nearest" });
    this.equirectSampler = device.createSampler({ label: "envmap equirect", magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "repeat", addressModeV: "clamp-to-edge" });
  }

  /** A cube texture suitable for {@link filter}. */
  createCube(size: number, label = "envmap"): GPUTexture {
    return this.device.createTexture({
      label,
      size: [size, size, 6],
      format: ENVMAP_FORMAT,
      mipLevelCount: ENVMAP_MIP_COUNT,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
    });
  }

  /** Fill mip 0 of `cube` from an equirectangular texture of `sourceWidth` texels. */
  fromEquirect(encoder: GPUCommandEncoder, source: GPUTextureView, sourceWidth: number, cube: GPUTexture): void {
    const size = cube.width;
    const lod = Math.max(0, Math.log2(sourceWidth / (4 * size)));
    const params = this.uniform(new Float32Array([size, lod, 0, 0]));
    const bindGroup = this.device.createBindGroup({
      layout: this.equirectPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: source },
        { binding: 1, resource: this.equirectSampler },
        { binding: 2, resource: cube.createView({ dimension: "2d-array", baseMipLevel: 0, mipLevelCount: 1 }) },
        { binding: 3, resource: { buffer: params } },
      ],
    });

    const pass = encoder.beginComputePass({ label: "envmap equirect" });
    pass.setPipeline(this.equirectPipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(Math.ceil(size / 8), Math.ceil(size / 8), 6);
    pass.end();
  }

  /** Fill mip 0 of `cube` by solid-angle-weighted 4-tap resampling from a baked `texture_cube` source. */
  fromCube(encoder: GPUCommandEncoder, source: GPUTextureView, cube: GPUTexture): void {
    const size = cube.width;
    const params = this.uniform(new Float32Array([size, 0, 0, 0]));
    const bindGroup = this.device.createBindGroup({
      layout: this.downsamplePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: source },
        { binding: 1, resource: this.linearSampler },
        { binding: 2, resource: cube.createView({ dimension: "2d-array", baseMipLevel: 0, mipLevelCount: 1 }) },
        { binding: 3, resource: { buffer: params } },
      ],
    });

    const pass = encoder.beginComputePass({ label: "envmap from cube" });
    pass.setPipeline(this.downsamplePipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(Math.ceil(size / 8), Math.ceil(size / 8), 6);
    pass.end();
  }

  /**
   * Downsample mip 0 through the chain and GGX filter mips 1-6 (engine `CubemapRendering.Filter`). `scratch` must
   * match `cube` in size; it ends up holding the first filter pass. The result is in `cube`.
   */
  filter(encoder: GPUCommandEncoder, cube: GPUTexture, scratch: GPUTexture, type: GGXFilterType): void {
    const size = cube.width;

    for (let mip = 1; mip < ENVMAP_MIP_COUNT; mip++) {
      const outSize = Math.max(1, size >> mip);
      const params = this.uniform(new Float32Array([outSize, 0, 0, 0]));
      const bindGroup = this.device.createBindGroup({
        layout: this.downsamplePipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: cube.createView({ dimension: "cube", baseMipLevel: mip - 1, mipLevelCount: 1 }) },
          { binding: 1, resource: this.linearSampler },
          { binding: 2, resource: cube.createView({ dimension: "2d-array", baseMipLevel: mip, mipLevelCount: 1 }) },
          { binding: 3, resource: { buffer: params } },
        ],
      });

      const pass = encoder.beginComputePass({ label: `envmap downsample ${mip}` });
      pass.setPipeline(this.downsamplePipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(Math.ceil(outSize / 8), Math.ceil(outSize / 8), 6);
      pass.end();
    }

    encoder.copyTextureToTexture({ texture: cube, mipLevel: 0 }, { texture: scratch, mipLevel: 0 }, [size, size, 6]);
    this.filterPass(encoder, cube, scratch, type);
    this.filterPass(encoder, scratch, cube, type);
  }

  private filterPass(encoder: GPUCommandEncoder, source: GPUTexture, destination: GPUTexture, type: GGXFilterType): void {
    const size = source.width;
    const taps = filterTapCount(type);
    const sourceView = source.createView({ dimension: "cube" });
    const pass = encoder.beginComputePass({ label: "envmap ggx filter" });
    pass.setPipeline(this.filterPipeline);

    for (let mip = 1; mip < ENVMAP_MIP_COUNT; mip++) {
      const params = this.device.createBuffer({ label: "envmap filter params", size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.device.queue.writeBuffer(params, 0, new Uint32Array([size, taps, mip, 0]));
      const bindGroup = this.device.createBindGroup({
        layout: this.filterPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: sourceView },
          { binding: 1, resource: this.bilinearSampler },
          { binding: 2, resource: { buffer: this.coefficients(type) } },
          { binding: 3, resource: { buffer: params } },
          { binding: 4, resource: destination.createView({ dimension: "2d-array", baseMipLevel: mip, mipLevelCount: 1 }) },
        ],
      });

      const res = Math.max(1, size >> mip);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(Math.ceil((res * res) / 64), 6, 1);
    }

    pass.end();
  }

  private coefficients(type: GGXFilterType): GPUBuffer {
    let buffer = this.coefficientBuffers.get(type);
    if (!buffer) {
      const data = new Float32Array(filterCoefficients(type));
      buffer = this.device.createBuffer({ label: `envmap coeffs ${filterTapCount(type)}`, size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      this.device.queue.writeBuffer(buffer, 0, data);
      this.coefficientBuffers.set(type, buffer);
    }

    return buffer;
  }

  private uniform(data: Float32Array): GPUBuffer {
    const buffer = this.device.createBuffer({ label: "envmap params", size: Math.max(16, data.byteLength), usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.device.queue.writeBuffer(buffer, 0, data);
    return buffer;
  }
}
