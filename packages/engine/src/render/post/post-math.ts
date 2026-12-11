import { Curve } from "../../math/curve.ts";

/**
 * CPU-side maths for the post pipeline, free of WebGPU types so it runs under vitest. Ported from the engine (MIT):
 * colour temperature and grading-curve packing from `game/core/shaders/ColorGrading.shader` and
 * `Effects/ColorGrading.cs`; auto exposure reproduces the native `TonemapFrameUpdate`, whose source is not public, from
 * its measured behaviour (see {@link computeExposureTarget} and {@link adaptExposure}).
 */

/** Luminance histogram bins. Bin 0 counts (near) black pixels; bins 1..63 split {@link HISTOGRAM_MIN_LOG2}..{@link HISTOGRAM_MAX_LOG2}. */
export const HISTOGRAM_BINS = 64;

/** log2 luminance at the bottom of bin 1. */
export const HISTOGRAM_MIN_LOG2 = -14;

/** log2 luminance at the top of the last bin. */
export const HISTOGRAM_MAX_LOG2 = 6;

/** Luminance below which a pixel lands in the black bin. */
export const HISTOGRAM_BLACK = 2 ** HISTOGRAM_MIN_LOG2;

/** Auto exposure inputs (engine `CameraComponent.AutoExposureSetup`). */
export interface ExposureSettings {
  /** Lowest exposure scale. */
  minimum: number;
  /** Highest exposure scale. */
  maximum: number;
  /** Exposure compensation in stops. */
  compensation: number;
  /** Adaptation rate, scaling the adaptation speeds (engine default 1). */
  rate: number;
}

/** The exposed luminance the frame's median luminance settles on (engine: 0.25 / median, measured). */
export const EXPOSURE_KEY = 0.25;

/** Median luminance below which engine meters as if this bright: dark space settles at {@link EXPOSURE_KEY} / 0.0072. */
export const EXPOSURE_LUMINANCE_FLOOR = 0.0072;

/** Fraction of the distance to the target, in stops, still left after one second of adaptation. */
export const EXPOSURE_SMOOTHING = 0.6;

/** Fastest exposure rise, in stops per second at rate 1 (a dark scene brightening). */
export const EXPOSURE_SPEED_UP = 1;

/** Fastest exposure fall, in stops per second at rate 1 (a bright scene darkening). */
export const EXPOSURE_SPEED_DOWN = 2;

/** The histogram bin a linear luminance falls in. Mirrors the WGSL in `exposure.ts`. */
export function histogramBin(luminance: number): number {
  if (!(luminance > HISTOGRAM_BLACK))
    return 0;

  const t = (Math.log2(luminance) - HISTOGRAM_MIN_LOG2) / (HISTOGRAM_MAX_LOG2 - HISTOGRAM_MIN_LOG2);
  return 1 + Math.min(HISTOGRAM_BINS - 2, Math.max(0, Math.floor(t * (HISTOGRAM_BINS - 1))));
}

/** log2 luminance at the lower edge of bin `bin` (1..63). */
function binLowerLog2(bin: number): number {
  return HISTOGRAM_MIN_LOG2 + ((bin - 1) / (HISTOGRAM_BINS - 1)) * (HISTOGRAM_MAX_LOG2 - HISTOGRAM_MIN_LOG2);
}

/** Linear luminance at the centre of bin `bin`; zero for the black bin. */
export function histogramBinLuminance(bin: number): number {
  if (bin <= 0)
    return 0;

  return 2 ** (binLowerLog2(bin + 0.5));
}

/**
 * The exposure scale auto exposure is heading for, from a luminance histogram of the pre-exposure HDR frame. engine
 * meters the median: half the pixels brighter, half darker, so bright effects that cover less than half the screen
 * leave exposure alone and a scene filling the view sets it. Measured in the engine 26.11 through
 * `RenderTools.TonemapFrameUpdate` with opaque bands of known luminance: exposure settles at {@link EXPOSURE_KEY}
 * over the median (within a third of a stop), the median floored at {@link EXPOSURE_LUMINANCE_FLOOR}, then clamped to
 * the min/max range. Compensation is applied by {@link exposureOutput}, after adaptation.
 */
export function computeExposureTarget(histogram: ArrayLike<number>, settings: ExposureSettings): number {
  const minimum = Math.min(settings.minimum, settings.maximum);
  const maximum = Math.max(settings.minimum, settings.maximum);

  let total = 0;
  for (let bin = 0; bin < HISTOGRAM_BINS; bin++)
    total += histogram[bin];

  if (total <= 0)
    return Math.min(maximum, Math.max(minimum, 1));

  // Walk up from black to the bin holding the middle pixel, interpolating in log2 within it.
  const half = total / 2;
  let median = 0;
  let accumulated = histogram[0];
  if (accumulated < half) {
    const binWidth = (HISTOGRAM_MAX_LOG2 - HISTOGRAM_MIN_LOG2) / (HISTOGRAM_BINS - 1);
    for (let bin = 1; bin < HISTOGRAM_BINS; bin++) {
      const count = histogram[bin];
      if (count > 0 && accumulated + count >= half) {
        median = 2 ** (binLowerLog2(bin) + ((half - accumulated) / count) * binWidth);
        break;
      }

      accumulated += count;
    }
  }

  return Math.min(maximum, Math.max(minimum, EXPOSURE_KEY / Math.max(median, EXPOSURE_LUMINANCE_FLOOR)));
}

