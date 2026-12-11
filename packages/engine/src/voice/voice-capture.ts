// Browser-only: getUserMedia and Web Audio. Exported from "@radianengine/engine/client".
import { Log } from "../core/log.ts";
import { WebAudioEngine } from "../audio/web-audio.ts";

/** Where the microphone stands. */
export type VoiceCaptureState = "off" | "requesting" | "active" | "denied" | "unavailable";

/** A microphone the browser offers. */
export interface VoiceInputDevice {
  /** `deviceId` for {@link VoiceCapture.start}. */
  id: string;
  /** The browser's label (empty until microphone permission is granted). */
  label: string;
}

/**
 * The player's microphone for voice chat: asks for it ({@link start}, which shows the browser's permission prompt the
 * first time, so call it from a click), applies the mic gain and meters it on the engine's audio context, and hands
 * the processed track to whoever sends it ({@link onTrack}) only while {@link transmit} is set: push-to-talk sets it
 * while the key is held, open mic follows {@link voiceDetected}. The browser's echo cancellation, noise suppression
 * and automatic gain control are on. Nothing is recorded; the track only ever goes to the transport.
 */
export class VoiceCapture {
  /** Where the microphone stands. */
  state: VoiceCaptureState = "off";
  /** Mic gain applied before sending (1 = as captured). */
  private gainValue = 1;
  /** Level (dBFS) above which open mic counts as speech. */
  threshold = -50;
  /** Seconds open mic keeps sending after speech stops. */
  hangover = 0.45;
  /** Smoothed input level, 0-1 (for a meter). */
  level = 0;
  /** Whether speech is detected now (above {@link threshold}, within {@link hangover}). */
  voiceDetected = false;
  /** Called with the track to send, or null to stop sending. */
  onTrack: ((track: MediaStreamTrack | null) => void) | null = null;
  /** The device asked for, or "" for the default. */
  deviceId = "";

  /** The raw microphone stream. */
  private stream: MediaStream | null = null;
  /** Microphone into the graph. */
  private source: MediaStreamAudioSourceNode | null = null;
  /** Mic gain. */
  private gain: GainNode | null = null;
  /** Level probe. */
  private analyser: AnalyserNode | null = null;
  /** The processed track's source. */
  private destination: MediaStreamAudioDestinationNode | null = null;
  /** Analyser read buffer. */
  private samples = new Float32Array(1024);
  /** The track handed out last, so gain changes swap cleanly between raw mic and gain-processed output. */
  private sentTrack: MediaStreamTrack | null = null;
  /** Whether the track is being handed out. */
  private sending = false;
  /** Set by the caller: send now. */
  private wantTransmit = false;
  /** When speech was last above the threshold (seconds). */
  private lastVoiceAt = Number.NEGATIVE_INFINITY;

  /** Whether this browser can capture audio at all. */
  static get supported(): boolean {
    return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia;
  }

  /** The browser's microphone permission without prompting: "granted", "denied", "prompt" or "unknown". */
  static async permission(): Promise<string> {
    try {
      const status = await navigator.permissions.query({ name: "microphone" as PermissionName });
      return status.state;
    } catch {
      return "unknown";
    }
  }

