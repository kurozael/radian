/** Samples per second of the voice media clock (Opus). */
const CLOCK_RATE = 48_000;

/** Consecutive steady frames (~0.6 s at 50 fps) before excess playout delay starts contracting gently. */
const CONTRACT_WINDOW = 30;

/**
 * Decides when each received voice frame plays: a small adaptive jitter buffer keyed on the frames' 48 kHz media
 * timestamps. The first frame of a talk spurt plays {@link targetDelay} after it arrives and later frames keep their
 * spacing from it, so frames that arrive bunched or out of order still play evenly and lost ones leave silence of the
 * right length. A frame that would play too soon pushes the whole stream later (the network got slower); once the
 * network settles (or when the caller reclaims delay during quiet frames), the buffer contracts smoothly back toward
 * {@link targetDelay} instead of ratcheting upward forever. A buffer grown past {@link maxDelay} restarts at the
 * target and bumps {@link generation} so playback can stop stale future sources. Pure arithmetic, tested without audio.
 */
export class VoiceJitterClock {
  /** Seconds between a spurt's first frame arriving and playing. */
  targetDelay = 0.08;
  /** Most seconds a frame may wait; beyond it the stream restarts at {@link targetDelay}. */
  maxDelay = 0.3;
  /** Silence (seconds without frames) after which the next frame starts a new spurt. */
  spurtGap = 0.4;
  /** Least seconds ahead a frame is scheduled, so the audio thread can still start it on time. */
  minLead = 0.012;

  /** Media timestamp of the spurt's reference frame. */
  private baseTimestamp = 0;
  /** Context time the reference frame plays. */
  private baseTime = 0;
  /** When the last frame arrived (context seconds). */
  private lastArrival = Number.NEGATIVE_INFINITY;
  /** Media time (samples after the reference) of the newest frame this spurt. */
  private newest = 0;
  /** Lowest arrival lead (at - now) seen in the current steady window. */
  private minLeadInWindow = Number.POSITIVE_INFINITY;
  /** Consecutive frames received without needing a late-frame stretch. */
  private steadyFrames = 0;
  /** Bumped on every restart so playback can discard stale future-scheduled frames. */
  generation = 0;
  /** Frames rescheduled later because they would have played too soon. */
  stretched = 0;
  /** Times excess buffer delay contracted back toward {@link targetDelay}. */
  contracted = 0;
  /** Frames dropped as hopelessly late. */
  dropped = 0;

  /**
   * The context time to play a frame with media timestamp `timestamp` that arrived at context time `now`, or -1 to
   * drop it (an old frame overtaken by the ones after it).
   */
  schedule(timestamp: number, now: number): number {
    if (now - this.lastArrival > this.spurtGap)
      this.restart(timestamp, now);

    this.lastArrival = now;
    // Signed 32-bit difference, so the media clock may wrap.
    let delta = (timestamp - this.baseTimestamp) | 0;
    if (delta < -2 * CLOCK_RATE || delta > 60 * CLOCK_RATE) {
      this.restart(timestamp, now);
      delta = 0;
    }

    let at = this.baseTime + delta / CLOCK_RATE;
    if (at < now + this.minLead) {
      // An old frame overtaken by newer ones is dropped; the newest frame arriving late means the network slowed down,
      // so the whole stream moves later instead.
      if (delta < this.newest) {
        this.dropped++;
        return -1;
      }

      const shift = now + this.targetDelay * 0.5 - at;
      this.baseTime += shift;
      at += shift;
      this.stretched++;
      this.steadyFrames = 0;
      this.minLeadInWindow = Number.POSITIVE_INFINITY;
    } else if (delta >= this.newest) {
      const lead = at - now;
      if (lead < this.minLeadInWindow)
        this.minLeadInWindow = lead;
      this.steadyFrames++;
      // If every frame across a steady window arrived well ahead of targetDelay, trim half the excess (capped at
      // 20 ms per window) so a brief network spike never leaves permanent lag.
      if (this.steadyFrames >= CONTRACT_WINDOW) {
        const excess = this.minLeadInWindow - this.targetDelay;
        if (excess > 0.03) {
          const trim = Math.min(0.02, excess * 0.5);
          this.baseTime -= trim;
          at -= trim;
          this.contracted++;
        }
        this.steadyFrames = 0;
        this.minLeadInWindow = Number.POSITIVE_INFINITY;
      }
    }

    if (at > now + this.maxDelay) {
      this.restart(timestamp, now);
      at = this.baseTime;
      delta = 0;
    }

    if (delta > this.newest)
      this.newest = delta;

    return at;
  }

  /** How many seconds above {@link targetDelay} the newest scheduled frame sits relative to `now` (0 when on target). */
  excessLead(now: number): number {
    if (!Number.isFinite(this.lastArrival))
      return 0;

    const currentLead = this.baseTime + this.newest / CLOCK_RATE - now;
    return Math.max(0, currentLead - this.targetDelay);
  }

  /** Pull the schedule earlier by `seconds` (e.g. when dropping a silent frame to absorb built-up jitter lag). */
  reclaim(seconds: number): void {
    if (seconds <= 0)
      return;

    this.baseTime -= seconds;
    this.steadyFrames = 0;
    this.minLeadInWindow = Number.POSITIVE_INFINITY;
    this.contracted++;
  }

  /** Start a spurt at `timestamp`, playing {@link targetDelay} from `now`. */
  private restart(timestamp: number, now: number): void {
    this.baseTimestamp = timestamp >>> 0;
    this.baseTime = now + this.targetDelay;
    this.newest = 0;
    this.steadyFrames = 0;
    this.minLeadInWindow = Number.POSITIVE_INFINITY;
    this.generation++;
  }
}
