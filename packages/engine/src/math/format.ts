/**
 * Format a number the way engine writes floats into JSON strings: shortest round-trip form at float
 * precision, so `0.70710677` stays short rather than printing as a 17-digit double.
 */
export function formatNumber(value: number): string {
  // .NET writes negative zero as "-0", and engine files keep it (e.g. rotation components).
  if (Object.is(value, -0))
    return "-0";

  if (Number.isInteger(value))
    return String(value);

  // Float32 precision is what the C# side stored; 9 significant digits round-trips any float.
  const text = Number(Math.fround(value).toPrecision(9)).toString();
  return text === "-0" ? "0" : text;
}

/**
 * Format a float the way .NET's `float.ToString()` does: the fewest significant digits that parse back to the same
 * float32 (`0.75814`, not `0.758140028`). engine writes `Color` this way, while vectors and rotations use
 * {@link formatNumber}'s 9 digits.
 */
export function formatFloatShortest(value: number): string {
  if (Object.is(value, -0))
    return "-0";

  if (Number.isInteger(value))
    return String(value);

  const single = Math.fround(value);
  let text = "";
  for (let digits = 1; digits <= 9; digits++) {
    text = Number(single.toPrecision(digits)).toString();
    if (Math.fround(Number(text)) === single)
      break;
  }

  return text === "-0" ? "0" : text;
}

/** Parse a serialized float, keeping negative zero (unlike `Number(text) || 0`); anything unparseable is 0. */
export function parseFloatOrZero(text: string | undefined): number {
  const value = Number(text);
  return Number.isNaN(value) ? 0 : value;
}
