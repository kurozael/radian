// Browser-only: WebCodecs and Web Audio. Exported from "@radianengine/engine/client".
import { Log } from "../core/log.ts";
import { Mixer } from "../audio/mixer.ts";
import { Sound } from "../audio/sound.ts";
import { VoiceJitterClock } from "../audio/voice-jitter.ts";
import { WebAudioEngine } from "../audio/web-audio.ts";

/** Samples per second voice is decoded at (Opus). */
const SAMPLE_RATE = 48_000;

/** Seconds a stream may go without frames before its decoder and nodes are released. */
const IDLE_RELEASE_SECONDS = 30;

/** Decoded level (RMS, 0-1) above which a speaker counts as audibly speaking. */
const SPEAKING_LEVEL = 0.008;

/** Seconds a speaker still counts as speaking after their last audible frame. */
const SPEAKING_HOLD = 0.3;

/** Time constant for gain and position changes, seconds. */
const SMOOTHING = 0.03;

/** Seconds of jitter buffer before a talk spurt plays (snappy now that server flushes every poll). */
const DEFAULT_TARGET_DELAY = 0.06;

/** Max time mismatch (seconds) within which consecutive decoded frames stitch sample-accurately onto `nextPlayTime`. */
const STITCH_TOLERANCE = 0.015;

/** Micro-fade length (samples, ~2 ms at 48 kHz) applied at the start of a new non-contiguous spurt to prevent clicks. */
const SPURT_FADE_SAMPLES = 96;

/** Quiet-frame RMS ceiling below which a silent frame may be dropped to absorb excess jitter lag inaudibly. */
const SILENCE_RECLAIM_RMS = SPEAKING_LEVEL * 0.5;

/** One speaker's decoder and node chain. */
class VoiceStream {
  /** Schedules frames against the context clock. */
  readonly clock = new VoiceJitterClock();
  /** WebCodecs Opus decoder (recreated after an error). */
  decoder: AudioDecoder | null = null;
  /** Per-speaker volume. */
  readonly gain: GainNode;
  /** Spatializer, in the chain only while {@link spatial}. */
  readonly panner: PannerNode;
  /** Active buffer sources scheduled on {@link gain}, tracked so restarts stop stale queued audio. */
  readonly activeSources = new Set<AudioBufferSourceNode>();
  /** Whether the chain goes through {@link panner}. */
  spatial = false;
  /** Volume applied last. */
  volume = -1;
  /** When the last frame arrived (context seconds). */
  lastFrameAt = Number.NEGATIVE_INFINITY;
  /** When the last audible frame played (context seconds). */
  lastAudibleAt = Number.NEGATIVE_INFINITY;
  /** Exact context time the last scheduled buffer finishes, for sample-accurate stitching. */
  nextPlayTime = 0;
  /** Last observed {@link VoiceJitterClock.generation}, used to cancel stale sources on restart. */
  lastGeneration = 0;
  /** Smoothed level (RMS) of recent frames, 0-1. */
  level = 0;
  /** Listener-space position last set. */
  x = 0;
  /** Listener-space position last set. */
  y = 0;
  /** Listener-space position last set. */
  z = 0;
  /** World position to spatialize from, or null for unspatialized playback. */
  world: { x: number; y: number; z: number } | null = null;
  /** Frames decoded. */
  decoded = 0;

  /** @param context The audio context. @param output Where the chain ends. @param hrtf Spatialize with HRTF. */
  constructor(readonly context: AudioContext, private readonly output: AudioNode, hrtf: boolean) {
    this.gain = context.createGain();
    this.gain.gain.value = 0;
    this.panner = context.createPanner();
    this.panner.panningModel = hrtf ? "HRTF" : "equalpower";
    this.panner.distanceModel = "linear";
    this.panner.rolloffFactor = 0;
    this.panner.refDistance = 1;
    this.panner.maxDistance = 10_000;
    this.gain.connect(output);
    this.panner.connect(output);
  }

