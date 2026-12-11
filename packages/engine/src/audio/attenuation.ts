import { Curve } from "../math/curve.ts";

/** Inches to metres: world units are inches, air absorption coefficients are per metre. */
export const INCHES_TO_METERS = 0.0254;

/** ISO 9613-1 air absorption at 20 C, 50% relative humidity, in nepers per metre (engine `DirectSoundModel`). */
export const AIR_ABSORPTION = {
  /** Low band. */
  low: 0.000024,
  /** Mid band. */
  mid: 0.000084,
  /** High band. */
  high: 0.00012,
} as const;

/** Distance (in inches) inside which a sound fades from fully spatial to centred (engine binaural near field). */
export const NEAR_FIELD_DISTANCE = 32;

/**
 * the engine's default distance falloff (`SoundEvent.Falloff` / `SoundHandle.Falloff`): full volume at the source, 0.22 at
 * 5% of the range, 0.04 at 20% and silent at the range, as a smooth curve over distance / range.
 */
export const DEFAULT_FALLOFF = new Curve([
  Curve.frame(0, 1, 0, -1.8),
  Curve.frame(0.05, 0.22, 3.5, -3.5),
  Curve.frame(0.2, 0.04, 0.16, -0.16),
  Curve.frame(1, 0),
]);

/** the engine's default stop fade (`SoundHandle.Fadeout`): 1 to 0, eased. */
export const DEFAULT_FADEOUT = new Curve([Curve.frame(0, 1), Curve.frame(1, 0)]);

/** the engine's default start fade (`SoundHandle.Fadein`): 0 to 1, eased. */
export const DEFAULT_FADEIN = new Curve([Curve.frame(0, 0), Curve.frame(1, 1)]);

/**
 * Gain from distance (engine `DirectSoundModel.Apply`): the falloff curve at `distance / range`, clamped to 0-1, so
 * a sound is silent at and beyond its range.
 */
export function distanceAttenuation(distance: number, range: number, falloff: Curve = DEFAULT_FALLOFF): number {
  const t = distance / Math.max(range, 1);
  return falloff.evaluate(t < 0 ? 0 : t > 1 ? 1 : t);
}

/**
 * Air absorption gain for one band (`coefficient` from {@link AIR_ABSORPTION}) over `distance` inches. The browser
 * backend applies the mid band to the whole signal: at the default 15000 inch range the bands differ by under 0.4 dB.
 */
export function airAbsorption(distance: number, coefficient: number = AIR_ABSORPTION.mid): number {
  return Math.exp(-coefficient * distance * INCHES_TO_METERS);
}

/**
 * How spatialized a voice is, 0-1 (engine `Mixer.ConvertToBinaural`): the handle's blend times the mixer's
 * spatializing, eased off inside {@link NEAR_FIELD_DISTANCE} so a sound at the listener's head sits in the middle.
 */
export function spatialBlend(spacialBlend: number, spatializing: number, distance: number): number {
  let blend = spacialBlend * spatializing;
  if (distance < NEAR_FIELD_DISTANCE) {
    const t = (distance - 1) / (NEAR_FIELD_DISTANCE - 1);
    blend *= t < 0 ? 0 : t > 1 ? 1 : t;
  }

  return blend < 0 ? 0 : blend > 1 ? 1 : blend;
}
