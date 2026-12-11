/** `JSON.rawJSON` and reviver source access (ES2024+, Node 21+, Chromium 114+). */
interface RawJsonSupport {
  rawJSON?: (text: string) => unknown;
}

const rawJSON = (JSON as unknown as RawJsonSupport).rawJSON;

/**
 * Lossless JSON for asset files. engine writes 64-bit values (e.g. `BodyGroups: 18446744073709551615`)
 * that a JS number cannot hold; those integers are kept as raw JSON so re-saving writes them back
 * byte-for-byte instead of rounding them.
 */
export const Json = {
  parse<T = unknown>(text: string): T {
    if (!rawJSON)
      return JSON.parse(text) as T;

    return JSON.parse(text, (_key, value, context?: { source?: string }) => {
      if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value) && context?.source)
        return rawJSON(context.source);

      return value;
    }) as T;
  },

  /** Pretty-printed with two-space indentation and a trailing newline, like the engine. */
  stringify(value: unknown): string {
    return `${JSON.stringify(value, null, 2)}\n`;
  },

  /**
   * System.Text.Json's `JsonNode.DeepEquals`: two parsed JSON values are equal when they have the same shape and
   * values, objects compared by key regardless of order, arrays element by element. `undefined` (a missing node)
   * equals null, as a missing C# node is null.
   */
  deepEquals(a: unknown, b: unknown): boolean {
    a = a === undefined ? null : a;
    b = b === undefined ? null : b;
    if (a === b)
      return true;

    if (typeof a !== "object" || typeof b !== "object" || a === null || b === null)
      return false;

    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
        return false;

      for (let i = 0; i < a.length; i++) {
        if (!Json.deepEquals(a[i], b[i]))
          return false;
      }

      return true;
    }

    const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
    const keys = Object.keys(left);
    if (keys.length !== Object.keys(right).length)
      return false;

    for (const key of keys) {
      if (!Object.hasOwn(right, key) || !Json.deepEquals(left[key], right[key]))
        return false;
    }

    return true;
  },
};
