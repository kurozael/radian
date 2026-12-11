/**
 * Bend Studio's screen-space shadow dispatch list (bend_sss_cpu.h, Apache-2.0, Copyright 2023 Sony Interactive
 * Entertainment) as the engine's `ContactShadows.BuildDispatchList` ports it (engine, MIT). Pure maths, no GPU.
 */

/** Threads per wavefront, the Bend header's `WAVE_SIZE` (must match the shader's workgroup size). */
export const SSS_WAVE_SIZE = 64;

/** Viewport long-edge threshold at or above which contact shadows trace at half resolution (preserving screen reach). */
export const CONTACT_SHADOWS_HALF_RES_THRESHOLD = 1600;

/** Whether contact shadows should trace at half resolution for a viewport of `(width, height)`. */
export function useHalfResContactShadows(width: number, height: number): boolean {
  return Math.max(width, height) >= CONTACT_SHADOWS_HALF_RES_THRESHOLD && width >= 4 && height >= 4;
}

/** Most dispatches one light needs (two per screen quadrant around the light). */
export const SSS_MAX_DISPATCHES = 8;

/** One Bend wavefront dispatch: workgroup counts and the wave offset in pixels. */
export interface SssDispatch {
  /** Workgroups along x, y and z. */
  waveCount0: number;
  waveCount1: number;
  waveCount2: number;
  /** Pixel offset of the dispatch's first wave (`DispatchData::WaveOffset_Shader`). */
  waveOffsetX: number;
  /** Pixel offset of the dispatch's first wave along y. */
  waveOffsetY: number;
}

/** A light's dispatch list (`DispatchList`). */
export interface SssDispatchList {
  /** The light in pixels (xy), its projected depth (z) and the side of the camera it is on (w, +1 or -1). */
  lightCoordinate: [number, number, number, number];
  /** Dispatches in use. */
  count: number;
  /** {@link SSS_MAX_DISPATCHES} entries; the first {@link count} are valid. */
  dispatches: SssDispatch[];
}

/** An empty dispatch list to fill with {@link buildDispatchList}. */
export function createDispatchList(): SssDispatchList {
  const dispatches: SssDispatch[] = [];
  for (let i = 0; i < SSS_MAX_DISPATCHES; i++)
    dispatches.push({ waveCount0: 0, waveCount1: 0, waveCount2: 0, waveOffsetX: 0, waveOffsetY: 0 });

  return { lightCoordinate: [0, 0, 0, 0], count: 0, dispatches };
}

/** C# integer division (truncates toward zero). */
function intDiv(a: number, b: number): number {
  return Math.trunc(a / b);
}

function copyDispatch(target: SssDispatch, source: SssDispatch): void {
  target.waveCount0 = source.waveCount0;
  target.waveCount1 = source.waveCount1;
  target.waveCount2 = source.waveCount2;
  target.waveOffsetX = source.waveOffsetX;
  target.waveOffsetY = source.waveOffsetY;
}

/**
 * Bend Studio's `BuildDispatchList` (bend_sss_cpu.h, Apache-2.0) as the engine's `ContactShadows.BuildDispatchList` ports
 * it (engine, MIT): split the screen into quadrants around the light's projected position and cover each with waves
 * of {@link SSS_WAVE_SIZE} pixels marching toward the light. `lightProjection` is the view-projection applied to the
 * direction towards the light (w = 0), clip space with reverse-Z.
 */
