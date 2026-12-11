/**
 * GPU-free light packing for the lighting uniform, ported from the engine (MIT): `Light.TemperatureColor` /
 * `Light.ApplyLightColor` (engine/Sandbox.Engine/Scene/Components/Light/Light.cs) and `LightBinnerFeature.Pack`
 * (engine/Sandbox.SceneRenderer/Pipeline/Features/LightBinnerFeature.Lights.cs).
 */

/** `BinnedLight.Type` values (engine `LightType`, common/lightbinner.hlsl). */
export const LightType = {
  Point: 1,
  Directional: 2,
  Spot: 3,
} as const;

/** Floats per `BinnedLight` in the lighting uniform. */
export const BINNED_LIGHT_FLOATS = 24;

/** `LightFlags.DiffuseEnabled | SpecularEnabled | TransmissiveEnabled`. */
export const LIGHT_FLAGS_ALL = 0x2 | 0x4 | 0x8;

/** sRGB-encoded component to linear. */
export function srgbToLinear(v: number): number {
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/**
 * Blackbody tint for a temperature in Kelvin, linear (engine `Light.TemperatureColor`: the ColorGrading.shader
 * fit, sRGB to linear).
 */
export function temperatureColor(kelvin: number): [number, number, number] {
  const temperature = kelvin * 0.01;
  let red: number, green: number, blue: number;

  if (temperature <= 66) {
    red = 1;
    green = 0.39008158 * Math.log(temperature) - 0.63184144;
  } else {
    red = 1.29293619 * Math.pow(temperature - 60, -0.13320476);
    green = 1.12989086 * Math.pow(temperature - 60, -0.07551485);
  }

  if (temperature >= 66)
    blue = 1;
  else if (temperature <= 19)
    blue = 0;
  else
    blue = 0.54320679 * Math.log(temperature - 10) - 1.19625409;

  const clamp = (v: number) => Math.min(Math.max(v, 0), 1);
  return [srgbToLinear(clamp(red)), srgbToLinear(clamp(green)), srgbToLinear(clamp(blue))];
}

const temperatureWhite = temperatureColor(6500);

/**
 * The color a light renders with: tint * intensity * temperature normalized so 6500 K is exactly white
 * (engine `Light.ApplyLightColor`). Writes rgb into `out` at `offset`.
 */
export function lightRenderColor(out: Float32Array, offset: number, tint: { r: number; g: number; b: number }, intensity: number, kelvin: number): void {
  const t = kelvin === 6500 ? temperatureWhite : temperatureColor(Math.min(Math.max(kelvin, 1000), 40000));
  const i = Number.isFinite(intensity) ? Math.max(0, intensity) : 1;
  out[offset] = tint.r * i * (t[0] / temperatureWhite[0]);
  out[offset + 1] = tint.g * i * (t[1] / temperatureWhite[1]);
  out[offset + 2] = tint.b * i * (t[2] / temperatureWhite[2]);
}

/**
 * Pack a point or spot light the way the engine's light binner does (`LightBinnerFeature.Pack`, the same as native
 * `CLightBinnerStandard::AddLight`): quadratic falloff is the component's attenuation / 10000, biased so it
 * reaches zero at the radius. `rel` is the light position relative to the camera. `linear` is the light's raw linear
 * attenuation (engine `SceneLight.LinearAttenuation`, which the native packing keeps and `ParticleLightRenderer`
 * sets); the bias then covers both terms (`1 / (linear * r + quadratic * r^2)`), so the falloff still ends at r.
 */
export function packBinnedLight(out: Float32Array, offset: number, rel: { x: number; y: number; z: number }, forward: { x: number; y: number; z: number } | null, radius: number, attenuation: number, coneInner: number, coneOuter: number, linear = 0): void {
  const quadratic = attenuation / 10000;
  const linearFalloff = Math.max(0, linear);
  const atRadius = linearFalloff * radius + quadratic * radius * radius;
  out[offset] = rel.x;
  out[offset + 1] = rel.y;
  out[offset + 2] = rel.z;
  out[offset + 3] = radius;
  out[offset + 4] = forward?.x ?? 0;
  out[offset + 5] = forward?.y ?? 0;
  out[offset + 6] = forward?.z ?? 0;
  out[offset + 7] = forward ? LightType.Spot : LightType.Point;
  out[offset + 11] = LIGHT_FLAGS_ALL;
  out[offset + 12] = linearFalloff;
  out[offset + 13] = quadratic;
  out[offset + 14] = atRadius > 0 ? 1 / atRadius : 0;
  out[offset + 15] = radius * radius;

  if (forward) {
    const rad = Math.PI / 180;
    const cosInner = Math.cos(Math.min(coneInner, coneOuter) * rad);
    const cosOuter = Math.cos(coneOuter * rad);
    out[offset + 16] = cosInner;
    out[offset + 17] = cosOuter;
    out[offset + 18] = 1 / Math.max(0.01, cosInner - cosOuter);
    out[offset + 19] = Math.tan(coneOuter * rad);
  } else {
    // No cone: a zero direction makes every pixel's cone term exactly 1.
    out[offset + 16] = 0;
    out[offset + 17] = -1;
    out[offset + 18] = 1;
    out[offset + 19] = 0;
  }

  // No shadow map until the shadow mapper assigns one (engine ShadowMapIndex 0xFFFFFFFF).
  out[offset + 20] = -1;
  out[offset + 21] = 0;
  out[offset + 22] = 0;
  out[offset + 23] = 0;
}

