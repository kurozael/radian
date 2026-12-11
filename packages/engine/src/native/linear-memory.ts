/**
 * Byte-addressed memory that a native kernel and TypeScript share. For a WebAssembly kernel it is the instance's
 * memory; for the kernel's TypeScript fallback it is an ordinary ArrayBuffer laid out identically, so one layout, one
 * set of typed views and one set of offsets serve both implementations.
 *
 * Kernels have no allocator: everything from {@link base} up belongs to the TypeScript owner, which lays out its
 * arrays there and passes their byte offsets to the kernel.
 */
export interface LinearMemory {
  /** The current buffer. Growing replaces it, so typed views must be re-created after {@link reserve} returns true. */
  readonly buffer: ArrayBuffer;

  /** First byte the owner may use: past the module's static data and stack (0 for a plain buffer). */
  readonly base: number;

  /** Grow until the buffer holds at least `bytes` bytes. Returns true when the buffer was replaced. */
  reserve(bytes: number): boolean;
}

/** WebAssembly page size in bytes. */
const WASM_PAGE = 65536;

/** A WebAssembly instance's exported memory. Everything past its initial size is free for the owner. */
export class WasmLinearMemory implements LinearMemory {
  /** The initial size: the module's data and shadow stack live below it. */
  readonly base: number;

  /** Wrap `memory`; call before anything grows it. */
  constructor(readonly memory: WebAssembly.Memory) {
    this.base = memory.buffer.byteLength;
  }

  /** The instance's current buffer. */
  get buffer(): ArrayBuffer {
    return this.memory.buffer;
  }

  /** Grow by whole pages. */
  reserve(bytes: number): boolean {
    const have = this.memory.buffer.byteLength;
    if (bytes <= have)
      return false;

    this.memory.grow(Math.ceil((bytes - have) / WASM_PAGE));
    return true;
  }
}

/** A plain ArrayBuffer standing in for a kernel's memory in its TypeScript fallback. Grows by doubling and copying. */
export class HeapLinearMemory implements LinearMemory {
  /** Offsets start at 0. */
  readonly base = 0;

  /** The current buffer. */
  buffer: ArrayBuffer;

  /** Start with `initialBytes`. */
  constructor(initialBytes = WASM_PAGE) {
    this.buffer = new ArrayBuffer(initialBytes);
  }

  /** Replace the buffer with one at least twice as large (or `bytes`), keeping the contents. */
  reserve(bytes: number): boolean {
    if (bytes <= this.buffer.byteLength)
      return false;

    const grown = new ArrayBuffer(Math.max(bytes, this.buffer.byteLength * 2));
    new Uint8Array(grown).set(new Uint8Array(this.buffer));
    this.buffer = grown;
    return true;
  }
}
