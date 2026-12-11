/**
 * .NET number and composite formatting for ported code: `value.ToString("N0")`, `$"{value:0.0}"` and
 * `string.Format("{0,-8:F1}", value)` produce the same text as the C# build. Culture is fixed to the engine's (`,` groups,
 * `.` decimals, `%` without a space).
 */

/** `1234567` as `1,234,567`: thousands separators on an unsigned digit string. */
function groupDigits(digits: string): string {
  let out = "";
  for (let i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 === 0)
      out += ",";

    out += digits[i];
  }

  return out;
}

/** A finite number as `toFixed(decimals)` digits with optional grouping, keeping the sign. */
function fixed(value: number, decimals: number, group: boolean): string {
  const text = Math.abs(value).toFixed(Math.min(100, Math.max(0, decimals)));
  const point = text.indexOf(".");
  const whole = point < 0 ? text : text.slice(0, point);
  const fraction = point < 0 ? "" : text.slice(point);
  const negative = value < 0 && /[1-9]/.test(text);
  return `${negative ? "-" : ""}${group ? groupDigits(whole) : whole}${fraction}`;
}

/** A standard numeric format (`F2`, `N0`, `P1`, `D4`, `X8`, `E3`, `G`), or null when `format` is a custom pattern. */
function standardFormat(value: number, format: string): string | null {
  const match = /^([CcDdEeFfGgNnPpRrXx])(\d{0,2})$/.exec(format);
  if (!match)
    return null;

  const precision = match[2] === "" ? -1 : Number(match[2]);
  switch (match[1].toUpperCase()) {
    case "C":
      return `${value < 0 ? "-" : ""}$${fixed(Math.abs(value), precision < 0 ? 2 : precision, true)}`;
    case "D": {
      const digits = String(Math.abs(Math.trunc(value))).padStart(Math.max(precision, 0), "0");
      return value < 0 ? `-${digits}` : digits;
    }
    case "E": {
      const [mantissa, exponent] = value.toExponential(precision < 0 ? 6 : precision).split("e");
      const power = Number(exponent);
      return `${mantissa}${match[1]}${power < 0 ? "-" : "+"}${String(Math.abs(power)).padStart(3, "0")}`;
    }
    case "F":
      return fixed(value, precision < 0 ? 2 : precision, false);
    case "N":
      return fixed(value, precision < 0 ? 2 : precision, true);
    case "P":
      return `${fixed(value * 100, precision < 0 ? 2 : precision, true)}%`;
    case "X": {
      const hex = (Math.trunc(value) >>> 0).toString(16).padStart(Math.max(precision, 0), "0");
      return match[1] === "X" ? hex.toUpperCase() : hex;
    }
    default:
      return precision > 0 ? String(Number(value.toPrecision(precision))) : String(value);
  }
}

/** A custom pattern split into its literal text and digit placeholders. */
interface CustomSection {
  /** Literal text before the number. */
  prefix: string;
  /** Literal text after the number. */
  suffix: string;
  /** `0`s in the integer part: the minimum integer digits. */
  minInteger: number;
  /** Required (`0`) fraction digits. */
  minFraction: number;
  /** All (`0` and `#`) fraction digits. */
  maxFraction: number;
  /** A `,` between integer placeholders: group thousands. */
  group: boolean;
  /** Each `,` right before the point divides by 1000. */
  scale: number;
  /** `%` multiplies by 100; `‰` by 1000. */
  multiplier: number;
}

