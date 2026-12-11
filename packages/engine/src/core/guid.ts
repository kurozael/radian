/**
 * Guids travel as canonical lowercase `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx` strings, matching the
 * `__guid` values already stored in the engine prefabs, scenes and saves.
 */
export type Guid = string;

export const Guid = {
  /** The all-zero guid, C#'s `Guid.Empty`. */
  empty: "00000000-0000-0000-0000-000000000000" as Guid,

  /** A new random (v4) guid. */
  newGuid(): Guid {
    const c = (globalThis as { crypto?: { randomUUID?: () => string; getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
    if (c?.randomUUID)
      return c.randomUUID();

    const bytes = new Uint8Array(16);
    if (c?.getRandomValues)
      c.getRandomValues(bytes);
    else
      for (let i = 0; i < 16; i++) bytes[i] = (Math.random() * 256) | 0;

    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    return Guid.fromBytes(bytes);
  },

  isEmpty(id: Guid | null | undefined): boolean {
    return !id || id === Guid.empty;
  },

  /** Normalize casing/whitespace so ids compare as plain strings. */
  normalize(id: string): Guid {
    return id.trim().toLowerCase();
  },

  /**
   * 16 bytes in RFC 4122 order (big-endian, as written in the string). Canonical 36-character ids take
   * an allocation-free fast path (the network layer writes one per entity per recipient); anything else
   * falls back to a lenient parse that reads invalid digits as zero.
   */
  toBytes(id: Guid, target = new Uint8Array(16), offset = 0): Uint8Array {
    if (id.length === 36) {
      let i = 0;
      for (; i < 16; i++) {
        const at = HEX_PAIR_OFFSETS[i];
        const hi = id.charCodeAt(at), lo = id.charCodeAt(at + 1);
        const high = hi < 128 ? HEX_VALUE[hi] : -1;
        const low = lo < 128 ? HEX_VALUE[lo] : -1;
        if ((high | low) < 0)
          break;

        target[offset + i] = (high << 4) | low;
      }

      if (i === 16)
        return target;
    }

    const hex = id.replace(/-/g, "");
    for (let i = 0; i < 16; i++)
      target[offset + i] = parseInt(hex.substr(i * 2, 2), 16) || 0;

    return target;
  },

  /** The canonical lowercase id for 16 RFC 4122 bytes. Builds one flat string, so it hashes cheaply as a map key. */
  fromBytes(bytes: ArrayLike<number>, offset = 0): Guid {
    const o = offset;
    const b0 = bytes[o] & 0xff, b1 = bytes[o + 1] & 0xff, b2 = bytes[o + 2] & 0xff, b3 = bytes[o + 3] & 0xff;
    const b4 = bytes[o + 4] & 0xff, b5 = bytes[o + 5] & 0xff, b6 = bytes[o + 6] & 0xff, b7 = bytes[o + 7] & 0xff;
    const b8 = bytes[o + 8] & 0xff, b9 = bytes[o + 9] & 0xff, b10 = bytes[o + 10] & 0xff, b11 = bytes[o + 11] & 0xff;
    const b12 = bytes[o + 12] & 0xff, b13 = bytes[o + 13] & 0xff, b14 = bytes[o + 14] & 0xff, b15 = bytes[o + 15] & 0xff;
    const h = HEX_HIGH, l = HEX_LOW, dash = 45;
    return String.fromCharCode(
      h[b0], l[b0], h[b1], l[b1], h[b2], l[b2], h[b3], l[b3], dash,
      h[b4], l[b4], h[b5], l[b5], dash,
      h[b6], l[b6], h[b7], l[b7], dash,
      h[b8], l[b8], h[b9], l[b9], dash,
      h[b10], l[b10], h[b11], l[b11], h[b12], l[b12], h[b13], l[b13], h[b14], l[b14], h[b15], l[b15],
    );
  },

  /**
   * The id .NET's `new Guid(byte[])` makes from 16 bytes: the first three fields are little-endian (bytes 0-3, 4-5
   * and 6-7 reversed), the last eight in order. Ids engine code derives from hashes this way keep their values.
   */
  fromDotNetBytes(bytes: ArrayLike<number>, offset = 0): Guid {
    const o = offset;
    const order = DOTNET_ORDER;
    const swapped = DOTNET_SCRATCH;
    for (let i = 0; i < 16; i++)
      swapped[i] = bytes[o + order[i]] & 0xff;

    return Guid.fromBytes(swapped);
  },

  /** The 16 bytes .NET's `Guid.ToByteArray()` returns for an id (see {@link fromDotNetBytes}). */
  toDotNetBytes(id: Guid): number[] {
    const rfc = Guid.toBytes(id);
    const out = new Array<number>(16);
    for (let i = 0; i < 16; i++)
      out[DOTNET_ORDER[i]] = rfc[i];

    return out;
  },

  /**
   * Parse an id in any of .NET's `Guid.Parse` formats: `D` (`8-4-4-4-12`), `N` (32 digits), `B` (`{...}`) or `P`
   * (`(...)`), either case, surrounding whitespace ignored. Null when the text is not a guid (C# `Guid.TryParse`).
   */
  tryParse(text: string | null | undefined): Guid | null {
    if (!text)
      return null;

    let s = text.trim();
    if ((s.startsWith("{") && s.endsWith("}")) || (s.startsWith("(") && s.endsWith(")")))
      s = s.slice(1, -1);

    if (s.length === 36) {
      if (s[8] !== "-" || s[13] !== "-" || s[18] !== "-" || s[23] !== "-")
        return null;

      s = s.slice(0, 8) + s.slice(9, 13) + s.slice(14, 18) + s.slice(19, 23) + s.slice(24);
    }

    if (s.length !== 32)
      return null;

    for (let i = 0; i < 32; i++) {
      const code = s.charCodeAt(i);
      if (code >= 128 || HEX_VALUE[code] < 0)
        return null;
    }

    const lower = s.toLowerCase();
    return `${lower.slice(0, 8)}-${lower.slice(8, 12)}-${lower.slice(12, 16)}-${lower.slice(16, 20)}-${lower.slice(20)}`;
  },

  /** Parse an id like {@link tryParse}, throwing on anything else (C# `Guid.Parse`, `new Guid(string)`). */
  parse(text: string): Guid {
    const id = Guid.tryParse(text);
    if (id === null)
      throw new Error(`Not a guid: "${text}"`);

    return id;
  },

  /**
   * C# `Guid.CompareTo`: .NET orders guids by their fields as unsigned numbers, which for canonical lowercase ids is
   * the order of their strings.
   */
  compare(a: Guid, b: Guid): number {
    return a < b ? -1 : a > b ? 1 : 0;
  },
};

/** For each RFC 4122 byte position, the index of the byte .NET stores there (its first three fields are little-endian). */
const DOTNET_ORDER = new Uint8Array([3, 2, 1, 0, 5, 4, 7, 6, 8, 9, 10, 11, 12, 13, 14, 15]);

/** Scratch bytes for {@link Guid.fromDotNetBytes}. */
const DOTNET_SCRATCH = new Uint8Array(16);

/** String offset of each byte's two hex digits in a canonical `8-4-4-4-12` guid. */
const HEX_PAIR_OFFSETS = new Uint8Array([0, 2, 4, 6, 9, 11, 14, 16, 19, 21, 24, 26, 28, 30, 32, 34]);

/** Hex digit value per ASCII code (either case), -1 for anything else. */
const HEX_VALUE = new Int8Array(128).fill(-1);
for (let i = 0; i < 10; i++)
  HEX_VALUE[48 + i] = i;
for (let i = 0; i < 6; i++) {
  HEX_VALUE[97 + i] = 10 + i;
  HEX_VALUE[65 + i] = 10 + i;
}

/** Char code of the high hex digit of each byte value (lowercase). */
const HEX_HIGH = new Uint16Array(256);

/** Char code of the low hex digit of each byte value (lowercase). */
const HEX_LOW = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  const pair = i.toString(16).padStart(2, "0");
  HEX_HIGH[i] = pair.charCodeAt(0);
  HEX_LOW[i] = pair.charCodeAt(1);
}
