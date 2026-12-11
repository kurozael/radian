import { FRAME_WGSL } from "./common.ts";
import { instanceStructWgsl } from "../shader-registry.ts";

/** Fullscreen triangle vertex stage shared by the screen-space passes. */
const FULLSCREEN_WGSL = /* wgsl */ `
struct ScreenOut { @builtin(position) position: vec4f, @location(0) uv: vec2f, @location(1) ndc: vec2f };

@vertex fn vsFullscreen(@builtin(vertex_index) i: u32) -> ScreenOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var out: ScreenOut;
  out.ndc = p * 2.0 - 1.0;
  // Depth 0 is infinitely far away with reverse-Z.
  out.position = vec4f(out.ndc, 0.0, 1.0);
  out.uv = vec2f(p.x, 1.0 - p.y);
  return out;
}
`;

/**
 * Direction to equirectangular sky uv as the engine maps its 2D skies: u runs clockwise from +X (u = -azimuth / 2pi),
 * v from +Z down. Matched against engine captures of Vast's skybox2 (reference captures). Shared by the sky pass and
 * the envmap conversion so reflections line up with the background.
 */
export const SKY_EQUIRECT_WGSL = /* wgsl */ `
fn skyEquirectUv(dir: vec3f) -> vec2f {
  let u = fract(-atan2(dir.y, dir.x) / (2.0 * 3.14159265));
  let v = acos(clamp(dir.z, -1.0, 1.0)) / 3.14159265;
  return vec2f(u, v);
}
`;

/** Equirectangular sky (engine `shaders/sky.shader`) drawn behind everything. */
export const SKY_WGSL = /* wgsl */ `
${FRAME_WGSL}
${FULLSCREEN_WGSL}

@group(0) @binding(0) var<uniform> frame: Frame;
@group(1) @binding(0) var skySampler: sampler;
@group(1) @binding(1) var skyTexture: texture_2d<f32>;

${SKY_EQUIRECT_WGSL}

@fragment fn fs(in: ScreenOut) -> @location(0) vec4f {
  let world = frame.invViewProj * vec4f(in.ndc, 1.0, 1.0);
  let dir = normalize(world.xyz / world.w);
  let uv = skyEquirectUv(dir);
  let sky = textureSampleLevel(skyTexture, skySampler, uv, 0.0).rgb;
  return vec4f(sky * frame.skyTint.rgb, 1.0);
}
`;

/** Debug lines (Gizmo) drawn straight onto the swap chain after tonemapping. */
export const LINES_WGSL = /* wgsl */ `
${FRAME_WGSL}

@group(0) @binding(0) var<uniform> frame: Frame;

struct LineOut { @builtin(position) position: vec4f, @location(0) color: vec4f };

@vertex fn vs(@location(0) position: vec3f, @location(1) color: vec4f) -> LineOut {
  var out: LineOut;
  out.position = frame.viewProj * vec4f(position, 1.0);
  out.color = color;
  return out;
}

@fragment fn fs(in: LineOut) -> @location(0) vec4f {
  return in.color;
}
`;

/**
 * Infinite anti-aliased multi-LOD ground grid on Z = 0 for editor viewports. Drawn after post-processing with
 * hardware reverse-Z depth testing so scene geometry occludes it cleanly and grid tiers cross-fade smoothly to the
 * horizon without a hard cutoff edge.
 */
