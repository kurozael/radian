// The slice of the Web Audio and media element APIs the audio backend uses, typed structurally so the backend compiles
// without the DOM library (the engine's node build includes it) and tests can pass a fake context.

/** An automatable parameter (`AudioParam`). */
export interface AudioParamLike {
  /** Current value; setting it cancels nothing, it jumps. */
  value: number;
  /** Approach `target` exponentially from `startTime`. */
  setTargetAtTime(target: number, startTime: number, timeConstant: number): unknown;
  /** Jump to `value` at `startTime`. */
  setValueAtTime(value: number, startTime: number): unknown;
  /** Ramp linearly to `value`, arriving at `endTime`. */
  linearRampToValueAtTime(value: number, endTime: number): unknown;
  /** Drop automation scheduled at or after `startTime`. */
  cancelScheduledValues(startTime: number): unknown;
  /** Cancel future automation and hold the current computed value at `cancelTime` (optional in older browsers/fakes). */
  cancelAndHoldAtTime?(cancelTime: number): unknown;
}

/** A graph node (`AudioNode`). */
export interface AudioNodeLike {
  /** Feed this node's output into `destination`. */
  connect(destination: AudioNodeLike, output?: number, input?: number): unknown;
  /** Disconnect every output. */
  disconnect(): void;
}

/** A gain stage (`GainNode`). */
export interface GainNodeLike extends AudioNodeLike {
  /** The gain. */
  readonly gain: AudioParamLike;
}

/** A spatializer (`PannerNode`). */
export interface PannerNodeLike extends AudioNodeLike {
  /** "HRTF" or "equalpower". */
  panningModel: string;
  /** "linear", "inverse" or "exponential". */
  distanceModel: string;
  /** Distance where attenuation starts. */
  refDistance: number;
  /** Distance where linear attenuation ends. */
  maxDistance: number;
  /** How quickly the built-in attenuation falls; the backend sets 0 and applies the engine's curve itself. */
  rolloffFactor: number;
  /** Source position X (missing in old Safari, which has `setPosition`). */
  readonly positionX?: AudioParamLike;
  /** Source position Y. */
  readonly positionY?: AudioParamLike;
  /** Source position Z. */
  readonly positionZ?: AudioParamLike;
  /** Legacy position setter. */
  setPosition?(x: number, y: number, z: number): void;
}

/** Decoded audio (`AudioBuffer`). */
export interface AudioBufferLike {
  /** Length in seconds. */
  readonly duration: number;
  /** Sample rate (the context's, after decoding). */
  readonly sampleRate: number;
  /** Channel count. */
  readonly numberOfChannels: number;
}

/** A one-shot player of a decoded buffer (`AudioBufferSourceNode`). */
export interface AudioBufferSourceNodeLike extends AudioNodeLike {
  /** The audio to play. */
  buffer: AudioBufferLike | null;
  /** Loop between {@link loopStart} and {@link loopEnd}. */
  loop: boolean;
  /** Loop start in seconds. */
  loopStart: number;
  /** Loop end in seconds (0 is the end). */
  loopEnd: number;
  /** Playback speed and pitch. */
  readonly playbackRate: AudioParamLike;
  /** Called once playback stops. */
  onended: (() => void) | null;
  /** Start at context time `when`, `offset` seconds into the buffer. */
  start(when?: number, offset?: number): void;
  /** Stop at context time `when`. */
  stop(when?: number): void;
}

/** A level probe (`AnalyserNode`). */
export interface AnalyserNodeLike extends AudioNodeLike {
  /** Samples per read. */
  fftSize: number;
  /** Copy the latest samples. */
  getFloatTimeDomainData(array: Float32Array): void;
}

/** A media element (`HTMLAudioElement`) streamed into the graph. */
export interface MediaElementLike {
  /** Source URL. */
  src: string;
  /** Loop at the end. */
  loop: boolean;
  /** Preload hint. */
  preload: string;
  /** Playback position in seconds. */
  currentTime: number;
  /** Length in seconds (NaN until known). */
  readonly duration: number;
  /** Playback speed. */
  playbackRate: number;
  /** False lets {@link playbackRate} change pitch, like the engine. */
  preservesPitch?: boolean;
  /** Start or resume. */
  play(): Promise<void> | void;
  /** Pause. */
  pause(): void;
  /** Reset (after clearing the source, frees the download). */
  load(): void;
  /** Remove an attribute (`src`). */
  removeAttribute(name: string): void;
  /** Listen for `ended` and friends. */
  addEventListener(type: string, listener: () => void): void;
}

/** An audio context (`AudioContext`). */
export interface AudioContextLike {
  /** Seconds of audio clock. */
  readonly currentTime: number;
  /** Output sample rate. */
  readonly sampleRate: number;
  /** "suspended", "running", "closed" (or "interrupted"). */
  readonly state: string;
  /** The speakers. */
  readonly destination: AudioNodeLike;
  /** Make a gain stage. */
  createGain(): GainNodeLike;
  /** Make a spatializer. */
  createPanner(): PannerNodeLike;
  /** Make a buffer player. */
  createBufferSource(): AudioBufferSourceNodeLike;
  /** Route a media element through the graph. */
  createMediaElementSource(element: MediaElementLike): AudioNodeLike;
  /** Make a level probe. */
  createAnalyser(): AnalyserNodeLike;
  /** Split channels. */
  createChannelSplitter(outputs?: number): AudioNodeLike;
  /** Decode a compressed or WAV file. */
  decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike>;
  /** Start the clock (needs a user gesture in browsers). */
  resume(): Promise<void>;
  /** Stop the clock. */
  suspend(): Promise<void>;
}

/** Key-value persistence (`localStorage`). */
export interface StorageLike {
  /** Read a value. */
  getItem(key: string): string | null;
  /** Write a value. */
  setItem(key: string, value: string): void;
}
