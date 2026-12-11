import { Angles, Color, Guid, Rotation, Vector2, Vector3 } from "@radianengine/engine";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Largest component magnitude after dropping the biggest one in smallest-three quaternion packing. */
const SQRT1_2 = Math.SQRT1_2;

/** Quantization scale for one smallest-three component (signed 16 bits over [-1/sqrt2, 1/sqrt2]). */
const ROTATION_SCALE = 32767 / SQRT1_2;

/**
 * Growable little-endian binary writer (the write half of the engine `ByteStream`). Writers can be rented
 * from a pool with {@link ByteWriter.rent} on hot paths and returned with {@link ByteWriter.release}.
 */
export class ByteWriter {
  private buffer: Uint8Array<ArrayBuffer>;
  private dv: DataView;

  /** Bytes written so far. */
  length = 0;

  constructor(capacity = 256) {
    this.buffer = new Uint8Array(Math.max(16, capacity));
    this.dv = new DataView(this.buffer.buffer);
  }

  private static readonly pool: ByteWriter[] = [];

  /** Borrow a cleared writer from the pool. */
  static rent(): ByteWriter {
    const writer = ByteWriter.pool.pop() ?? new ByteWriter(512);
    writer.length = 0;
    return writer;
  }

  /** Return a writer to the pool. Do not touch it afterwards. */
  static release(writer: ByteWriter): void {
    // Oversized writers are dropped so one huge snapshot doesn't pin memory forever.
    if (ByteWriter.pool.length < 64 && writer.buffer.byteLength <= 1 << 20)
      ByteWriter.pool.push(writer);
  }

  /** Make room for `bytes` more bytes. */
  ensure(bytes: number): void {
    const needed = this.length + bytes;
    if (needed <= this.buffer.byteLength)
      return;

    let capacity = this.buffer.byteLength * 2;
    while (capacity < needed)
      capacity *= 2;

    const next = new Uint8Array(capacity);
    next.set(this.buffer.subarray(0, this.length));
    this.buffer = next;
    this.dv = new DataView(next.buffer);
  }

  /** Clear for reuse without releasing the buffer. */
  reset(): this {
    this.length = 0;
    return this;
  }

  u8(value: number): this {
    this.ensure(1);
    this.buffer[this.length++] = value;
    return this;
  }

  i8(value: number): this {
    this.ensure(1);
    this.dv.setInt8(this.length++, value);
    return this;
  }

  u16(value: number): this {
    this.ensure(2);
    this.dv.setUint16(this.length, value, true);
    this.length += 2;
    return this;
  }

  i16(value: number): this {
    this.ensure(2);
    this.dv.setInt16(this.length, value, true);
    this.length += 2;
    return this;
  }

  u32(value: number): this {
    this.ensure(4);
    this.dv.setUint32(this.length, value >>> 0, true);
    this.length += 4;
    return this;
  }

  i32(value: number): this {
    this.ensure(4);
    this.dv.setInt32(this.length, value | 0, true);
    this.length += 4;
    return this;
  }

  f32(value: number): this {
    this.ensure(4);
    this.dv.setFloat32(this.length, value, true);
    this.length += 4;
    return this;
  }

  f64(value: number): this {
    this.ensure(8);
    this.dv.setFloat64(this.length, value, true);
    this.length += 8;
    return this;
  }

  bool(value: boolean): this {
    return this.u8(value ? 1 : 0);
  }

  /**
   * Unsigned LEB128 for any non-negative safe integer (up to 2^53). Small values (lengths, counts,
   * ids) cost one or two bytes.
   */
  varUint(value: number): this {
    if (value < 0 || !Number.isSafeInteger(value))
      throw new RangeError(`varUint out of range: ${value}`);

    return this.leb128(value);
  }

  /** LEB128 without the safe-integer check (zigzag of +/-2^52 reaches 2^53, still exact in a double). */
  private leb128(value: number): this {
    this.ensure(8);
    while (value >= 0x80) {
      this.buffer[this.length++] = (value % 0x80) | 0x80;
      value = Math.floor(value / 0x80);
      this.ensure(1);
    }

    this.buffer[this.length++] = value;
    return this;
  }

