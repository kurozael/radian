/** A TypeScript numeric enum object (names to values, plus the reverse mapping TypeScript adds). */
export type EnumObject = Record<string, string | number>;

/**
 * .NET's `Enum` statics over TypeScript numeric enums (`Enum.TryParse`, `Enum.Parse`, `Enum.IsDefined`,
 * `Enum.GetNames`). Like .NET, a parse accepts a member name (optionally ignoring case) or a number.
 */
export const Enums = {
  /** The value a member name or number stands for, or null (C# `Enum.TryParse`). */
  tryParse(type: EnumObject, text: string | null | undefined, ignoreCase = false): number | null {
    if (text == null)
      return null;

    const trimmed = text.trim();
    const direct = type[trimmed];
    if (typeof direct === "number")
      return direct;

    if (ignoreCase) {
      const lower = trimmed.toLowerCase();
      for (const [name, value] of Object.entries(type))
        if (typeof value === "number" && name.toLowerCase() === lower)
          return value;
    }

    if (/^[+-]?\d+$/.test(trimmed))
      return Number(trimmed);

    // Flags written as "A, B" combine their values.
    if (trimmed.includes(",")) {
      let combined = 0;
      for (const part of trimmed.split(",")) {
        const value = Enums.tryParse(type, part, ignoreCase);
        if (value === null)
          return null;

        combined |= value;
      }

      return combined;
    }

    return null;
  },

  /** The value a member name or number stands for; throws when there is none (C# `Enum.Parse`). */
  parse(type: EnumObject, text: string, ignoreCase = false): number {
    const value = Enums.tryParse(type, text, ignoreCase);
    if (value === null)
      throw new Error(`"${text}" is not a member of the enum`);

    return value;
  },

  /** Whether a value (or member name) is defined by the enum (C# `Enum.IsDefined`). */
  isDefined(type: EnumObject, value: number | string): boolean {
    return typeof value === "number" ? typeof type[value] === "string" : typeof type[value] === "number";
  },

  /** The member names, in declaration order (C# `Enum.GetNames`). */
  names(type: EnumObject): string[] {
    return Object.keys(type).filter((key) => typeof type[key] === "number");
  },

  /** The member values, in declaration order (C# `Enum.GetValues`). */
  values<T extends number = number>(type: EnumObject): T[] {
    return Object.keys(type).filter((key) => typeof type[key] === "number").map((key) => type[key] as T);
  },
};