  /** The microphones the browser lists (labels appear once permission is granted). */
  static async devices(): Promise<VoiceInputDevice[]> {
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      return all.filter((device) => device.kind === "audioinput").map((device) => ({ id: device.deviceId, label: device.label }));
    } catch {
      return [];
    }
  }

  /** Mic gain (0-4). */
  get micGain(): number {
    return this.gainValue;
  }

  set micGain(value: number) {
    this.gainValue = Math.max(0, Math.min(4, value));
    if (this.gain)
      this.gain.gain.setTargetAtTime(this.gainValue, this.gain.context.currentTime, 0.02);
    this.applyTransmit();
  }

  /** Whether the processed track is being sent now. */
  get transmitting(): boolean {
    return this.sending;
  }

  /** Ask to send (push-to-talk held, or open mic on): the track is handed out while this and the microphone are on. */
  set transmit(value: boolean) {
    this.wantTransmit = value;
    this.applyTransmit();
  }

  get transmit(): boolean {
    return this.wantTransmit;
  }

  /**
   * Open the microphone (the browser prompts the first time; call from a user gesture). Resolves true when it is
   * live; false when the player refused (state "denied") or there is none ("unavailable").
   */
  async start(deviceId = this.deviceId): Promise<boolean> {
    if (!VoiceCapture.supported) {
      this.state = "unavailable";
      return false;
    }

    const engine = WebAudioEngine.current;
    engine?.unlock();
    const context = engine?.context as unknown as AudioContext | null;
    if (!context) {
      this.state = "unavailable";
      return false;
    }

    this.stop();
    this.deviceId = deviceId;
    this.state = "requesting";
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: deviceId ? { exact: deviceId } : undefined,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
    } catch (error) {
      const name = (error as { name?: string }).name ?? "";
      this.state = name === "NotAllowedError" || name === "SecurityError" ? "denied" : "unavailable";
      Log.info(`Microphone not available: ${name || error}`);
      return false;
    }

    this.stream = stream;
    this.source = context.createMediaStreamSource(stream);
    this.gain = context.createGain();
    this.gain.gain.value = this.gainValue;
    this.analyser = context.createAnalyser();
    this.analyser.fftSize = 1024;
    this.destination = context.createMediaStreamDestination();
    this.source.connect(this.gain);
    this.gain.connect(this.analyser);
    this.gain.connect(this.destination);
    this.state = "active";
    // A device unplugged mid-session ends the track.
    stream.getAudioTracks()[0]?.addEventListener("ended", () => {
      if (this.stream === stream) {
        this.stop();
        this.state = "unavailable";
      }
    });

    this.applyTransmit();
    return true;
  }

  /** Close the microphone (the browser's recording indicator goes away). */
  stop(): void {
    if (this.sending) {
      this.sending = false;
      this.sentTrack = null;
      this.onTrack?.(null);
    }

    for (const track of this.stream?.getTracks() ?? [])
      track.stop();

    this.source?.disconnect();
    this.gain?.disconnect();
    this.analyser?.disconnect();
    this.stream = null;
    this.source = null;
    this.gain = null;
    this.analyser = null;
    this.destination = null;
    this.level = 0;
    this.voiceDetected = false;
    if (this.state === "active" || this.state === "requesting")
      this.state = "off";
  }

  /** Once per frame: meter the input and update {@link voiceDetected}. */
  update(): void {
    const analyser = this.analyser;
    if (!analyser) {
      this.level *= 0.8;
      return;
    }

    if (this.samples.length !== analyser.fftSize)
      this.samples = new Float32Array(analyser.fftSize);

    analyser.getFloatTimeDomainData(this.samples);
    let sum = 0;
    for (let i = 0; i < this.samples.length; i++)
      sum += this.samples[i] * this.samples[i];

    const rms = Math.sqrt(sum / this.samples.length);
    this.level = Math.max(rms, this.level * 0.85);
    const db = rms > 0 ? 20 * Math.log10(rms) : -120;
    const now = analyser.context.currentTime;
    if (db > this.threshold)
      this.lastVoiceAt = now;

    this.voiceDetected = now - this.lastVoiceAt < this.hangover;
  }

  /**
   * The outbound track: uses the raw microphone track directly at unity gain (skipping Chromium's
   * MediaStreamAudioDestinationNode resampling hop and preserving hardware echo cancellation), and switches to
   * the gain-processed track only when the user adjusts mic gain away from 1.
   */
  private outboundTrack(): MediaStreamTrack | null {
    if (Math.abs(this.gainValue - 1) < 0.001)
      return this.stream?.getAudioTracks()[0] ?? this.destination?.stream.getAudioTracks()[0] ?? null;

    return this.destination?.stream.getAudioTracks()[0] ?? this.stream?.getAudioTracks()[0] ?? null;
  }

  /** Hand the track out or take it back to match {@link transmit} and the microphone's state. */
  private applyTransmit(): void {
    const send = this.wantTransmit && this.state === "active" && !!(this.stream || this.destination);
    const nextTrack = send ? this.outboundTrack() : null;
    if (send === this.sending && nextTrack === this.sentTrack)
      return;

    this.sending = send;
    this.sentTrack = nextTrack;
    this.onTrack?.(nextTrack);
  }
}