  /**
   * Zigzag-encoded signed varint for integers within +/-2^52 - C# `long` fields (credits) travel this
   * way. Larger magnitudes cannot zigzag exactly in a double; use f64 for those.
   */
  varInt(value: number): this {
    if (!Number.isInteger(value) || Math.abs(value) > VARINT_LIMIT)
      throw new RangeError(`varInt out of range: ${value}`);

    return this.leb128(value >= 0 ? value * 2 : -value * 2 - 1);
  }

  /** UTF-8 string with a varint byte-length prefix. Null and undefined write as empty. */
  string(value: string | null | undefined): this {
    const text = value ?? "";
    if (text.length === 0)
      return this.u8(0);

    // Short ASCII (names, ids, addresses) is written directly: TextEncoder.encodeInto needs a subarray view per
    // call, which cost more than the copy for strings this size.
    if (text.length < 0x80) {
      this.ensure(1 + text.length);
      const buffer = this.buffer;
      const start = this.length + 1;
      let i = 0;
      for (; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code >= 0x80)
          break;

        buffer[start + i] = code;
      }

      if (i === text.length) {
        buffer[this.length] = text.length;
        this.length = start + text.length;
        return this;
      }
    }

    // Worst case is 3 bytes per UTF-16 unit; encode straight into the buffer after the prefix.
    const max = text.length * 3;
    const prefixSize = max < 0x80 ? 1 : max < 0x4000 ? 2 : max < 0x200000 ? 3 : 5;
    // Reserve the varint's worst case too, so writing the prefix can never reallocate under the payload.
    this.ensure(8 + max);

    const start = this.length + prefixSize;
    const { written } = encoder.encodeInto(text, this.buffer.subarray(start, start + max));

    // Write the real length, then shift the payload if the prefix ended up shorter than reserved.
    const before = this.length;
    this.varUint(written);
    const actualPrefix = this.length - before;
    if (actualPrefix !== prefixSize)
      this.buffer.copyWithin(this.length, start, start + written);

