import { describe, expect, it } from "vitest";
import { formatDateTime, formatDotNet, stringFormat } from "./dotnet-format.ts";
import { StringBuilder } from "./string-builder.ts";

describe("formatDotNet", () => {
  it("writes standard numeric formats like .NET", () => {
    expect(formatDotNet(1234.5, "N0")).toBe("1,235");
    expect(formatDotNet(1234567.891, "N2")).toBe("1,234,567.89");
    expect(formatDotNet(-1500, "N0")).toBe("-1,500");
    expect(formatDotNet(3.14159, "F2")).toBe("3.14");
    expect(formatDotNet(2, "F")).toBe("2.00");
    expect(formatDotNet(0.256, "P0")).toBe("26%");
    expect(formatDotNet(42, "D5")).toBe("00042");
    expect(formatDotNet(255, "X4")).toBe("00FF");
    expect(formatDotNet(255, "x")).toBe("ff");
    expect(formatDotNet(12345.678, "E2")).toBe("1.23E+004");
  });

  it("writes custom patterns like .NET", () => {
    expect(formatDotNet(3.14159, "0.0")).toBe("3.1");
    expect(formatDotNet(3, "0.##")).toBe("3");
    expect(formatDotNet(3.1, "0.##")).toBe("3.1");
    expect(formatDotNet(1234567, "#,0")).toBe("1,234,567");
    expect(formatDotNet(5, "+0;-0")).toBe("+5");
    expect(formatDotNet(-5, "+0;-0")).toBe("-5");
    expect(formatDotNet(0, "+0;-0;0")).toBe("0");
    expect(formatDotNet(7, "00")).toBe("07");
    expect(formatDotNet(0.5, "0%")).toBe("50%");
    expect(formatDotNet(-2.5, "0.0")).toBe("-2.5");
    expect(formatDotNet(12, "0 't'")).toBe("12 t");
  });
});

describe("stringFormat", () => {
  it("fills composite format items with alignment and format strings", () => {
    expect(stringFormat("{0}", "abc")).toBe("abc");
    expect(stringFormat("+{0:0}", 4.6)).toBe("+5");
    expect(stringFormat("{0} of {1:N0}", 3, 12000)).toBe("3 of 12,000");
    expect(stringFormat("[{0,5}|{1,-4}]", "ab", "c")).toBe("[   ab|c   ]");
    expect(stringFormat("{{literal}} {0}", true)).toBe("{literal} True");
  });
});

describe("StringBuilder.length", () => {
  it("truncates like C# Length = n", () => {
    const builder = new StringBuilder("hello");
    builder.append(" world");
    builder.length = 5;
    expect(builder.toString()).toBe("hello");
    expect(builder.length).toBe(5);
  });
});

describe("formatDateTime", () => {
  it("formats .NET custom date patterns in UTC and local time", () => {
    const date = new Date(Date.UTC(2026, 10, 29, 7, 5, 9, 42));
    expect(formatDateTime(date, "yyyy-MM-dd HH:mm", true)).toBe("2026-11-29 07:05");
    expect(formatDateTime(date, "HH:mm:ss", true)).toBe("07:05:09");
    expect(formatDateTime(date, "ddd d MMM yy, h:mm tt", true)).toBe("Sun 29 Nov 26, 7:05 AM");
    expect(formatDateTime(date, "'at' HH\\h fff", true)).toBe("at 07h 042");
    const local = new Date(2026, 0, 2, 23, 4, 5);
    expect(formatDateTime(local, "yyyy-MM-dd HH:mm:ss")).toBe("2026-01-02 23:04:05");
  });
});
