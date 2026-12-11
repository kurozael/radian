/**
 * How a material blends over what is behind it (engine `Sandbox.Rendering.BlendMode`): `BlitOverlay` and trails both
 * take it.
 */
export enum BlendMode {
  /** Alpha blending. */
  Normal = 0,
  /** Darkens. */
  Multiply = 1,
  /** The brighter of the two wins (drawn additively by trails). */
  Lighten = 2,
  /** Premultiplied alpha. */
  PremultipliedAlpha = 3,
}
