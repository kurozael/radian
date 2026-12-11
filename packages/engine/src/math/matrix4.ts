import type { Vector3 } from "./vector3.ts";
import type { Rotation } from "./rotation.ts";

/** Reusable scratch buffer for {@link Matrix4.multiply} so multiplication allocates nothing. */
const MUL_SCRATCH = new Float64Array(16);

/**
 * Column-major 4x4 matrix backed by a Float64Array. Used by the renderer and editor picking; gameplay
 * code should stay on {@link Transform}. Methods write into `this` and return it so per-frame code can
 * reuse instances without allocating.
 */
export class Matrix4 {
  readonly m = new Float64Array(16);

  constructor() {
    this.identity();
  }

  identity(): this {
    this.m.fill(0);
    this.m[0] = this.m[5] = this.m[10] = this.m[15] = 1;
    return this;
  }

  copy(other: Matrix4): this {
    this.m.set(other.m);
    return this;
  }

  /** Compose translation * rotation * scale. */
  fromTRS(position: Vector3, rotation: Rotation, scale: Vector3): this {
    const { x, y, z, w } = rotation;
    const x2 = x + x, y2 = y + y, z2 = z + z;
    const xx = x * x2, xy = x * y2, xz = x * z2;
    const yy = y * y2, yz = y * z2, zz = z * z2;
    const wx = w * x2, wy = w * y2, wz = w * z2;
    const m = this.m;

    m[0] = (1 - (yy + zz)) * scale.x;
    m[1] = (xy + wz) * scale.x;
    m[2] = (xz - wy) * scale.x;
    m[3] = 0;
    m[4] = (xy - wz) * scale.y;
    m[5] = (1 - (xx + zz)) * scale.y;
    m[6] = (yz + wx) * scale.y;
    m[7] = 0;
    m[8] = (xz + wy) * scale.z;
    m[9] = (yz - wx) * scale.z;
    m[10] = (1 - (xx + yy)) * scale.z;
    m[11] = 0;
    m[12] = position.x;
    m[13] = position.y;
    m[14] = position.z;
    m[15] = 1;
    return this;
  }

  /** Compose `(position - origin)` * rotation * scale without allocating a subtracted Vector3. */
  fromTRSOffset(position: Vector3, origin: Vector3, rotation: Rotation, scale: Vector3): this {
    this.fromTRS(position, rotation, scale);
    const m = this.m;
    m[12] -= origin.x;
    m[13] -= origin.y;
    m[14] -= origin.z;
    return this;
  }

  /** this = a * b. Safe when `a` or `b` is `this`. */
  multiply(a: Matrix4, b: Matrix4): this {
    const ae = a.m, be = b.m;
    const out = MUL_SCRATCH;

    for (let col = 0; col < 4; col++) {
      const c4 = col * 4;
      const b0 = be[c4], b1 = be[c4 + 1], b2 = be[c4 + 2], b3 = be[c4 + 3];
      out[c4] = ae[0] * b0 + ae[4] * b1 + ae[8] * b2 + ae[12] * b3;
      out[c4 + 1] = ae[1] * b0 + ae[5] * b1 + ae[9] * b2 + ae[13] * b3;
      out[c4 + 2] = ae[2] * b0 + ae[6] * b1 + ae[10] * b2 + ae[14] * b3;
      out[c4 + 3] = ae[3] * b0 + ae[7] * b1 + ae[11] * b2 + ae[15] * b3;
    }

    this.m.set(out);
    return this;
  }

  invert(source: Matrix4 = this): this {
    const a = source.m;
    const a00 = a[0], a01 = a[1], a02 = a[2], a03 = a[3];
    const a10 = a[4], a11 = a[5], a12 = a[6], a13 = a[7];
    const a20 = a[8], a21 = a[9], a22 = a[10], a23 = a[11];
    const a30 = a[12], a31 = a[13], a32 = a[14], a33 = a[15];
    const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10;
    const b02 = a00 * a13 - a03 * a10, b03 = a01 * a12 - a02 * a11;
    const b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
    const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30;
    const b08 = a20 * a33 - a23 * a30, b09 = a21 * a32 - a22 * a31;
    const b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
    let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;

    if (!det)
      return this.identity();

    det = 1 / det;
    const m = this.m;
    m[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det;
    m[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det;
    m[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det;
    m[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det;
    m[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det;
    m[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det;
    m[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det;
    m[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;
    m[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det;
    m[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det;
    m[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det;
    m[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
    m[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det;
    m[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
    m[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det;
    m[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
    return this;
  }

  /**
   * View matrix for a camera at the origin (camera-relative rendering) with engine axes: the camera looks
   * down its +X, +Y is left and +Z is up. Output is the usual right-handed view space (-Z forward, +Y up).
   */
  viewFromRotation(rotation: Rotation): this {
    const f = rotation.forward, l = rotation.left, u = rotation.up;
    const m = this.m;
    // Rows of the view rotation: view X = -left (right), view Y = up, view Z = -forward.
    m[0] = -l.x; m[4] = -l.y; m[8] = -l.z; m[12] = 0;
    m[1] = u.x; m[5] = u.y; m[9] = u.z; m[13] = 0;
    m[2] = -f.x; m[6] = -f.y; m[10] = -f.z; m[14] = 0;
    m[3] = 0; m[7] = 0; m[11] = 0; m[15] = 1;
    return this;
  }

  /**
   * Reverse-Z perspective projection for WebGPU's 0-1 depth range: the near plane maps to depth 1 and
   * infinity to 0, which keeps precision across planetary distances. `fovY` is in degrees.
   */
  perspectiveReverseZ(fovY: number, aspect: number, near: number): this {
    const f = 1 / Math.tan((fovY * Math.PI) / 360);
    const m = this.m;
    m.fill(0);
    m[0] = f / aspect;
    m[5] = f;
    m[11] = -1;
    m[14] = near;
    return this;
  }

  /** Copy into a Float32Array at `offset` for upload. */
  writeTo(target: Float32Array, offset = 0): void {
    for (let i = 0; i < 16; i++)
      target[offset + i] = this.m[i];
  }
}
