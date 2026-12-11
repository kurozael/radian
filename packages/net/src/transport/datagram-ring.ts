/** `Atomics.waitAsync` (ES2024, Node 16 and later), typed here because the project's lib is ES2023. */
const waitAsync = (Atomics as unknown as { waitAsync(array: Int32Array, index: number, value: number): { async: boolean; value: Promise<string> | string } }).waitAsync;

/**
 * A single-producer, single-consumer queue of datagrams in shared memory, for handing outgoing messages from the game
 * thread to a transport worker without a `postMessage` (and its copy and event) per datagram. A record is a 12-byte
 * header (peer id, flags, payload length) and its payload, 4-byte aligned, and never wraps: one that would run past
 * the end of the buffer starts again at offset 0 behind a padding word. The write and read positions are free-running
 * 32-bit counters in a small `Int32Array`, published with `Atomics.store`, so either side reads the other's position
 * with `Atomics.load` and a record is visible once its writer published the position past it.
 *
 * The consumer sleeps on the write position (`Atomics.waitAsync`, so its event loop keeps running) after raising the
 * sleeping flag, and the producer wakes it (`Atomics.notify`) only when that flag is up, so a busy consumer costs the
 * producer nothing but the store.
 */
export class DatagramRing {
  /** Control words: write position, read position, consumer sleeping. */
  readonly control: Int32Array;
  /** The record area. */
  readonly bytes: Uint8Array;
  /** The record area as 32-bit words (headers). */
  private readonly words: Uint32Array;
  /** Record area size in bytes (a power of two). */
  readonly capacity: number;
  /** `capacity - 1`, to turn a position into an offset. */
  private readonly mask: number;

  /** Index of the write position in {@link control}. */
  static readonly HEAD = 0;
  /** Index of the read position in {@link control}. */
  static readonly TAIL = 1;
  /** Index of the consumer-sleeping flag in {@link control}. */
  static readonly SLEEPING = 2;
  /** Header bytes before each payload. */
  static readonly HEADER = 12;
  /** Peer id that marks padding up to the end of the buffer. */
  static readonly PAD = 0xffffffff;

  /**
   * Over existing shared buffers (the consumer's side), or new ones of `capacity` bytes (rounded up to a power of two,
   * at least 4 KB) when none are given.
   */
  constructor(capacityOrBuffers: number | { control: SharedArrayBuffer; bytes: SharedArrayBuffer }) {
    if (typeof capacityOrBuffers === "number") {
      let capacity = 4096;
      while (capacity < capacityOrBuffers)
        capacity *= 2;

      this.control = new Int32Array(new SharedArrayBuffer(16));
      this.bytes = new Uint8Array(new SharedArrayBuffer(capacity));
    } else {
      this.control = new Int32Array(capacityOrBuffers.control);
      this.bytes = new Uint8Array(capacityOrBuffers.bytes);
    }

    this.capacity = this.bytes.byteLength;
    if ((this.capacity & (this.capacity - 1)) !== 0)
      throw new Error(`DatagramRing capacity ${this.capacity} is not a power of two`);

    this.mask = this.capacity - 1;
    this.words = new Uint32Array(this.bytes.buffer, this.bytes.byteOffset, this.capacity >> 2);
  }

  /** The shared buffers, to hand the other side (`workerData` or a message). */
  get buffers(): { control: SharedArrayBuffer; bytes: SharedArrayBuffer } {
    return { control: this.control.buffer as SharedArrayBuffer, bytes: this.bytes.buffer as SharedArrayBuffer };
  }

  /** Bytes a record with a `length`-byte payload takes (header and alignment). */
  static recordSize(length: number): number {
    return DatagramRing.HEADER + ((length + 3) & ~3);
  }

  /**
   * Producer: append a record and publish it, waking the consumer if it sleeps. False, with nothing written, when the
   * ring has no room for it (the consumer is that far behind).
   */
  push(peer: number, flags: number, data: Uint8Array): boolean {
    const size = DatagramRing.recordSize(data.byteLength);
    const head = Atomics.load(this.control, DatagramRing.HEAD) >>> 0;
    const tail = Atomics.load(this.control, DatagramRing.TAIL) >>> 0;
    let offset = head & this.mask;
    const toEnd = this.capacity - offset;
    const padding = toEnd < size ? toEnd : 0;
    if (this.capacity - ((head - tail) >>> 0) < size + padding)
      return false;

    let next = head;
    if (padding > 0) {
      this.words[offset >> 2] = DatagramRing.PAD;
      next = (next + padding) >>> 0;
      offset = 0;
    }

    const word = offset >> 2;
    this.words[word] = peer >>> 0;
    this.words[word + 1] = flags >>> 0;
    this.words[word + 2] = data.byteLength;
    this.bytes.set(data, offset + DatagramRing.HEADER);
    Atomics.store(this.control, DatagramRing.HEAD, (next + size) | 0);
    if (Atomics.load(this.control, DatagramRing.SLEEPING) !== 0)
      Atomics.notify(this.control, DatagramRing.HEAD);
    return true;
  }

  /**
   * Consumer: hand every published record to `visit` (a view of the payload valid only during the call), freeing their
   * space after every `releaseEvery` records and at the end. Returns how many records it visited; at most `limit`.
   */
  drain(visit: (peer: number, flags: number, payload: Uint8Array) => void, limit = Infinity, releaseEvery = 64): number {
    const head = Atomics.load(this.control, DatagramRing.HEAD) >>> 0;
    let tail = Atomics.load(this.control, DatagramRing.TAIL) >>> 0;
    let visited = 0;
    while (tail !== head && visited < limit) {
      const offset = tail & this.mask;
      const word = offset >> 2;
      const peer = this.words[word];
      if (peer === DatagramRing.PAD) {
        tail = (tail + (this.capacity - offset)) >>> 0;
        continue;
      }

      const flags = this.words[word + 1];
      const length = this.words[word + 2];
      const start = offset + DatagramRing.HEADER;
      visit(peer, flags, this.bytes.subarray(start, start + length));
      tail = (tail + DatagramRing.recordSize(length)) >>> 0;
      visited++;
      if (visited % releaseEvery === 0)
        Atomics.store(this.control, DatagramRing.TAIL, tail | 0);
    }

    Atomics.store(this.control, DatagramRing.TAIL, tail | 0);
    return visited;
  }

  /** Whether a published record is waiting. */
  get pending(): boolean {
    return Atomics.load(this.control, DatagramRing.HEAD) !== Atomics.load(this.control, DatagramRing.TAIL);
  }

  /**
   * Consumer: resolve once a record is published (at once if one already is). Raises the sleeping flag first and
   * re-checks, so a record published in between is never missed; the flag drops again on waking.
   */
  async waitForRecords(): Promise<void> {
    Atomics.store(this.control, DatagramRing.SLEEPING, 1);
    const head = Atomics.load(this.control, DatagramRing.HEAD);
    if (head === Atomics.load(this.control, DatagramRing.TAIL)) {
      const waiting = waitAsync(this.control, DatagramRing.HEAD, head);
      if (waiting.async)
        await waiting.value;
    }

    Atomics.store(this.control, DatagramRing.SLEEPING, 0);
  }
}
