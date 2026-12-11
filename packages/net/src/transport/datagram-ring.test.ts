import { describe, expect, it } from "vitest";
import { DatagramRing } from "./datagram-ring.ts";

/** Every record `ring` holds, drained, as [peer, flags, bytes]. */
function drainAll(ring: DatagramRing): Array<[number, number, number[]]> {
  const out: Array<[number, number, number[]]> = [];
  ring.drain((peer, flags, payload) => out.push([peer, flags, [...payload]]));
  return out;
}

const bytes = (length: number, seed: number) => Uint8Array.from({ length }, (_, i) => (seed + i * 7) & 255);

describe("DatagramRing", () => {
  it("hands records over in order, with their peer, flags and bytes, across the buffer's end", () => {
    const ring = new DatagramRing(4096);
    const consumer = new DatagramRing(ring.buffers);
    const expected: Array<[number, number, number[]]> = [];
    const received: Array<[number, number, number[]]> = [];
    // Odd sizes walk the write position around the buffer many times, so records keep landing against its end.
    for (let i = 0; i < 2000; i++) {
      const data = bytes((i * 37) % 301, i);
      expect(ring.push(i, i & 3, data)).toBe(true);
      expected.push([i, i & 3, [...data]]);
      if (i % 5 === 4)
        received.push(...drainAll(consumer));
    }

    received.push(...drainAll(consumer));
    expect(received).toEqual(expected);
    expect(consumer.pending).toBe(false);
  });

  it("refuses a record it has no room for, and takes it once the consumer frees space", () => {
    const ring = new DatagramRing(4096);
    const record = DatagramRing.recordSize(1000);
    let pushed = 0;
    while (ring.push(pushed, 0, bytes(1000, pushed)))
      pushed++;

    expect(pushed).toBe(Math.floor(4096 / record));
    expect(ring.drain(() => {}, 1)).toBe(1);
    expect(ring.push(99, 0, bytes(1000, 99))).toBe(true);
    const peers: number[] = [];
    ring.drain((peer) => peers.push(peer));
    expect(peers).toEqual([...Array.from({ length: pushed - 1 }, (_, i) => i + 1), 99]);
  });

  it("wakes a sleeping consumer when a record arrives, and does not sleep while one waits", async () => {
    const ring = new DatagramRing(4096);
    ring.push(1, 0, bytes(10, 1));
    await ring.waitForRecords();
    expect(drainAll(ring).map(([peer]) => peer)).toEqual([1]);

    let woke = false;
    const waiting = ring.waitForRecords().then(() => (woke = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(woke).toBe(false);
    expect(Atomics.load(ring.control, DatagramRing.SLEEPING)).toBe(1);
    ring.push(2, 1, bytes(3, 2));
    await waiting;
    expect(woke).toBe(true);
    expect(Atomics.load(ring.control, DatagramRing.SLEEPING)).toBe(0);
    expect(drainAll(ring)).toEqual([[2, 1, [2, 9, 16]]]);
  });
});
