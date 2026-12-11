import { Angles, Color, Rotation, TypeLibrary, Vector2, Vector3 } from "@radianengine/engine";
import { ByteReader, ByteStreamError, ByteWriter, VARINT_LIMIT } from "./bytestream.ts";

/** Integers that pack as zigzag varints; anything larger falls back to float64. */
const isVarIntSafe = (v: number) => Number.isInteger(v) && Math.abs(v) <= VARINT_LIMIT;

/**
 * A self-serializing value block (C# `INetData`). Implement on a small class whose instances are
 * treated as values: assign a NEW instance to a replicated property to replicate it, and give it an
 * `equals` method so unchanged assignments don't dirty anything. Register the class with
 * `@register("Vast.MyBlock")` so the tagged codec can construct it on the receiving side.
 */
export interface INetData {
  /** Serialize this value to the wire. */
  write(bs: ByteWriter): void;
  /** Fill this value from the wire (called on a freshly constructed instance). */
  read(bs: ByteReader): void;
}

/** True when `value` implements {@link INetData}. */
export function isNetData(value: unknown): value is INetData {
  return typeof value === "object" && value !== null && typeof (value as INetData).write === "function" && typeof (value as INetData).read === "function";
}

/** A typed wire codec. */
export interface Codec<T = unknown> {
  readonly name: string;
  write(bs: ByteWriter, value: T): void;
  read(bs: ByteReader): T;
}

/** Named primitive codecs, for `@replicated({ type: "f32" })`. */
export type CodecName =
  | "bool"
  | "u8"
  | "i8"
  | "u16"
  | "i16"
  | "u32"
  | "i32"
  | "f32"
  | "f64"
  | "varint"
  | "varuint"
  | "number"
  | "string"
  | "guid"
  | "vector2"
  | "vector3"
  | "rotation"
  | "rotationRaw"
  | "angles"
  | "color"
  | "bytes"
  | "any";

function codec<T>(name: string, write: (bs: ByteWriter, v: T) => void, read: (bs: ByteReader) => T): Codec<T> {
  return { name, write, read };
}

/** Number tags for {@link Codecs.number}: compact without ever losing precision. */
const NUM_INT = 0;
const NUM_F32 = 1;
const NUM_F64 = 2;

/** The built-in typed codecs. */
export const Codecs: Record<CodecName, Codec<never>> & { [name: string]: Codec<never> } = {
  bool: codec<boolean>("bool", (bs, v) => bs.bool(!!v), (bs) => bs.bool()),
  u8: codec<number>("u8", (bs, v) => bs.u8(v), (bs) => bs.u8()),
  i8: codec<number>("i8", (bs, v) => bs.i8(v), (bs) => bs.i8()),
  u16: codec<number>("u16", (bs, v) => bs.u16(v), (bs) => bs.u16()),
  i16: codec<number>("i16", (bs, v) => bs.i16(v), (bs) => bs.i16()),
  u32: codec<number>("u32", (bs, v) => bs.u32(v), (bs) => bs.u32()),
  i32: codec<number>("i32", (bs, v) => bs.i32(v), (bs) => bs.i32()),
  f32: codec<number>("f32", (bs, v) => bs.f32(v), (bs) => bs.f32()),
  f64: codec<number>("f64", (bs, v) => bs.f64(v), (bs) => bs.f64()),
  varint: codec<number>("varint", (bs, v) => bs.varInt(Math.trunc(v)), (bs) => bs.varInt()),
  varuint: codec<number>("varuint", (bs, v) => bs.varUint(Math.trunc(v)), (bs) => bs.varUint()),

  /**
   * The default for an untyped `number`: a one-byte tag then a zigzag varint for safe integers, a
   * float32 when the value survives float precision, otherwise a float64. Never lossy.
   */
  number: codec<number>(
    "number",
    (bs, v) => {
      if (isVarIntSafe(v)) {
        bs.u8(NUM_INT).varInt(v);
      } else if (Math.fround(v) === v || Number.isNaN(v)) {
        bs.u8(NUM_F32).f32(v);
      } else {
        bs.u8(NUM_F64).f64(v);
      }
    },
    (bs) => {
      const tag = bs.u8();
      if (tag === NUM_INT) return bs.varInt();
      if (tag === NUM_F32) return bs.f32();
      if (tag === NUM_F64) return bs.f64();
      throw new ByteStreamError(`Bad number tag ${tag}`);
    },
  ),

  string: codec<string>("string", (bs, v) => bs.string(v), (bs) => bs.string()),
  guid: codec<string>("guid", (bs, v) => bs.guid(v), (bs) => bs.guid()),
  vector2: codec<Vector2>("vector2", (bs, v) => bs.vector2(v ?? Vector2.zero), (bs) => bs.vector2()),
  vector3: codec<Vector3>("vector3", (bs, v) => bs.vector3(v ?? Vector3.zero), (bs) => bs.vector3()),
  rotation: codec<Rotation>("rotation", (bs, v) => bs.rotation(v ?? Rotation.identity), (bs) => bs.rotation()),
  rotationRaw: codec<Rotation>("rotationRaw", (bs, v) => bs.rotationRaw(v ?? Rotation.identity), (bs) => bs.rotationRaw()),
  angles: codec<Angles>("angles", (bs, v) => bs.angles(v ?? Angles.zero), (bs) => bs.angles()),
  color: codec<Color>("color", (bs, v) => bs.color(v ?? Color.white), (bs) => bs.color()),
  bytes: codec<Uint8Array>("bytes", (bs, v) => bs.bytes(v), (bs) => bs.bytes()),
  any: codec<unknown>("any", (bs, v) => writeTagged(bs, v), (bs) => readTagged(bs)),
} as never;

