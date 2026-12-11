import { afterEach, describe, expect, it } from "vitest";
import { HeapLinearMemory, WasmLinearMemory } from "./linear-memory.ts";
import { NativeModule, decodeBase64, type EmbeddedWasm } from "./native-module.ts";

/** A minimal module exporting `add(i32, i32) -> i32`. */
const ADD_MODULE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
  0x03, 0x02, 0x01, 0x00,
  0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
  0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
]);

/** An embedded module record for `bytes`. */
function embedded(bytes: Uint8Array, name = "test"): EmbeddedWasm {
  return { name, size: bytes.byteLength, sourceHash: "sha256:test", base64: Buffer.from(bytes).toString("base64") };
}

describe("decodeBase64", () => {
  it("matches Node's decoder for every length, with padding stripped and line breaks inserted", () => {
    for (let length = 0; length < 70; length++) {
      const bytes = Uint8Array.from({ length }, (_, i) => (i * 97 + length * 13) & 0xff);
      const text = Buffer.from(bytes).toString("base64");
      expect(decodeBase64(text)).toEqual(bytes);
      expect(decodeBase64(text.replace(/=+$/, ""))).toEqual(bytes);
      expect(decodeBase64(`\n${text.replace(/(.{8})/g, "$1\n")}\n`)).toEqual(bytes);
    }
  });
});

describe("NativeModule", () => {
  afterEach(() => {
    NativeModule.enabled = true;
  });

  it("instantiates an embedded module synchronously, one instance per call", () => {
    const module = new NativeModule(embedded(ADD_MODULE));
    const first = module.instantiateSync<{ add(a: number, b: number): number }>();
    const second = module.instantiateSync<{ add(a: number, b: number): number }>();
    expect(first?.add(2, 40)).toBe(42);
    expect(second).not.toBe(first);
    expect(module.isReady).toBe(true);
  });

  it("instantiates asynchronously", async () => {
    const exports = await new NativeModule(embedded(ADD_MODULE)).instantiate<{ add(a: number, b: number): number }>();
    expect(exports?.add(-1, 1)).toBe(0);
  });

  it("reports an invalid module as unavailable instead of throwing", async () => {
    const module = new NativeModule(embedded(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xff]), "broken"));
    expect(module.instantiateSync()).toBeNull();
    expect(module.isUnavailable).toBe(true);
    expect(await module.instantiate()).toBeNull();
  });

  it("returns null while native kernels are disabled", () => {
    NativeModule.enabled = false;
    const module = new NativeModule(embedded(ADD_MODULE));
    expect(module.instantiateSync()).toBeNull();
    NativeModule.enabled = true;
    expect(module.instantiateSync()).not.toBeNull();
  });
});

describe("LinearMemory", () => {
  it("a heap memory keeps its contents when it grows", () => {
    const memory = new HeapLinearMemory(16);
    new Uint8Array(memory.buffer).set([1, 2, 3]);
    expect(memory.reserve(8)).toBe(false);
    expect(memory.reserve(100)).toBe(true);
    expect(memory.buffer.byteLength).toBeGreaterThanOrEqual(100);
    expect([...new Uint8Array(memory.buffer, 0, 3)]).toEqual([1, 2, 3]);
  });

  it("a wasm memory grows by pages above its initial size", () => {
    const memory = new WasmLinearMemory(new WebAssembly.Memory({ initial: 1 }));
    expect(memory.base).toBe(65536);
    expect(memory.reserve(65536)).toBe(false);
    expect(memory.reserve(65537)).toBe(true);
    expect(memory.buffer.byteLength).toBe(131072);
  });
});