    this.length += written;
    return this;
  }

  /** 16-byte guid (RFC 4122 byte order). Empty or null writes the zero guid. */
  guid(value: Guid | null | undefined): this {
    this.ensure(16);
    Guid.toBytes(value || Guid.empty, this.buffer, this.length);
    this.length += 16;
    return this;
  }

  vector2(value: Vector2): this {
    this.ensure(8);
    const dv = this.dv;
    const at = this.length;
    dv.setFloat32(at, value.x, true);
    dv.setFloat32(at + 4, value.y, true);
    this.length = at + 8;
    return this;
  }

  vector3(value: Vector3): this {
    this.ensure(12);
    const dv = this.dv;
    const at = this.length;
    dv.setFloat32(at, value.x, true);
    dv.setFloat32(at + 4, value.y, true);
    dv.setFloat32(at + 8, value.z, true);
    this.length = at + 12;
    return this;
  }

  angles(value: Angles): this {
    this.ensure(12);
    const dv = this.dv;
    const at = this.length;
    dv.setFloat32(at, value.pitch, true);
    dv.setFloat32(at + 4, value.yaw, true);
    dv.setFloat32(at + 8, value.roll, true);
    this.length = at + 12;
    return this;
  }

  color(value: Color): this {
    this.ensure(16);
    const dv = this.dv;
    const at = this.length;
    dv.setFloat32(at, value.r, true);
    dv.setFloat32(at + 4, value.g, true);
    dv.setFloat32(at + 8, value.b, true);
    dv.setFloat32(at + 12, value.a, true);
    this.length = at + 16;
    return this;
  }

  /** Full-precision quaternion: four float32s (16 bytes), matching the engine's ByteStream. */
  rotationRaw(value: Rotation): this {
    this.ensure(16);
    const dv = this.dv;
    const at = this.length;
    dv.setFloat32(at, value.x, true);
    dv.setFloat32(at + 4, value.y, true);
    dv.setFloat32(at + 8, value.z, true);
    dv.setFloat32(at + 12, value.w, true);
    this.length = at + 16;
    return this;
  }

  /**
   * Smallest-three compressed quaternion (7 bytes): the index of the largest component plus the
   * other three quantized to 16 bits. Error is well under 0.01 degrees.
   */
  rotation(value: Rotation): this {
    // Math.hypot is several times slower than the plain sum of squares, and this runs per moving entity per net tick.
    const lengthSquared = value.x * value.x + value.y * value.y + value.z * value.z + value.w * value.w;
    const invLen = lengthSquared > 0 ? 1 / Math.sqrt(lengthSquared) : 1;
    let x = value.x * invLen, y = value.y * invLen, z = value.z * invLen, w = value.w * invLen;

    const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z), aw = Math.abs(w);
    let largest = 0;
    let max = ax;
    if (ay > max) { largest = 1; max = ay; }
    if (az > max) { largest = 2; max = az; }
    if (aw > max) { largest = 3; max = aw; }

    // q and -q are the same rotation; flip so the dropped component is positive.
    const sign = (largest === 0 ? x : largest === 1 ? y : largest === 2 ? z : w) < 0 ? -1 : 1;
    x *= sign; y *= sign; z *= sign; w *= sign;

    this.ensure(7);
    const dv = this.dv;
    let at = this.length;
    this.buffer[at++] = largest;
    if (largest !== 0) { dv.setInt16(at, quantizeRotation(x), true); at += 2; }
    if (largest !== 1) { dv.setInt16(at, quantizeRotation(y), true); at += 2; }
    if (largest !== 2) { dv.setInt16(at, quantizeRotation(z), true); at += 2; }
    if (largest !== 3) { dv.setInt16(at, quantizeRotation(w), true); at += 2; }
    this.length = at;
    return this;
  }

  /** Bytes with a varint length prefix. */
  bytes(value: Uint8Array | null | undefined): this {
    const data = value ?? EMPTY;
    this.varUint(data.byteLength);
    return this.raw(data);
  }

  /** Bytes with no length prefix. */
  raw(value: Uint8Array): this {
    this.ensure(value.byteLength);
    this.buffer.set(value, this.length);
    this.length += value.byteLength;
    return this;
  }

  /**
   * `length` bytes of `source` from `start`, with no length prefix and no intermediate view. Short runs (a
   * packed entity delta) copy with a plain loop, which beats allocating a subarray for `set`.
   */
  rawRange(source: Uint8Array, start: number, length: number): this {
    this.ensure(length);
    const buffer = this.buffer;
    const at = this.length;
    if (length <= 64) {
      for (let i = 0; i < length; i++)
        buffer[at + i] = source[start + i];
    } else {
      buffer.set(source.subarray(start, start + length), at);
    }

    this.length += length;
    return this;
  }

  /** Another writer's written bytes, with no length prefix and no intermediate view (see {@link rawRange}). */
  rawFrom(source: ByteWriter): this {
    return this.rawRange(source.buffer, 0, source.length);
  }

  /** `length` of another writer's written bytes from `start`, with no length prefix and no intermediate view. */
  rawSlice(source: ByteWriter, start: number, length: number): this {
    return this.rawRange(source.buffer, start, length);
  }

  /** Overwrite one already-written byte at `offset` (a count patched in after its entries), without a view. */
  setByteAt(offset: number, value: number): this {
    this.buffer[offset] = value;
    return this;
  }

  /** A view of the written bytes. Invalidated by further writes - copy with {@link toBytes} to keep. */
  view(): Uint8Array {
    return this.buffer.subarray(0, this.length);
  }

  /** A copy of the written bytes (engine `ToArray`). */
  toBytes(): Uint8Array {
    return this.buffer.slice(0, this.length);
  }
}

const EMPTY = new Uint8Array(0);
const EMPTY_VIEW = new DataView(EMPTY.buffer);