/** Codec for an {@link INetData} class: writes the block in place, constructs a fresh instance to read. */
export function netDataCodec<T extends INetData>(ctor: new () => T): Codec<T> {
  return codec<T>(
    `netdata:${ctor.name}`,
    (bs, v) => (v ?? new ctor()).write(bs),
    (bs) => {
      const value = new ctor();
      value.read(bs);
      return value;
    },
  );
}

/** Codec for a numeric TS enum (written as i32, like the C# kernel). */
export const enumCodec: Codec<number> = codec<number>("enum", (bs, v) => bs.i32(v), (bs) => bs.i32());

/** Codec for an array of another codec's values. */
export function arrayCodec<T>(element: Codec<T>): Codec<T[]> {
  return codec<T[]>(
    `array:${element.name}`,
    (bs, v) => {
      const list = v ?? [];
      bs.varUint(list.length);
      for (const item of list)
        element.write(bs, item);
    },
    (bs) => {
      const count = bs.varUint();
      const out: T[] = new Array(count);
      for (let i = 0; i < count; i++)
        out[i] = element.read(bs);
      return out;
    },
  );
}

/** Pick a codec for a runtime value - how `@replicated()` infers the wire type from an initializer. */
export function inferCodec(value: unknown): Codec {
  switch (typeof value) {
    case "boolean":
      return Codecs.bool as Codec;
    case "number":
      return Codecs.number as Codec;
    case "string":
      return Codecs.string as Codec;
  }

  if (value instanceof Vector3) return Codecs.vector3 as Codec;
  if (value instanceof Rotation) return Codecs.rotation as Codec;
  if (value instanceof Angles) return Codecs.angles as Codec;
  if (value instanceof Color) return Codecs.color as Codec;
  if (value instanceof Vector2) return Codecs.vector2 as Codec;
  if (value instanceof Uint8Array) return Codecs.bytes as Codec;
  if (isNetData(value)) return netDataCodec((value as object).constructor as new () => INetData) as Codec;
  return Codecs.any as Codec;
}

/** Resolve a codec from a name, an INetData class or a codec object. */
export function resolveCodec(type: CodecName | Codec | (new () => INetData)): Codec {
  if (typeof type === "string") {
    const found = Codecs[type];
    if (!found)
      throw new Error(`Unknown codec "${type}"`);
    return found as Codec;
  }

  if (typeof type === "function")
    return netDataCodec(type) as Codec;

  return type;
}