export const GRID_WGSL = /* wgsl */ `
${FRAME_WGSL}
${FULLSCREEN_WGSL}

@group(0) @binding(0) var<uniform> frame: Frame;

struct GridOut {
  @location(0) color: vec4f,
  @builtin(frag_depth) depth: f32,
};

fn evalGridTier(camXY: vec2f, relXY: vec2f, derivXY: vec2f, cell: f32) -> f32 {
  let invCell = 1.0 / cell;
  // Offset the camera modulo the cell size so grid coordinates stay high-precision far from world origin.
  let base = camXY * invCell - floor(camXY * invCell);
  let coord = base + relXY * invCell;
  let d = max(derivXY * invCell, vec2f(1e-5));
  let dist = abs(fract(coord - 0.5) - 0.5) / d;
  // Attenuate each axis independently before lines compress below 2px apart to eliminate horizon moire.
  let lx = (1.0 - clamp(dist.x, 0.0, 1.0)) * smoothstep(0.65, 0.16, d.x);
  let ly = (1.0 - clamp(dist.y, 0.0, 1.0)) * smoothstep(0.65, 0.16, d.y);
  return max(lx, ly);
}

@fragment fn fs(in: ScreenOut) -> GridOut {
  let world = frame.invViewProj * vec4f(in.ndc, 1.0, 1.0);
  let rayDir = normalize(world.xyz / world.w);
  let camPos = frame.cameraWorld.xyz;

  let camHeight = max(abs(camPos.z), 4.0);
  let maxDist = max(camHeight * 240.0, 16000.0);

  let safeDenom = select(min(rayDir.z, -1e-6), max(rayDir.z, 1e-6), rayDir.z >= 0.0);
  let rawT = -camPos.z / safeDenom;
  let hit = (rawT > 0.0) && (abs(rayDir.z) > 1e-5);

  // Evaluate derivatives in uniform control flow across 2x2 quads before discarding sky pixels.
  let rel = rayDir * clamp(rawT, 0.0, maxDist * 1.5);
  let derivXY = fwidth(rel.xy);

  if (!hit) {
    discard;
  }

  let dist = length(rel.xy);
  if (dist >= maxDist) {
    discard;
  }

  let clip = frame.viewProj * vec4f(rel, 1.0);
  if (clip.w <= 0.0) {
    discard;
  }
  let depth = clip.z / clip.w;
  if (depth <= 0.0 || depth > 1.0) {
    discard;
  }

  // Smooth C0-continuous multi-LOD spacing across powers of 10 based on camera elevation.
  let logH = log2(camHeight) / log2(10.0);
  let level = max(0.0, logH - 1.0);
  let lod = floor(level);
  let lodFade = fract(level);

  let cell0 = pow(10.0, lod);
  let cell1 = cell0 * 10.0;
  let cell2 = cell1 * 10.0;
  let cell3 = cell2 * 10.0;

  let g0 = evalGridTier(camPos.xy, rel.xy, derivXY, cell0);
  let g1 = evalGridTier(camPos.xy, rel.xy, derivXY, cell1);
  let g2 = evalGridTier(camPos.xy, rel.xy, derivXY, cell2);
  let g3 = evalGridTier(camPos.xy, rel.xy, derivXY, cell3);

  let a0 = g0 * 0.055 * (1.0 - lodFade);
  let a1 = g1 * mix(0.105, 0.055, lodFade);
  let a2 = g2 * mix(0.175, 0.105, lodFade);
  let a3 = g3 * mix(0.0, 0.175, lodFade);
  let gridAlpha = max(max(a0, a1), max(a2, a3));

  // Crisp X (red, y = 0) and Y (green, x = 0) world axes extending cleanly into the horizon.
  let worldXY = camPos.xy + rel.xy;
  let dw = max(derivXY, vec2f(1e-4));
  let xAxis = 1.0 - clamp(abs(worldXY.y) / (dw.y * 1.35), 0.0, 1.0);
  let yAxis = 1.0 - clamp(abs(worldXY.x) / (dw.x * 1.35), 0.0, 1.0);

  let distFade = pow(clamp(1.0 - dist / maxDist, 0.0, 1.0), 1.8);
  let angleFade = smoothstep(0.002, 0.045, abs(rayDir.z));
  let fade = distFade * angleFade;

  var rgb = vec3f(0.84, 0.88, 0.96);
  var alpha = gridAlpha;

  let axisAlphaX = xAxis * 0.65;
  let axisAlphaY = yAxis * 0.65;
  if (axisAlphaX >= axisAlphaY && axisAlphaX > alpha) {
    rgb = vec3f(0.92, 0.34, 0.30);
    alpha = axisAlphaX;
  } else if (axisAlphaY > alpha) {
    rgb = vec3f(0.34, 0.72, 0.40);
    alpha = axisAlphaY;
  }

  alpha *= fade;
  if (alpha < 0.002) {
    discard;
  }

  var out: GridOut;
  out.color = vec4f(rgb, alpha);
  out.depth = depth;
  return out;
}
`;

/** Object-id pass for editor picking, generated per instance stride. */
export function pickWgsl(customSlots: number): string {
  return /* wgsl */ `
${FRAME_WGSL}
${instanceStructWgsl(customSlots)}

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> instances: array<Instance>;
@group(0) @binding(2) var<storage, read> instanceIds: array<u32>;

struct PickOut { @builtin(position) position: vec4f, @location(0) @interpolate(flat) id: u32 };

@vertex fn vs(@location(0) position: vec3f, @builtin(instance_index) ii: u32) -> PickOut {
  let slot = instanceIds[ii];
  let inst = instances[slot];
  let world = inst.model * vec4f(position, 1.0) - vec4f(frame.anchorOffset.xyz, 0.0);
  var out: PickOut;
  out.position = frame.viewProj * world;
  out.id = bitcast<u32>(inst.misc.x);
  return out;
}

@fragment fn fs(in: PickOut) -> @location(0) u32 {
  return in.id;
}
`;
}