/** One smallest-three quaternion component as a clamped signed 16-bit value. */
function quantizeRotation(value: number): number {
  return Math.max(-32767, Math.min(32767, Math.round(value * ROTATION_SCALE)));
}

/** Largest magnitude {@link ByteWriter.varInt} can encode exactly. */
export const VARINT_LIMIT = 2 ** 52;

/** Thrown when a reader runs past the end of its data. */
export class ByteStreamError extends Error {}

/** Little-endian binary reader over a byte view (the read half of the engine `ByteStream`). Zero-copy. */
export class ByteReader {
  private view: DataView;

  /** Backing byte view being read. */
  data: Uint8Array;

  /** Current read offset. */
  position = 0;

  /** Reads stop here: the end of {@link data}, or of the range {@link limitTo} set. */
  private end: number;

  constructor(data: Uint8Array) {
    this.data = data;
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    this.end = data.byteLength;
  }

  private static readonly pool: ByteReader[] = [];

  /** Borrow a reader over `data` from the pool. Return it with {@link ByteReader.release} once consumed. */
  static rent(data: Uint8Array): ByteReader {
    const reader = ByteReader.pool.pop();
    if (reader)
      return reader.reset(data);

    return new ByteReader(data);
  }

  /** Return a reader to the pool and clear its backing buffer reference so packets are never pinned. */
  static release(reader: ByteReader): void {
    reader.data = EMPTY;
    reader.view = EMPTY_VIEW;
    reader.position = 0;
    reader.end = 0;
    if (ByteReader.pool.length < 32)
      ByteReader.pool.push(reader);
  }

  /** Re-point this reader at `data` starting from byte 0. */
  reset(data: Uint8Array): this {
    this.data = data;
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    this.position = 0;
    this.end = data.byteLength;
    return this;
  }

  /** Bytes left to read. */
  get remaining(): number {
    return this.end - this.position;
  }

  /**
   * Stop reads at offset `end` (at most the end of the data) until the returned previous limit is restored: a
   * length-prefixed record read in place, without a view and a reader of its own, still cannot read past itself.
   */
  limitTo(end: number): number {
    const previous = this.end;
    this.end = Math.min(end, this.data.byteLength);
    return previous;
  }

  private need(bytes: number): void {
    if (this.position + bytes > this.end)
      throw new ByteStreamError(`Read past end (${this.position} + ${bytes} > ${this.end})`);
  }

  u8(): number {
    this.need(1);
    return this.data[this.position++];
  }

  i8(): number {
    this.need(1);
    return this.view.getInt8(this.position++);
  }