  /** Route through the panner (true) or straight out (false). */
  setSpatial(spatial: boolean): void {
    if (spatial === this.spatial)
      return;

    this.spatial = spatial;
    this.gain.disconnect();
    this.gain.connect(spatial ? this.panner : this.output);
  }

  /** Stop and disconnect any future-scheduled sources (used when the jitter clock restarts after a stall). */
  stopActiveSources(): void {
    for (const source of this.activeSources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // Already stopped.
      }
      source.disconnect();
    }
    this.activeSources.clear();
    this.nextPlayTime = 0;
  }

  /** Release the decoder and nodes. */
  close(): void {
    this.stopActiveSources();
    try {
      if (this.decoder && this.decoder.state !== "closed")
        this.decoder.close();
    } catch {
      // Already closed.
    }

    this.decoder = null;
    this.gain.disconnect();
    this.panner.disconnect();
  }
}

/** Options for {@link VoicePlayback}. */
export interface VoicePlaybackOptions {
  /** Spatialize with HRTF (default: the audio engine's setting). */
  hrtf?: boolean;
  /** Seconds of jitter buffer before a talk spurt plays (default 0.08). */
  targetDelay?: number;
}

/**
 * Plays other players' voices: decodes each speaker's Opus frames with WebCodecs, schedules them through a jitter
 * buffer ({@link VoiceJitterClock}) and mixes them into the Voice mixer (so the player's voice volume preference and
 * the mixer's mute apply). A speaker given a world position ({@link setPosition}) is spatialized relative to the sound
 * listener, as other positional sounds are; one without plays straight, as squad and faction channels do. Distance
 * loudness is the caller's, through {@link setVolume}. Streams are keyed by any number (the voice link's speaker id).
 */
export class VoicePlayback {
  /** Frames received in total. */
  framesReceived = 0;
  /** Frames dropped (decoder unavailable, too late, decode errors). */
  framesDropped = 0;

  /** Streams by key. */
  private readonly streams = new Map<number, VoiceStream>();
  /** Everything voice plays through, into the Voice mixer. */
  private output: GainNode | null = null;
  /** Detaches {@link output} from the mixer. */
  private detach: (() => void) | null = null;
  /** Scratch for level metering. */
  private scratch = new Float32Array(960);
  /** Whether decode support was already reported missing. */
  private reportedUnsupported = false;
  /** Options as given. */
  private readonly options: VoicePlaybackOptions;

  /** @param options Playback tuning. */
  constructor(options: VoicePlaybackOptions = {}) {
    this.options = options;
  }

  /** Whether this browser can decode voice (WebCodecs `AudioDecoder`). */
  static get supported(): boolean {
    return typeof (globalThis as { AudioDecoder?: unknown }).AudioDecoder === "function";
  }

  /** The audio context, once the engine's exists (after the first user gesture). */
  private get context(): AudioContext | null {
    return (WebAudioEngine.current?.context as unknown as AudioContext | null) ?? null;
  }

  /** The output node, made on first use. */
  private ensureOutput(context: AudioContext): GainNode {
    if (!this.output) {
      this.output = context.createGain();
      const engine = WebAudioEngine.current;
      if (engine)
        this.detach = engine.attachToMixer(this.output as never, () => Mixer.voice ?? null);
      else
        this.output.connect(context.destination);
    }

    return this.output;
  }

  /** The stream for `key`, made on first use; null before audio can play. */
  private streamOf(key: number): VoiceStream | null {
    let stream = this.streams.get(key);
    if (stream)
      return stream;

    const context = this.context;
    if (!context || !VoicePlayback.supported)
      return null;

    const output = this.ensureOutput(context);
    // Equal-power panning avoids Chromium HRTF convolver clicks/CPU spikes when nearby ships move every frame.
    stream = new VoiceStream(context, output, this.options.hrtf ?? false);
    stream.clock.targetDelay = this.options.targetDelay ?? DEFAULT_TARGET_DELAY;
    this.streams.set(key, stream);
    return stream;
  }

