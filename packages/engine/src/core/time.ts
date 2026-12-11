const clock = () => (globalThis.performance ? performance.now() : Date.now()) / 1000;
const startedAt = clock();

/**
 * Scene time, driven by the active scene's tick (engine `Time`). `delta` is the fixed step while
 * fixed updates run, and the frame delta otherwise.
 */
export const Time = {
  /** Seconds of scene time since the scene started. */
  now: 0,
  /** Seconds elapsed this frame, or the fixed step inside OnFixedUpdate. */
  delta: 0,
  /** The fixed simulation step in seconds (1 / tick rate). */
  fixedDelta: 1 / 50,
  /** Global time scale applied to `delta` and `now`. */
  scale: 1,
};

/** Unscaled wall-clock time since process start (engine `RealTime`). */
export const RealTime = {
  get now(): number {
    return clock() - startedAt;
  },
  /** Unscaled seconds elapsed this frame. */
  delta: 0,
};

/**
 * Seconds since a moment, read lazily (engine `TimeSince`). C#'s `TimeSince t = 0;` is
 * `TimeSince.from(0)`; compare with `t.relative > 5`.
 */
export class TimeSince {
  private constructor(private readonly start: number, private readonly real: boolean) {}

  /** Started now (scene time). */
  static now(): TimeSince {
    return new TimeSince(Time.now, false);
  }

  /** Behaves as if it started `seconds` ago. */
  static from(seconds: number): TimeSince {
    return new TimeSince(Time.now - seconds, false);
  }

  /** Same, measured in unscaled real time (engine `RealTimeSince`). */
  static realFrom(seconds = 0): TimeSince {
    return new TimeSince(RealTime.now - seconds, true);
  }

  /** Seconds elapsed since the start. */
  get relative(): number {
    return (this.real ? RealTime.now : Time.now) - this.start;
  }

  /** The absolute start time. */
  get absolute(): number {
    return this.start;
  }

  valueOf(): number {
    return this.relative;
  }
}

/** Seconds until a moment (engine `TimeUntil`). `TimeUntil t = 5;` is `TimeUntil.from(5)`. */
export class TimeUntil {
  private constructor(private readonly end: number, private readonly duration: number, private readonly real: boolean) {}

  static from(seconds: number): TimeUntil {
    return new TimeUntil(Time.now + seconds, seconds, false);
  }

  static realFrom(seconds: number): TimeUntil {
    return new TimeUntil(RealTime.now + seconds, seconds, true);
  }

  /** Seconds remaining (negative once passed). */
  get relative(): number {
    return this.end - (this.real ? RealTime.now : Time.now);
  }

  get absolute(): number {
    return this.end;
  }

  /** True once the moment has passed. */
  get passed(): boolean {
    return this.relative <= 0;
  }

  /** 0 at creation rising to 1 when the moment arrives. */
  get fraction(): number {
    if (this.duration <= 0)
      return 1;

    return Math.min(1, Math.max(0, 1 - this.relative / this.duration));
  }

  valueOf(): number {
    return this.relative;
  }
}
