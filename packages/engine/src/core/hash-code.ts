/** Mix one 32-bit value into a running hash (the multiply and rotate steps of xxHash32). */
function mix(hash: number, value: number): number {
  hash = (hash + Math.imul(value | 0, 0x85ebca77)) | 0;
  hash = (hash << 13) | (hash >>> 19);
  return Math.imul(hash, 0x9e3779b1) | 0;
}

/** A 32-bit hash of any value: numbers by their bits, strings by their characters, objects by `hashCode()` or identity. */
function valueHash(value: unknown): number {
  if (value === null || value === undefined)
    return 0;

  switch (typeof value) {
    case "number":
      return Number.isInteger(value) && Math.abs(value) <= 0x7fffffff ? value | 0 : floatHash(value);
    case "boolean":
      return value ? 1 : 0;
    case "string": {
      let h = 0x811c9dc5;
      for (let i = 0; i < value.length; i++)
        h = Math.imul(h ^ value.charCodeAt(i), 16777619);
      return h | 0;
    }
    case "bigint":
      return Number(BigInt.asIntN(32, value));
    default: {
      const own = (value as { hashCode?: () => number }).hashCode;
      return typeof own === "function" ? own.call(value) | 0 : identityHash(value as object);
    }
  }
}

/** Shared buffer for hashing a double's bits without allocating. */
const floatView = new DataView(new ArrayBuffer(8));

/** A double's bits folded to 32 (C#'s `double.GetHashCode`). */
function floatHash(value: number): number {
  floatView.setFloat64(0, value);
  return (floatView.getInt32(0) ^ floatView.getInt32(4)) | 0;
}

/** Stable per-object ids for identity hashing. */
const identities = new WeakMap<object, number>();

/** The next identity id. */
let nextIdentity = 1;

/** An object's identity hash (C#'s `RuntimeHelpers.GetHashCode`). */
function identityHash(value: object): number {
  let id = identities.get(value);
  if (id === undefined) {
    id = Math.imul(nextIdentity++, 0x9e3779b1) | 0;
    identities.set(value, id);
  }

  return id;
}

/**
 * C#'s `System.HashCode`: combine values into one 32-bit hash, incrementally (`add` then `toHashCode`) or at once
 * (`HashCode.combine(a, b, c)`). Like .NET's it is only meant for in-process comparisons (equal inputs give equal
 * hashes); it is not stable across versions and never belongs in saves. Allocation-free for numbers, strings and
 * booleans.
 */
export class HashCode {
  /** The running hash. */
  private hash = 0x165667b1;

  /** How many values were added. */
  private count = 0;

  /** Add one value (C# `HashCode.Add`). */
  add(value: unknown): void {
    this.hash = mix(this.hash, valueHash(value));
    this.count++;
  }

  /** The combined hash (C# `HashCode.ToHashCode`). */
  toHashCode(): number {
    let h = (this.hash + this.count * 4) | 0;
    h ^= h >>> 15;
    h = Math.imul(h, 0x85ebca77);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae3d);
    return (h ^ (h >>> 16)) | 0;
  }

  /** The hash of several values at once (C# `HashCode.Combine`). */
  static combine(...values: unknown[]): number {
    const code = new HashCode();
    for (let i = 0; i < values.length; i++)
      code.add(values[i]);

    return code.toHashCode();
  }

  /** The 32-bit hash of one value, as C#'s `GetHashCode` would give for it. */
  static of(value: unknown): number {
    return valueHash(value);
  }
}