  /** Make (or remake) a stream's decoder. */
  private openDecoder(stream: VoiceStream): AudioDecoder | null {
    try {
      const decoder = new AudioDecoder({
        output: (data) => this.play(stream, data),
        error: (error) => {
          Log.warning(`Voice decoder failed: ${error.message}`);
          stream.decoder = null;
        },
      });
      decoder.configure({ codec: "opus", sampleRate: SAMPLE_RATE, numberOfChannels: 1 });
      stream.decoder = decoder;
      return decoder;
    } catch (error) {
      if (!this.reportedUnsupported) {
        this.reportedUnsupported = true;
        Log.warning("Voice chat cannot decode Opus in this browser", error);
      }

      return null;
    }
  }

  /** Decode and schedule one frame of speaker `key` (`timestamp` on the 48 kHz media clock). */
  receive(key: number, payload: Uint8Array, timestamp: number): void {
    this.framesReceived++;
    const stream = this.streamOf(key);
    if (!stream) {
      this.framesDropped++;
      return;
    }

    const context = stream.context;
    // Never decode and stack frames at t=0 while the browser audio context is still suspended.
    if (context.state !== "running") {
      this.framesDropped++;
      return;
    }

    const now = context.currentTime;
    stream.lastFrameAt = now;
    const at = stream.clock.schedule(timestamp, now);
    if (stream.clock.generation !== stream.lastGeneration) {
      stream.lastGeneration = stream.clock.generation;
      stream.stopActiveSources();
    }
    const decoder = stream.decoder ?? this.openDecoder(stream);
    if (at < 0 || !decoder) {
      this.framesDropped++;
      return;
    }

    // The chunk carries its playout time (microseconds of context time) through the decoder to `play`.
    decoder.decode(new EncodedAudioChunk({ type: "key", timestamp: Math.round(at * 1e6), data: payload }));
  }

  /** A decoded frame: meter it and schedule it sample-accurately at its playout time. */
  private play(stream: VoiceStream, data: AudioData): void {
    try {
      const context = stream.context;
      if (context.state !== "running")
        return;

      const frames = data.numberOfFrames;
      if (frames <= 0)
        return;

      if (frames > this.scratch.length)
        this.scratch = new Float32Array(frames);

      const samples = this.scratch.subarray(0, frames);
      data.copyTo(samples, { planeIndex: 0, format: "f32-planar" });

      let sum = 0;
      for (let i = 0; i < frames; i++)
        sum += samples[i] * samples[i];

      const rms = Math.sqrt(sum / Math.max(1, frames));
      stream.level = Math.max(rms, stream.level * 0.8);
      const now = context.currentTime;
      const frameDuration = frames / Math.max(1, data.sampleRate);

      // Absorb built-up jitter delay inaudibly during quiet pauses between words/syllables.
      if (rms < SILENCE_RECLAIM_RMS && stream.clock.excessLead(now) > 0.03) {
        stream.clock.reclaim(frameDuration);
        stream.decoded++;
        return;
      }

      const targetAt = data.timestamp / 1e6;
      const minStart = now + 0.004;
      let at = targetAt;
      let contiguous = false;
      if (stream.nextPlayTime > minStart && Math.abs(targetAt - stream.nextPlayTime) <= STITCH_TOLERANCE) {
        // Snap onto the exact sample end of the previous chunk to eliminate microsecond gaps/overlaps.
        at = stream.nextPlayTime;
        contiguous = true;
      } else if (at < minStart) {
        // Decode finished slightly late: append after any queued chunk rather than stacking on `now`.
        at = stream.nextPlayTime > minStart ? stream.nextPlayTime : minStart;
        contiguous = stream.nextPlayTime > minStart;
      }

      if (!contiguous) {
        const fade = Math.min(SPURT_FADE_SAMPLES, frames);
        for (let i = 0; i < fade; i++)
          samples[i] *= i / fade;
      }

      const buffer = context.createBuffer(1, frames, data.sampleRate);
      buffer.copyToChannel(samples, 0);

      if (rms > SPEAKING_LEVEL)
        stream.lastAudibleAt = at;

      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(stream.gain);
      stream.activeSources.add(source);
      source.onended = () => {
        source.onended = null;
        source.disconnect();
        stream.activeSources.delete(source);
      };
      source.start(at);
      stream.nextPlayTime = at + frameDuration;
      stream.decoded++;
    } finally {
      data.close();
    }
  }

