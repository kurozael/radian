import { describe, expect, it } from "vitest";
import { Guid } from "./guid.ts";

describe("Guid bytes", () => {
  it("round-trips canonical ids through RFC 4122 bytes", () => {
    for (let i = 0; i < 200; i++) {
      const id = Guid.newGuid();
      const bytes = Guid.toBytes(id);
      expect(Guid.fromBytes(bytes)).toBe(id);
      expect(Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("")).toBe(id.replace(/-/g, ""));
    }
  });

  it("writes at an offset and reads uppercase digits", () => {
    const target = new Uint8Array(20);
    Guid.toBytes("0A1B2C3D-4E5F-6071-8293-A4B5C6D7E8F9", target, 3);
    expect(Guid.fromBytes(target, 3)).toBe("0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9");
    expect(Guid.fromBytes(Guid.toBytes(Guid.empty))).toBe(Guid.empty);
  });

  it("falls back to the lenient parse for non-canonical text", () => {
    expect(Guid.fromBytes(Guid.toBytes("0a1b2c3d4e5f60718293a4b5c6d7e8f9"))).toBe("0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9");
    expect(Guid.fromBytes(Guid.toBytes("zz1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9"))).toBe("001b2c3d-4e5f-6071-8293-a4b5c6d7e8f9");
  });
});