/** Parse one `;`-separated section of a custom numeric format. */
function parseSection(section: string): CustomSection {
  const result: CustomSection = { prefix: "", suffix: "", minInteger: 0, minFraction: 0, maxFraction: 0, group: false, scale: 0, multiplier: 1 };
  let integer = "";
  let fraction = "";
  let inNumber = false;
  let afterNumber = false;
  let seenPoint = false;
  for (let i = 0; i < section.length; i++) {
    const c = section[i];
    let literal: string | null = null;
    if (c === "\\" && i + 1 < section.length) {
      literal = section[++i];
    } else if (c === "'" || c === "\"") {
      const end = section.indexOf(c, i + 1);
      literal = section.slice(i + 1, end < 0 ? section.length : end);
      i = end < 0 ? section.length : end;
    } else if (c === "%") {
      result.multiplier *= 100;
      literal = "%";
    } else if (c === "‰") {
      result.multiplier *= 1000;
      literal = "‰";
    } else if (!afterNumber && (c === "0" || c === "#" || ((c === "." || c === ",") && inNumber) || (c === "." && !seenPoint))) {
      inNumber = true;
      if (c === ".")
        seenPoint = true;
      else if (seenPoint)
        fraction += c;
      else
        integer += c;
      continue;
    } else {
      literal = c;
    }

    if (inNumber)
      afterNumber = true;

    if (afterNumber)
      result.suffix += literal;
    else
      result.prefix += literal;
  }

  const trailingCommas = /,+$/.exec(integer)?.[0].length ?? 0;
  result.scale = trailingCommas;
  const integerDigits = integer.slice(0, integer.length - trailingCommas);
  result.group = integerDigits.includes(",");
  const firstZero = integerDigits.indexOf("0");
  result.minInteger = firstZero < 0 ? 0 : integerDigits.slice(firstZero).replace(/[^0#]/g, "").length;
  const fractionDigits = fraction.replace(/[^0#]/g, "");
  result.maxFraction = fractionDigits.length;
  result.minFraction = fractionDigits.lastIndexOf("0") + 1;
  return result;
}

/** A custom numeric format such as `0.0`, `#,0`, `+0;-0`, `0.##%` or `00:00`. */
function customFormat(value: number, format: string): string {
  const sections = format.split(/(?<!\\);/);
  let section = sections[0];
  let negativeSign = value < 0;
  if (value < 0 && sections.length > 1 && sections[1] !== "") {
    section = sections[1];
    negativeSign = false;
  } else if (value === 0 && sections.length > 2 && sections[2] !== "") {
    section = sections[2];
  }

  const spec = parseSection(section);
  const scaled = Math.abs(value) * spec.multiplier / 1000 ** spec.scale;
  const text = scaled.toFixed(Math.min(100, spec.maxFraction));
  const point = text.indexOf(".");
  let whole = point < 0 ? text : text.slice(0, point);
  let fraction = point < 0 ? "" : text.slice(point + 1);
  while (fraction.length > spec.minFraction && fraction.endsWith("0"))
    fraction = fraction.slice(0, -1);

  whole = whole.replace(/^0+/, "").padStart(spec.minInteger, "0");
  if (spec.group)
    whole = groupDigits(whole);

  const number = fraction ? `${whole}.${fraction}` : whole;
  const negative = negativeSign && /[1-9]/.test(number);
  return `${negative ? "-" : ""}${spec.prefix}${number}${spec.suffix}`;
}

/**
 * Format a number with a .NET format string (`value.ToString(format)`): standard formats (`F2`, `N0`, `P1`, `D3`,
 * `X4`, `E2`, `G`) and custom patterns (`0.0`, `#,0`, `0.##`, `+0;-0`, `0%`). An empty format is .NET's default.
 */
export function formatDotNet(value: number, format?: string | null): string {
  if (!Number.isFinite(value))
    return Number.isNaN(value) ? "NaN" : value > 0 ? "∞" : "-∞";

  if (!format)
    return String(value);

  return standardFormat(value, format) ?? customFormat(value, format);
}

/** One argument as .NET writes it into a composite format with an optional format string. */
function formatArgument(value: unknown, format: string | undefined): string {
  if (value == null)
    return "";

  if (typeof value === "number")
    return format ? formatDotNet(value, format) : String(value);

  if (typeof value === "boolean")
    return value ? "True" : "False";

  if (format && typeof (value as { toString(format: string): string }).toString === "function" && (value as { toString(format?: string): string }).toString.length > 0)
    return (value as { toString(format: string): string }).toString(format);

  return String(value);
}

/**
 * C# `string.Format(format, args...)`: `{index[,alignment][:format]}` items, with `{{` and `}}` as literal braces.
 * Numbers format through {@link formatDotNet}; a positive alignment right-aligns, a negative one left-aligns.
 */
export function stringFormat(format: string, ...args: unknown[]): string {
  let out = "";
  for (let i = 0; i < format.length; i++) {
    const c = format[i];
    if (c === "{" && format[i + 1] === "{") {
      out += "{";
      i++;
      continue;
    }

    if (c === "}" && format[i + 1] === "}") {
      out += "}";
      i++;
      continue;
    }

    if (c !== "{") {
      out += c;
      continue;
    }

    const end = format.indexOf("}", i);
    if (end < 0)
      throw new Error(`Input string was not in a correct format: ${format}`);

    const item = /^\s*(\d+)\s*(?:,\s*(-?\d+)\s*)?(?::(.*))?$/s.exec(format.slice(i + 1, end));
    if (!item)
      throw new Error(`Input string was not in a correct format: ${format}`);

    const index = Number(item[1]);
    if (index >= args.length)
      throw new Error(`Index (zero based) must be less than the size of the argument list: ${format}`);

    const text = formatArgument(args[index], item[3]);
    const alignment = item[2] === undefined ? 0 : Number(item[2]);
    out += alignment > 0 ? text.padStart(alignment) : alignment < 0 ? text.padEnd(-alignment) : text;
    i = end;
  }

  return out;
}

/** Month names of the engine's invariant culture, for `MMM` / `MMMM`. */
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Day names of the engine's invariant culture, for `ddd` / `dddd`. */
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * Format a date with a .NET custom date and time format string (`dateTime.ToString("yyyy-MM-dd HH:mm")`): `yyyy`,
 * `yy`, `MMMM`, `MMM`, `MM`, `M`, `dddd`, `ddd`, `dd`, `d`, `HH`, `H`, `hh`, `h`, `mm`, `m`, `ss`, `s`, `fff` and
 * friends, `tt`, `t`, quoted literals and `\` escapes. `utc` reads the date's UTC fields (a `DateTime.UtcDateTime`);
 * otherwise its local ones (`DateTimeOffset.ToLocalTime()`).
 */
export function formatDateTime(date: Date, format: string, utc = false): string {
  const year = utc ? date.getUTCFullYear() : date.getFullYear();
  const month = utc ? date.getUTCMonth() : date.getMonth();
  const day = utc ? date.getUTCDate() : date.getDate();
  const weekday = utc ? date.getUTCDay() : date.getDay();
  const hours = utc ? date.getUTCHours() : date.getHours();
  const minutes = utc ? date.getUTCMinutes() : date.getMinutes();
  const seconds = utc ? date.getUTCSeconds() : date.getSeconds();
  const millis = utc ? date.getUTCMilliseconds() : date.getMilliseconds();
  const pad = (value: number, width: number) => String(value).padStart(width, "0");

  let out = "";
  for (let i = 0; i < format.length;) {
    const c = format[i];
    if (c === "'" || c === "\"") {
      const end = format.indexOf(c, i + 1);
      out += format.slice(i + 1, end < 0 ? format.length : end);
      i = end < 0 ? format.length : end + 1;
      continue;
    }

    if (c === "\\") {
      out += format[i + 1] ?? "";
      i += 2;
      continue;
    }

    let run = 1;
    while (format[i + run] === c)
      run++;

    const hours12 = hours % 12 === 0 ? 12 : hours % 12;
    switch (c) {
      case "y": out += run <= 2 ? pad(year % 100, run) : pad(year, run); break;
      case "M": out += run >= 4 ? MONTH_NAMES[month] : run === 3 ? MONTH_NAMES[month].slice(0, 3) : pad(month + 1, run); break;
      case "d": out += run >= 4 ? DAY_NAMES[weekday] : run === 3 ? DAY_NAMES[weekday].slice(0, 3) : pad(day, run); break;
      case "H": out += pad(hours, Math.min(run, 2)); break;
      case "h": out += pad(hours12, Math.min(run, 2)); break;
      case "m": out += pad(minutes, Math.min(run, 2)); break;
      case "s": out += pad(seconds, Math.min(run, 2)); break;
      case "f": case "F": out += pad(millis, 3).padEnd(run, "0").slice(0, run); break;
      case "t": out += (hours < 12 ? "AM" : "PM").slice(0, run >= 2 ? 2 : 1); break;
      default: out += c.repeat(run); break;
    }

    i += run;
  }

  return out;
}