/** Value equality the way C#'s `EqualityComparer<T>.Default` sees value types. */
export function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b)
    return true;

  if (typeof a === "number" && typeof b === "number")
    return Number.isNaN(a) && Number.isNaN(b);

  if (a && b && typeof a === "object" && typeof (a as { equals?: unknown }).equals === "function")
    return (a as { equals(other: unknown): boolean }).equals(b);

  return false;
}

/** Tags for the self-describing codec used by RPC arguments. */
enum Tag {
  Null = 0,
  False = 1,
  True = 2,
  Int = 3,
  Double = 4,
  String = 5,
  Vector3 = 6,
  Rotation = 7,
  Angles = 8,
  Color = 9,
  Vector2 = 10,
  Array = 11,
  Object = 12,
  Bytes = 13,
  NetData = 14,
  Guid = 15,
  Float = 16,
}

const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Write any supported value with a leading type tag: null/undefined, booleans, numbers, strings
 * (canonical lowercase guids pack to 16 bytes), Vector2/3, Rotation, Angles, Color, Uint8Array,
 * registered INetData blocks, arrays and plain objects. Enums travel as their numbers.
 */
export function writeTagged(bs: ByteWriter, value: unknown): void {
  if (value === null || value === undefined) {
    bs.u8(Tag.Null);
    return;
  }

  switch (typeof value) {
    case "boolean":
      bs.u8(value ? Tag.True : Tag.False);
      return;

    case "number":
      if (isVarIntSafe(value) && !Object.is(value, -0))
        bs.u8(Tag.Int).varInt(value);
      else if (Math.fround(value) === value || Number.isNaN(value))
        bs.u8(Tag.Float).f32(value);
      else
        bs.u8(Tag.Double).f64(value);
      return;

    case "string":
      if (value.length === 36 && GUID_PATTERN.test(value))
        bs.u8(Tag.Guid).guid(value);
      else
        bs.u8(Tag.String).string(value);
      return;

    case "bigint":
      bs.u8(Tag.String).string(value.toString());
      return;
  }

  if (value instanceof Vector3) {
    bs.u8(Tag.Vector3).vector3(value);
    return;
  }

  if (value instanceof Rotation) {
    bs.u8(Tag.Rotation).rotationRaw(value);
    return;
  }

  if (value instanceof Angles) {
    bs.u8(Tag.Angles).angles(value);
    return;
  }

  if (value instanceof Color) {
    bs.u8(Tag.Color).color(value);
    return;
  }

  if (value instanceof Vector2) {
    bs.u8(Tag.Vector2).vector2(value);
    return;
  }

  if (value instanceof Uint8Array) {
    bs.u8(Tag.Bytes).bytes(value);
    return;
  }

  if (Array.isArray(value)) {
    bs.u8(Tag.Array).varUint(value.length);
    for (const item of value)
      writeTagged(bs, item);
    return;
  }

  if (isNetData(value)) {
    const info = TypeLibrary.get((value as object).constructor);
    if (!info)
      throw new Error(`INetData type ${(value as object).constructor.name} must be @register()ed to travel as an RPC argument`);

    bs.u8(Tag.NetData).u32(info.identity);
    value.write(bs);
    return;
  }

  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    bs.u8(Tag.Object).varUint(keys.length);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      bs.string(key);
      writeTagged(bs, record[key]);
    }
    return;
  }

  throw new Error(`Cannot serialize ${typeof value}`);
}