  u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.position, true);
    this.position += 2;
    return v;
  }

  i16(): number {
    this.need(2);
    const v = this.view.getInt16(this.position, true);
    this.position += 2;
    return v;
  }

  u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.position, true);
    this.position += 4;
    return v;
  }

  i32(): number {
    this.need(4);
    const v = this.view.getInt32(this.position, true);
    this.position += 4;
    return v;
  }

  f32(): number {
    this.need(4);
    const v = this.view.getFloat32(this.position, true);
    this.position += 4;
    return v;
  }

  f64(): number {
    this.need(8);
    const v = this.view.getFloat64(this.position, true);
    this.position += 8;
    return v;
  }

  bool(): boolean {
    return this.u8() !== 0;
  }

  varUint(): number {
    let result = 0;
    let multiplier = 1;

    for (let i = 0; i < 8; i++) {
      const byte = this.u8();
      result += (byte & 0x7f) * multiplier;
      if ((byte & 0x80) === 0)
        return result;

      multiplier *= 0x80;
    }

    throw new ByteStreamError("varUint too long");
  }

  varInt(): number {
    const z = this.varUint();
    return z % 2 === 0 ? z / 2 : -(z + 1) / 2;
  }

  string(): string {
    const length = this.varUint();
    if (length === 0)
      return "";

    this.need(length);
    const start = this.position;
    this.position = start + length;

    // Fast path for short ASCII strings (names, locations, ids): avoids a subarray view and TextDecoder boundary.
    if (length < 0x80) {
      const data = this.data;
      let ascii = true;
      for (let i = 0; i < length; i++) {
        if (data[start + i] >= 0x80) {
          ascii = false;
          break;
        }
      }

      if (ascii) {
        let out = "";
        for (let i = 0; i < length; i++)
          out += String.fromCharCode(data[start + i]);
        return out;
      }
    }

    return decoder.decode(this.data.subarray(start, start + length));
  }

  guid(): Guid {
    this.need(16);
    const id = Guid.fromBytes(this.data, this.position);
    this.position += 16;
    return id;
  }

  vector2(): Vector2 {
    this.need(8);
    const v = this.view;
    const at = this.position;
    this.position = at + 8;
    return new Vector2(v.getFloat32(at, true), v.getFloat32(at + 4, true));
  }

  vector3(): Vector3 {
    this.need(12);
    const v = this.view;
    const at = this.position;
    this.position = at + 12;
    return new Vector3(v.getFloat32(at, true), v.getFloat32(at + 4, true), v.getFloat32(at + 8, true));
  }

  angles(): Angles {
    this.need(12);
    const v = this.view;
    const at = this.position;
    this.position = at + 12;
    return new Angles(v.getFloat32(at, true), v.getFloat32(at + 4, true), v.getFloat32(at + 8, true));
  }

  color(): Color {
    this.need(16);
    const v = this.view;
    const at = this.position;
    this.position = at + 16;
    return new Color(v.getFloat32(at, true), v.getFloat32(at + 4, true), v.getFloat32(at + 8, true), v.getFloat32(at + 12, true));
  }

  rotationRaw(): Rotation {
    this.need(16);
    const v = this.view;
    const at = this.position;
    this.position = at + 16;
    return new Rotation(v.getFloat32(at, true), v.getFloat32(at + 4, true), v.getFloat32(at + 8, true), v.getFloat32(at + 12, true));
  }

  rotation(): Rotation {
    this.need(7);
    const at = this.position;
    const largest = this.data[at];
    if (largest > 3)
      throw new ByteStreamError(`Bad rotation index ${largest}`);

    // Read the three stored components in order into locals (no scratch array per call).
    const v = this.view;
    const invScale = 1 / ROTATION_SCALE;
    const a = v.getInt16(at + 1, true) * invScale;
    const b = v.getInt16(at + 3, true) * invScale;
    const c = v.getInt16(at + 5, true) * invScale;
    this.position = at + 7;
    const dropped = Math.sqrt(Math.max(0, 1 - (a * a + b * b + c * c)));
    switch (largest) {
      case 0:
        return new Rotation(dropped, a, b, c);
      case 1:
        return new Rotation(a, dropped, b, c);
      case 2:
        return new Rotation(a, b, dropped, c);
      default:
        return new Rotation(a, b, c, dropped);
    }
  }

  /** Length-prefixed bytes as a zero-copy view into the source buffer. */
  bytesView(): Uint8Array {
    const length = this.varUint();
    return this.rawView(length);
  }

  /** Length-prefixed bytes as an owned copy. */
  bytes(): Uint8Array {
    return this.bytesView().slice();
  }

  /** `length` bytes with no prefix, zero-copy. */
  rawView(length: number): Uint8Array {
    this.need(length);
    const view = this.data.subarray(this.position, this.position + length);
    this.position += length;
    return view;
  }

  /** Move past `length` bytes without reading them (throws, as a read would, past the end). */
  rawSkip(length: number): void {
    this.need(length);
    this.position += length;
  }

  /** Everything left, zero-copy. */
  rest(): Uint8Array {
    return this.rawView(this.remaining);
  }
}

/** engine-style entry points: `ByteStream.create(64)` / `ByteStream.createReader(bytes)`. */
export const ByteStream = {
  create(capacity = 256): ByteWriter {
    return new ByteWriter(capacity);
  },

  createReader(data: Uint8Array | ArrayBuffer): ByteReader {
    return new ByteReader(data instanceof Uint8Array ? data : new Uint8Array(data));
  },
};
