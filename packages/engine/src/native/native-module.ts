import { Log } from "../core/log.ts";

/**
 * A WebAssembly module embedded in a generated TypeScript module by `npm run build:wasm` (tools/native). The bytes
 * ride as base64 so the module loads unchanged in Node, browsers, vitest and esbuild bundles without anything having
 * to locate, copy or fetch a separate `.wasm` file - the convention Box3D's module follows too.
 */
export interface EmbeddedWasm {
  /** The Rust crate it was built from, for logs. */
  readonly name: string;
  /** Module size in bytes. */
  readonly size: number;
  /** Hash of the crate sources it was built from; tools/native's test fails when they change without a rebuild. */
  readonly sourceHash: string;
  /** The module bytes, base64-encoded. */
  readonly base64: string;
}

/** The six-bit value of each base64 character code (-1 for anything else). */
const BASE64_VALUES = (() => {
  const table = new Int8Array(128).fill(-1);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (let i = 0; i < alphabet.length; i++)
    table[alphabet.charCodeAt(i)] = i;

  return table;
})();

/** Decode standard base64 (padding optional, whitespace ignored) without depending on `atob` or `Buffer`. */
export function decodeBase64(text: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let length = 0;
  let bits = 0;
  let pending = 0;

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const value = code < 128 ? BASE64_VALUES[code] : -1;
    if (value < 0)
      continue;

    bits = (bits << 6) | value;
    pending += 6;
    if (pending >= 8) {
      pending -= 8;
      out[length++] = (bits >> pending) & 0xff;
    }
  }

  return out.subarray(0, length);
}

/** Whether native kernels are switched off for this process: `VAST_NATIVE=0` in Node, `?native=0` in a browser. */
function nativeDisabledByEnvironment(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  if (env?.VAST_NATIVE === "0")
    return true;

  const search = (globalThis as { location?: { search?: string } }).location?.search;
  return typeof search === "string" && /[?&]native=0(?:&|$)/.test(search);
}

/**
 * Loads one native kernel module (a Rust crate compiled to WebAssembly) and instantiates it, in Node and browsers.
 * The compiled module is cached; every {@link instantiateSync} / {@link instantiate} call creates a separate instance
 * with its own linear memory, so each owner (one per scene's system, say) has private state.
 *
 * Kernels are an optimisation, never a requirement: every kernel has a pure-TypeScript fallback behind the same
 * interface, used when this returns null - WebAssembly (or SIMD) is unavailable, the module failed to compile,
 * native kernels are disabled ({@link NativeModule.enabled}, `VAST_NATIVE=0`), or a browser has not finished the
 * asynchronous compile yet.
 */
export class NativeModule {
  /** Master switch for every native kernel; false makes all of them use their TypeScript fallbacks. */
  static enabled = typeof WebAssembly === "object" && !nativeDisabledByEnvironment();

  /** The compiled module once available. */
  private compiled: WebAssembly.Module | null = null;

  /** The compile error, once compilation has failed for good. */
  private failure: unknown = null;

  /** The asynchronous compile in flight (browsers). */
  private compiling: Promise<WebAssembly.Module | null> | null = null;

  /** Wrap an embedded module; nothing compiles until first use. */
  constructor(readonly binary: EmbeddedWasm) {}

  /** True once the module has compiled; instantiation then always succeeds synchronously. */
  get isReady(): boolean {
    return this.compiled !== null;
  }

  /** True when the module cannot be used in this process (disabled, unsupported or failed to compile). */
  get isUnavailable(): boolean {
    return !NativeModule.enabled || this.failure !== null;
  }

  /**
   * The compiled module, compiling it synchronously on first use. Node compiles any size synchronously; browsers
   * refuse large synchronous compiles on the main thread, in which case this starts {@link compile} and returns
   * null until it finishes.
   */
  compileSync(): WebAssembly.Module | null {
    if (this.compiled || this.isUnavailable)
      return this.compiled;

    try {
      this.compiled = new WebAssembly.Module(decodeBase64(this.binary.base64));
    } catch (error) {
      if (error instanceof WebAssembly.CompileError)
        this.fail(error);
      else
        void this.compile();
    }

    return this.compiled;
  }

  /** Compile asynchronously (once); resolves to null when the module is unavailable. */
  compile(): Promise<WebAssembly.Module | null> {
    if (this.compiled || this.isUnavailable)
      return Promise.resolve(this.compiled);

    this.compiling ??= WebAssembly.compile(decodeBase64(this.binary.base64)).then(
      (compiled) => (this.compiled = compiled),
      (error: unknown) => {
        this.fail(error);
        return null;
      },
    );

    return this.compiling;
  }

  /** A new instance's exports, or null when the module is not available synchronously (see {@link compileSync}). */
  instantiateSync<TExports extends object>(imports: WebAssembly.Imports = {}): TExports | null {
    const compiled = this.compileSync();
    if (!compiled)
      return null;

    try {
      return new WebAssembly.Instance(compiled, imports).exports as TExports;
    } catch (error) {
      this.fail(error);
      return null;
    }
  }

  /** A new instance's exports once the module has compiled, or null when it is unavailable. */
  async instantiate<TExports extends object>(imports: WebAssembly.Imports = {}): Promise<TExports | null> {
    const compiled = await this.compile();
    if (!compiled)
      return null;

    try {
      return (await WebAssembly.instantiate(compiled, imports)).exports as TExports;
    } catch (error) {
      this.fail(error);
      return null;
    }
  }

  /** Record a permanent failure and say once that the fallback is in use. */
  private fail(error: unknown): void {
    if (this.failure !== null)
      return;

    this.failure = error ?? new Error("unknown failure");
    Log.warning(`Native module ${this.binary.name} is unavailable (${error instanceof Error ? error.message : String(error)}); using its TypeScript fallback.`);
  }
}