/** Read a value written by {@link writeTagged}. */
export function readTagged(bs: ByteReader): unknown {
  const tag = bs.u8();

  switch (tag) {
    case Tag.Null:
      return null;
    case Tag.False:
      return false;
    case Tag.True:
      return true;
    case Tag.Int:
      return bs.varInt();
    case Tag.Float:
      return bs.f32();
    case Tag.Double:
      return bs.f64();
    case Tag.String:
      return bs.string();
    case Tag.Guid:
      return bs.guid();
    case Tag.Vector3:
      return bs.vector3();
    case Tag.Rotation:
      return bs.rotationRaw();
    case Tag.Angles:
      return bs.angles();
    case Tag.Color:
      return bs.color();
    case Tag.Vector2:
      return bs.vector2();
    case Tag.Bytes:
      return bs.bytes();
    case Tag.Array: {
      const count = bs.varUint();
      const out: unknown[] = new Array(count);
      for (let i = 0; i < count; i++)
        out[i] = readTagged(bs);
      return out;
    }
    case Tag.Object: {
      const count = bs.varUint();
      const out: Record<string, unknown> = {};
      for (let i = 0; i < count; i++) {
        const key = bs.string();
        const value = readTagged(bs);
        // `__proto__` on a plain object would swap its prototype for whatever the sender chose, so a decoded
        // object could answer any property check with attacker-supplied values. It is never a real key.
        if (key !== "__proto__")
          out[key] = value;
      }

      return out;
    }
    case Tag.NetData: {
      const identity = bs.u32();
      const info = TypeLibrary.get(identity);
      if (!info)
        throw new ByteStreamError(`Unknown INetData type identity ${identity}`);

      const value = new (info.ctor as new () => INetData)();
      value.read(bs);
      return value;
    }
  }

  throw new ByteStreamError(`Unknown value tag ${tag}`);
}

/** Write an argument list (varint count + tagged values). */
export function writeArgs(bs: ByteWriter, args: readonly unknown[]): void {
  bs.varUint(args.length);
  for (const arg of args)
    writeTagged(bs, arg);
}

/**
 * Read an argument list written by {@link writeArgs}. Every number in it (bare, inside a vector, rotation, colour,
 * array or object) must be finite: a NaN or an infinity typed by a hostile client passes every `<`/`>` range check in
 * a handler (`MathX.clamp` returns NaN unchanged) and would poison stacks, wallets and positions, so the whole call
 * is refused instead ({@link ByteStreamError}, which drops the message).
 */
export function readArgs(bs: ByteReader): unknown[] {
  const count = bs.varUint();
  const args: unknown[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const value = readTagged(bs);
    assertFiniteArg(value, 0);
    args[i] = value;
  }
  return args;
}

/** Throw a {@link ByteStreamError} when a decoded argument holds a non-finite number anywhere inside it. */
function assertFiniteArg(value: unknown, depth: number): void {
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new ByteStreamError("Non-finite number in arguments");
    return;
  }

  if (typeof value !== "object" || value === null || depth > 32)
    return;

  if (value instanceof Vector3) {
    if (!Number.isFinite(value.x) || !Number.isFinite(value.y) || !Number.isFinite(value.z))
      throw new ByteStreamError("Non-finite vector in arguments");
    return;
  }

  if (value instanceof Vector2) {
    if (!Number.isFinite(value.x) || !Number.isFinite(value.y))
      throw new ByteStreamError("Non-finite vector in arguments");
    return;
  }

  if (value instanceof Angles) {
    if (!Number.isFinite(value.pitch) || !Number.isFinite(value.yaw) || !Number.isFinite(value.roll))
      throw new ByteStreamError("Non-finite angles in arguments");
    return;
  }

  if (value instanceof Rotation) {
    if (!Number.isFinite(value.x) || !Number.isFinite(value.y) || !Number.isFinite(value.z) || !Number.isFinite(value.w))
      throw new ByteStreamError("Non-finite rotation in arguments");
    return;
  }

  if (value instanceof Color) {
    if (!Number.isFinite(value.r) || !Number.isFinite(value.g) || !Number.isFinite(value.b) || !Number.isFinite(value.a))
      throw new ByteStreamError("Non-finite color in arguments");
    return;
  }

  if (Array.isArray(value)) {
    for (const element of value)
      assertFiniteArg(element, depth + 1);
    return;
  }

  // Only the plain objects readTagged builds (Tag.Object); INetData values decode themselves and bytes are opaque.
  if (Object.getPrototypeOf(value) === Object.prototype) {
    for (const key in value as Record<string, unknown>)
      assertFiniteArg((value as Record<string, unknown>)[key], depth + 1);
  }
}
