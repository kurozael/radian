import { describe, expect, it } from "vitest";
import { VoiceJitterClock } from "./voice-jitter.ts";

const FRAME = 960;

describe("VoiceJitterClock", () => {
  it("plays a spurt's frames evenly after the target delay, whatever their arrival jitter", () => {
    const clock = new VoiceJitterClock();
    const arrivals = [10, 10.031, 10.039, 10.07, 10.08];
    const times = arrivals.map((now, i) => clock.schedule(1000 + i * FRAME, now));
    expect(times[0]).toBeCloseTo(10.08, 6);
    for (let i = 1; i < times.length; i++)
      expect(times[i] - times[i - 1]).toBeCloseTo(0.02, 6);
  });

  it("leaves a gap of the right length for a lost frame and keeps a late reordered one in place", () => {
    const clock = new VoiceJitterClock();
    const a = clock.schedule(0, 5);
    const c = clock.schedule(2 * FRAME, 5.04);
    const b = clock.schedule(FRAME, 5.045);
    expect(c - a).toBeCloseTo(0.04, 6);
    expect(b - a).toBeCloseTo(0.02, 6);
  });

  it("starts a new spurt after silence and survives the media clock wrapping", () => {
    const clock = new VoiceJitterClock();
    clock.schedule(0xffffff00, 1);
    const next = clock.schedule((0xffffff00 + FRAME) >>> 0, 1.02);
    expect(next - 1.08).toBeCloseTo(0.02, 6);
    // Two seconds of silence: the next frame plays the target delay after it arrives, wherever its timestamp is.
    expect(clock.schedule(5_000_000, 3)).toBeCloseTo(3.08, 6);
  });

  it("stretches the buffer when frames arrive later than planned, and drops hopeless ones", () => {
    const clock = new VoiceJitterClock();
    clock.schedule(0, 0);
    // The network stalled: this frame would have played at 0.1 but arrives at 0.2.
    const late = clock.schedule(FRAME, 0.2);
    expect(late).toBeGreaterThan(0.2);
    expect(clock.stretched).toBe(1);
    // An old frame arriving after newer ones were stretched past it.
    expect(clock.schedule(-10 * FRAME, 0.21)).toBe(-1);
    expect(clock.dropped).toBe(1);
  });

  it("contracts excess delay back toward targetDelay once arrivals steady and supports quiet-frame reclaim", () => {
    const clock = new VoiceJitterClock();
    clock.targetDelay = 0.06;
    // Start a spurt, then simulate a 120 ms arrival burst that leaves excess lead above targetDelay.
    clock.schedule(0, 1.0);
    // Network stalled, pushing schedule later.
    clock.schedule(FRAME, 1.18);
    expect(clock.stretched).toBe(1);

    // Feed 35 steady frames arriving slightly ahead of schedule (e.g. network recovered by 90 ms).
    let ts = 2 * FRAME;
    let t = 1.12;
    for (let i = 0; i < 35; i++) {
      clock.schedule(ts, t);
      ts += FRAME;
      t += 0.02;
    }

    expect(clock.contracted).toBeGreaterThan(0);
    const beforeReclaim = clock.excessLead(t);
    if (beforeReclaim > 0.02) {
      clock.reclaim(0.02);
      expect(clock.excessLead(t)).toBeLessThan(beforeReclaim);
    }
  });

  it("bumps generation on maxDelay restart so playback can stop stale future sources", () => {
    const clock = new VoiceJitterClock();
    clock.targetDelay = 0.06;
    clock.maxDelay = 0.3;
    clock.schedule(0, 10.0);
    const gen1 = clock.generation;
    // A sudden 0.5 s timestamp jump ahead exceeds maxDelay and triggers a clean restart.
    const restarted = clock.schedule(25 * FRAME, 10.02);
    expect(clock.generation).toBe(gen1 + 1);
    expect(restarted).toBeCloseTo(10.08, 6);
  });
});
