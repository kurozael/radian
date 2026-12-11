/**
 * Resolve multisampled depth to one sample per pixel for post processing, as the engine's `depthresolve.shader` does
 * without upscaling: sample 0 of each pixel (engine, MIT).
 */
export const DEPTH_RESOLVE_WGSL = /* wgsl */ `
@group(0) @binding(0) var sourceDepth: texture_depth_multisampled_2d;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fs(@builtin(position) position: vec4f) -> @builtin(frag_depth) f32 {
  return textureLoad(sourceDepth, vec2i(position.xy), 0);
}
`;