export function buildDispatchList(lightProjection: ArrayLike<number>, viewportWidth: number, viewportHeight: number, out: SssDispatchList = createDispatchList()): SssDispatchList {
  const WaveSize = SSS_WAVE_SIZE;
  const [lx, ly, lz, lw] = [lightProjection[0], lightProjection[1], lightProjection[2], lightProjection[3]];

  // Keep the light within 2^17px: further out (w ~ 0) float32 loses sub-pixel precision and the waves leave 1px seams.
  const MaxLightPixels = 131072;
  const xyExtent = Math.max(Math.abs(lx) * viewportWidth, Math.abs(ly) * viewportHeight) * 0.5;
  const fpLimit = Math.max(0.000002 * WaveSize, xyExtent / MaxLightPixels);

  let xyLightW = lw;
  if (xyLightW >= 0 && xyLightW < fpLimit)
    xyLightW = fpLimit;
  else if (xyLightW < 0 && xyLightW > -fpLimit)
    xyLightW = -fpLimit;

  const coordinate = out.lightCoordinate;
  coordinate[0] = Math.fround(((lx / xyLightW) * 0.5 + 0.5) * viewportWidth);
  coordinate[1] = Math.fround(((ly / xyLightW) * -0.5 + 0.5) * viewportHeight);
  coordinate[2] = lw === 0 ? 0 : lz / lw;
  // Clamped w, so the direction matches the side the light was placed on.
  coordinate[3] = xyLightW > 0 ? 1 : -1;

  const lightX = Math.trunc(coordinate[0] + 0.5);
  const lightY = Math.trunc(coordinate[1] + 0.5);

  const biased0 = 0 - lightX;
  const biased1 = -(viewportHeight - lightY);
  const biased2 = viewportWidth - lightX;
  const biased3 = -(0 - lightY);

  const dispatches = out.dispatches;
  let count = 0;

  for (let q = 0; q < 4; q++) {
    const vertical = q === 0 || q === 3;

    const bounds0 = intDiv(Math.max(0, (q & 1) !== 0 ? biased0 : -biased2), WaveSize);
    const bounds1 = intDiv(Math.max(0, (q & 2) !== 0 ? biased1 : -biased3), WaveSize);
    const bounds2 = intDiv(Math.max(0, ((q & 1) !== 0 ? biased2 : -biased0) + WaveSize * (vertical ? 1 : 2) - 1), WaveSize);
    const bounds3 = intDiv(Math.max(0, ((q & 2) !== 0 ? biased3 : -biased1) + WaveSize * (vertical ? 2 : 1) - 1), WaveSize);

    if (bounds2 - bounds0 <= 0 || bounds3 - bounds1 <= 0)
      continue;

    const biasX = q === 2 || q === 3 ? 1 : 0;
    const biasY = q === 1 || q === 3 ? 1 : 0;

    const first = count++;
    const disp = dispatches[first];
    disp.waveCount0 = WaveSize;
    disp.waveCount1 = bounds2 - bounds0;
    disp.waveCount2 = bounds3 - bounds1;
    disp.waveOffsetX = ((q & 1) !== 0 ? bounds0 : -bounds2) + biasX;
    disp.waveOffsetY = ((q & 2) !== 0 ? -bounds3 : bounds1) + biasY;

    let axisDelta = +biased0 - biased1;
    if (q === 1)
      axisDelta = +biased2 + biased1;
    if (q === 2)
      axisDelta = -biased0 - biased3;
    if (q === 3)
      axisDelta = -biased2 + biased3;

    axisDelta = intDiv(axisDelta + WaveSize - 1, WaveSize);
    if (axisDelta <= 0)
      continue;

    const second = count++;
    const disp2 = dispatches[second];
    copyDispatch(disp2, disp);

    if (q === 0) {
      disp2.waveCount2 = Math.min(disp.waveCount2, axisDelta);
      disp.waveCount2 -= disp2.waveCount2;
      disp2.waveOffsetY = disp.waveOffsetY + disp.waveCount2;
      disp2.waveOffsetX--;
      disp2.waveCount1++;
    } else if (q === 1) {
      disp2.waveCount1 = Math.min(disp.waveCount1, axisDelta);
      disp.waveCount1 -= disp2.waveCount1;
      disp2.waveOffsetX = disp.waveOffsetX + disp.waveCount1;
      disp2.waveCount2++;
    } else if (q === 2) {
      disp2.waveCount1 = Math.min(disp.waveCount1, axisDelta);
      disp.waveCount1 -= disp2.waveCount1;
      disp.waveOffsetX += disp2.waveCount1;
      disp2.waveCount2++;
      disp2.waveOffsetY--;
    } else {
      disp2.waveCount2 = Math.min(disp.waveCount2, axisDelta);
      disp.waveCount2 -= disp2.waveCount2;
      disp.waveOffsetY += disp2.waveCount2;
      disp2.waveCount1++;
    }

    // An empty half is replaced by the last dispatch in the list (C# `disp = dispatches[--dispatchCount]`).
    if (disp2.waveCount1 <= 0 || disp2.waveCount2 <= 0)
      copyDispatch(disp2, dispatches[--count]);
    if (disp.waveCount1 <= 0 || disp.waveCount2 <= 0)
      copyDispatch(disp, dispatches[--count]);
  }

  for (let i = 0; i < count; i++) {
    dispatches[i].waveOffsetX *= WaveSize;
    dispatches[i].waveOffsetY *= WaveSize;
  }

  out.count = count;
  return out;
}