/**
 * One adaptation step towards `target`, in stops: the remaining distance shrinks to {@link EXPOSURE_SMOOTHING} of
 * itself each second, no faster than {@link EXPOSURE_SPEED_UP} stops per second up and {@link EXPOSURE_SPEED_DOWN}
 * down, all scaled by `rate` (the engine's measured `TonemapFrameUpdate` at rate 1).
 */
export function adaptExposure(current: number, target: number, rate: number, deltaTime: number): number {
  if (!(current > 0) || !(target > 0))
    return target;

  const dt = Math.max(0, deltaTime) * Math.max(rate, 0);
  const distance = Math.log2(target / current);
  let step = distance * (1 - EXPOSURE_SMOOTHING ** dt);
  step = Math.min(step, EXPOSURE_SPEED_UP * dt);
  step = Math.max(step, -EXPOSURE_SPEED_DOWN * dt);
  return current * 2 ** step;
}

/** The scale the shaders multiply HDR colour by: the adapted exposure times 2^compensation. */
export function exposureOutput(adapted: number, compensation: number): number {
  return adapted * 2 ** compensation;
}

/**
 * Kelvin to an RGB white balance multiplier, a port of `TemperatureToRGB` in the engine `ColorGrading.shader`. Runs on
 * the CPU once per frame instead of per pixel; the maths is identical.
 */
export function temperatureToRgb(kelvin: number): [number, number, number] {
  const saturate = (v: number) => Math.min(1, Math.max(0, v));
  const t = Math.min(40000, Math.max(1000, kelvin)) * 0.01;
  let r: number;
  let g: number;
  let b: number;

  if (t <= 66) {
    r = 1;
    g = saturate(0.39008157876901960784 * Math.log(t) - 0.63184144378862745098);
  } else {
    const x = t - 60;
    r = saturate(1.29293618606274509804 * Math.pow(x, -0.1332047592));
    g = saturate(1.12989086089529411765 * Math.pow(x, -0.0755148492));
  }

  if (t >= 66)
    b = 1;
  else if (t <= 19)
    b = 0;
  else
    b = saturate(0.54320678911019607843 * Math.log(t - 10) - 1.19625408914);

  return [Math.fround(r), Math.fround(g), Math.fround(b)];
}

/** Floats {@link packGradingCurve} writes: 4 frames (time, value, in, out), the divisors and the frame count. */
export const GRADING_CURVE_FLOATS = 24;

/**
 * Pack a curve the way engine `ColorGrading.ProcessCurve` feeds the shader: up to four frames as
 * (time, value, in, out), the reciprocals of the time deltas between them, and the frame count.
 */
export function packGradingCurve(curve: Curve, out: Float32Array, offset: number): void {
  const count = Math.min(4, curve.length);
  out.fill(0, offset, offset + GRADING_CURVE_FLOATS);
  for (let i = 0; i < count; i++) {
    const f = curve.frames[i];
    out[offset + i * 4] = f.time;
    out[offset + i * 4 + 1] = f.value;
    out[offset + i * 4 + 2] = f.in;
    out[offset + i * 4 + 3] = f.out;
  }

  for (let i = 0; i < count - 1 && i < 3; i++)
    out[offset + 16 + i] = 1 / Math.max(curve.frames[i + 1].time - curve.frames[i].time, 0.00001);

  out[offset + 20] = count;
}

/** CPU mirror of the shader's `GetYonCurve`, evaluating a curve packed by {@link packGradingCurve}. */
export function evaluateGradingCurve(packed: Float32Array, offset: number, x: number): number {
  const count = packed[offset + 20];
  if (count === 0)
    return 0;

  const frame = (i: number, c: number) => packed[offset + i * 4 + c];
  const last = count - 1;
  if (frame(0, 0) > x)
    return frame(0, 1);

  if (frame(last, 0) <= x)
    return frame(last, 1);

  for (let i = 1; i <= last; i++) {
    if (frame(i, 0) >= x) {
      const t = (x - frame(i - 1, 0)) * packed[offset + 16 + i - 1];
      const it = -frame(i, 2);
      const ot = frame(i - 1, 3);
      const dx = frame(i, 0) - frame(i - 1, 0);
      const dy = frame(i, 1) - frame(i - 1, 1);
      return frame(i - 1, 1) + t * (t * (t * ((it + ot) * dx - 2 * dy) + (-it - 2 * ot) * dx + 3 * dy) + ot * dx);
    }
  }

  return 0;
}