  /** Set a speaker's volume (per-player volume times distance loudness; 0 silences). */
  setVolume(key: number, volume: number): void {
    const stream = this.streams.get(key);
    if (!stream || Math.abs(stream.volume - volume) < 0.001)
      return;

    stream.volume = volume;
    stream.gain.gain.setTargetAtTime(Math.max(0, volume), stream.context.currentTime, SMOOTHING);
  }

  /** Spatialize a speaker from a world position (engine space), or play them unspatialized with null. */
  setPosition(key: number, position: { x: number; y: number; z: number } | null): void {
    const stream = this.streams.get(key);
    if (stream) {
      stream.world = position ? { x: position.x, y: position.y, z: position.z } : null;
      stream.setSpatial(stream.world !== null);
    }
  }

  /** Smoothed level (RMS 0-1) of a speaker's recent audio, for meters. */
  level(key: number): number {
    return this.streams.get(key)?.level ?? 0;
  }

  /** Whether a speaker is audibly speaking right now (an audible frame played within the last moment). */
  isSpeaking(key: number): boolean {
    const stream = this.streams.get(key);
    if (!stream)
      return false;

    const now = stream.context.currentTime;
    return now - stream.lastAudibleAt < SPEAKING_HOLD && stream.lastAudibleAt <= now + 0.5;
  }

  /** Keys with a live stream. */
  keys(): IterableIterator<number> {
    return this.streams.keys();
  }

  /**
   * Once per frame: move every spatialized speaker relative to the sound listener, decay meters and release streams
   * idle for a while.
   */
  update(): void {
    const listener = Sound.listenerState;
    for (const [key, stream] of this.streams) {
      const now = stream.context.currentTime;
      stream.level *= 0.9;
      if (now - stream.lastFrameAt > IDLE_RELEASE_SECONDS) {
        stream.close();
        this.streams.delete(key);
        continue;
      }

      const world = stream.world;
      stream.setSpatial(world !== null);
      if (!world)
        continue;

      // Into listener space (engine: +X forward, +Y left, +Z up) by the inverse listener rotation, then Web Audio's
      // axes (listener faces -Z, +X right, +Y up), as the sound backend does.
      const dx = world.x - listener.x, dy = world.y - listener.y, dz = world.z - listener.z;
      const qx = -listener.qx, qy = -listener.qy, qz = -listener.qz, qw = listener.qw;
      const tx = 2 * (qy * dz - qz * dy);
      const ty = 2 * (qz * dx - qx * dz);
      const tz = 2 * (qx * dy - qy * dx);
      const forward = dx + qw * tx + (qy * tz - qz * ty);
      const left = dy + qw * ty + (qz * tx - qx * tz);
      const up = dz + qw * tz + (qx * ty - qy * tx);
      const length = Math.sqrt(forward * forward + left * left + up * up);
      // Only direction matters (loudness is setVolume's): place the source on a unit sphere around the listener.
      const scale = length > 0.001 ? 1 / length : 0;
      const x = length > 0.001 ? -left * scale : 0;
      const y = up * scale;
      const z = length > 0.001 ? -forward * scale : -1;
      if (Math.abs(x - stream.x) + Math.abs(y - stream.y) + Math.abs(z - stream.z) < 0.01)
        continue;

      stream.x = x;
      stream.y = y;
      stream.z = z;
      const panner = stream.panner;
      if (panner.positionX) {
        panner.positionX.setTargetAtTime(x, now, SMOOTHING);
        panner.positionY.setTargetAtTime(y, now, SMOOTHING);
        panner.positionZ.setTargetAtTime(z, now, SMOOTHING);
      } else {
        panner.setPosition(x, y, z);
      }
    }
  }

  /** Stop and release every stream. */
  dispose(): void {
    for (const stream of this.streams.values())
      stream.close();

    this.streams.clear();
    this.detach?.();
    this.detach = null;
    this.output?.disconnect();
    this.output = null;
  }
}
