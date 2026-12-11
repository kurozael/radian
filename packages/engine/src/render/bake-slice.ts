/**
 * Sliced cubemap compute-bake dispatcher.
 *
 * Heavy procedural cubemap bakes (such as the space skybox and planet/cloud cubemaps) can exceed Windows WDDM's
 * 2-second TDR timeout (`DXGI_ERROR_DEVICE_HUNG`) on integrated GPUs (e.g. Intel Gen12LP / Iris Xe) or mid-range
 * cards if submitted all at once or back-to-back in a single frame.
 *
 * Slicing each face into horizontal bands of {@link BAKE_BAND_ROWS} rows and pacing 1-2 slices per frame (with
 * `onSubmittedWorkDone` backpressure between frames) keeps every GPU packet well under ~100 ms while producing
 * bit-identical output.
 */

/** Number of rows per compute submission band (must be a multiple of the bake workgroup height, 8). */
export const BAKE_BAND_ROWS = 128;

/** Shared `@group(1)` uniform declaration prepended to cubemap bake compute shaders (`x = rowOffset`, `y = face`). */
export const BAKE_SLICE_WGSL = "@group(1) @binding(0) var<uniform> bakeSlice: vec4u;";

/** Cached dynamic-offset uniform table for dispatching cubemap bake slices on a `GPUDevice`. */
export class BakeSliceDispatcher {
  /** Bind group layout for `@group(1) @binding(0)` (`bakeSlice: vec4u` with dynamic offset). */
  readonly layout: GPUBindGroupLayout;
  private readonly stride: number;
  private buffer: GPUBuffer | null = null;
  private bindGroup: GPUBindGroup | null = null;
  private capacityBands = 0;

  constructor(private readonly device: GPUDevice) {
    this.stride = Math.max(256, device.limits?.minUniformBufferOffsetAlignment ?? 256);
    this.layout = device.createBindGroupLayout({
      label: "cubemap bake slice",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 16 },
        },
      ],
    });
  }

  /** Total number of `(face, band)` slices needed to bake a `size x size x 6` cubemap. */
  totalSlices(size: number): number {
    return 6 * Math.max(1, Math.ceil(size / BAKE_BAND_ROWS));
  }

  /**
   * Dispatch up to `maxSlices` horizontal band slices starting at `startSlice` for a `size x size x 6` cubemap,
   * submitting each band as its own command buffer. Returns the next slice index and number of submissions made.
   */
  dispatchSlices(
    pipeline: GPUComputePipeline,
    group0: GPUBindGroup,
    size: number,
    label: string,
    startSlice: number,
    maxSlices: number,
  ): { nextSlice: number; submits: number } {
    const bandsPerFace = Math.max(1, Math.ceil(size / BAKE_BAND_ROWS));
    const total = 6 * bandsPerFace;
    if (startSlice >= total || maxSlices <= 0)
      return { nextSlice: startSlice, submits: 0 };

    this.ensureCapacity(bandsPerFace);
    const groupsX = Math.max(1, Math.ceil(size / 8));
    const endSlice = Math.min(total, startSlice + maxSlices);
    let submits = 0;

    for (let index = startSlice; index < endSlice; index++) {
      const face = Math.floor(index / bandsPerFace);
      const band = index % bandsPerFace;
      const rowOffset = band * BAKE_BAND_ROWS;
      const rows = Math.min(BAKE_BAND_ROWS, size - rowOffset);
      if (rows <= 0)
        continue;

      const slot = face * this.capacityBands + band;
      const encoder = this.device.createCommandEncoder({ label: `${label} f${face} y${rowOffset}` });
      const pass = encoder.beginComputePass({ label });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group0);
      pass.setBindGroup(1, this.bindGroup!, [slot * this.stride]);
      pass.dispatchWorkgroups(groupsX, Math.ceil(rows / 8), 1);
      pass.end();
      this.device.queue.submit([encoder.finish()]);
      submits++;
    }

    return { nextSlice: endSlice, submits };
  }

  /**
   * Dispatch every slice of a `size x size x 6` cubemap bake in `{@link BAKE_BAND_ROWS}`-row bands per face.
   */
  dispatchCubemap(pipeline: GPUComputePipeline, group0: GPUBindGroup, size: number, label: string): number {
    return this.dispatchSlices(pipeline, group0, size, label, 0, this.totalSlices(size)).submits;
  }

  /** Release the dynamic uniform buffer owned by this dispatcher. */
  dispose(): void {
    this.buffer?.destroy();
    this.buffer = null;
    this.bindGroup = null;
    this.capacityBands = 0;
  }

  private ensureCapacity(bandsPerFace: number): void {
    if (this.buffer && this.bindGroup && bandsPerFace <= this.capacityBands)
      return;

    this.buffer?.destroy();
    const totalSlots = 6 * bandsPerFace;
    const byteLength = totalSlots * this.stride;
    const data = new Uint32Array(byteLength / 4);
    const strideU32 = this.stride / 4;
    for (let face = 0; face < 6; face++) {
      for (let band = 0; band < bandsPerFace; band++) {
        const base = (face * bandsPerFace + band) * strideU32;
        data[base] = band * BAKE_BAND_ROWS;
        data[base + 1] = face;
      }
    }

    this.buffer = this.device.createBuffer({
      label: "cubemap bake slices",
      size: byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(this.buffer, 0, data);
    this.bindGroup = this.device.createBindGroup({
      label: "cubemap bake slices",
      layout: this.layout,
      entries: [{ binding: 0, resource: { buffer: this.buffer, offset: 0, size: 16 } }],
    });
    this.capacityBands = bandsPerFace;
  }
}
