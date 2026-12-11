import { Application } from "../core/game.ts";
import { Log } from "../core/log.ts";
import { RealTime } from "../core/time.ts";
import { SoundEvent } from "../resources/assets.ts";
import { ResourceLibrary } from "../resources/resource-library.ts";
import { airAbsorption, distanceAttenuation, spatialBlend } from "./attenuation.ts";
import { AudioPreferences, Mixer } from "./mixer.ts";
import { soundEventData } from "./sound-event.ts";
import { readWavInfo, SoundFile } from "./sound-file.ts";
import { SoundHandle } from "./sound-handle.ts";
import { SoundIndex } from "./sound-index.ts";
import { ListenerState, Sound, type AudioBackend } from "./sound.ts";
import type {
  AnalyserNodeLike,
  AudioBufferLike,
  AudioBufferSourceNodeLike,
  AudioContextLike,
  AudioNodeLike,
  AudioParamLike,
  GainNodeLike,
  MediaElementLike,
  PannerNodeLike,
  StorageLike,
} from "./web-audio-types.ts";

/** Where the player's volume preferences are saved. */
const PREFERENCES_KEY = "engine.audio.preferences";

/** Time constant for gain changes, in seconds: fast enough to follow fades, slow enough not to click. */
const GAIN_SMOOTHING = 0.012;

/** Time constant for panner moves. */
const POSITION_SMOOTHING = 0.02;

/** Seconds a stopped or paused voice ramps down before its source stops (avoids clicks). */
const STOP_RAMP = 0.015;

/** Node chains kept for reuse. */
const CHAIN_POOL_LIMIT = 96;

/** Media elements kept for reuse. */
const MEDIA_POOL_LIMIT = 4;

/** Smallest parameter change worth scheduling. */
const EPSILON = 1e-4;

/** Silent updates (about 0.1 s at 60 fps) before a voice leaves its panner. */
const SILENT_UPDATES_BEFORE_IDLE = 6;

/** Samples read per meter update. */
const METER_SAMPLES = 256;

/** One-shots waiting for a suspended context are dropped once they are older than this, in seconds. */
const STALE_ONESHOT_SECONDS = 0.5;

/** Events that unlock audio in browsers (autoplay policy). */
const UNLOCK_EVENTS = ["pointerdown", "mousedown", "keydown", "touchend"] as const;

/** Master soft-limiter threshold in dBFS, catching summed combat peaks before 0 dBFS clipping. */
const LIMITER_THRESHOLD_DB = -2;

/** Master soft-limiter knee width in dB for transparent onset. */
const LIMITER_KNEE_DB = 4;

/** Master soft-limiter compression ratio above threshold. */
const LIMITER_RATIO = 12;

/** Master soft-limiter attack time in seconds. */
const LIMITER_ATTACK_SECONDS = 0.003;

/** Master soft-limiter release time in seconds. */
const LIMITER_RELEASE_SECONDS = 0.12;

/** Minimal structural shape of `DynamicsCompressorNode` for the master soft-limiter. */
interface DynamicsCompressorNodeLike extends AudioNodeLike {
  readonly threshold: AudioParamLike;
  readonly knee: AudioParamLike;
  readonly ratio: AudioParamLike;
  readonly attack: AudioParamLike;
  readonly release: AudioParamLike;
}

/** Optional compressor factory present on real Web Audio contexts (absent on minimal test mocks). */
interface AudioContextWithCompressor extends AudioContextLike {
  createDynamicsCompressor?: () => DynamicsCompressorNodeLike;
}

/** The pooled nodes one voice plays through: gain, then a dry path and a spatialized (panner) path into its mixer bus. */
interface Chain {
  /** The voice's volume, fades and attenuation. */
  readonly gain: GainNodeLike;
  /** Unspatialized share (1 - spatial blend). */
  readonly dry: GainNodeLike;
  /** Spatialized share, after the panner. */
  readonly wet: GainNodeLike;
  /** The spatializer. */
  readonly panner: PannerNodeLike;
  /** Whether gain feeds the panner (only once the voice is positional). */
  spatial: boolean;
  /** The bus the dry and wet paths feed, or null. */
  bus: Bus | null;
}

/** A pooled media element and its graph node, for streamed files. */
interface MediaSlot {
  /** The element. */
  readonly element: MediaElementLike;
  /** Its source node (an element can only ever have one). */
  readonly node: AudioNodeLike;
  /** What to do when it ends; set per voice. */
  onEnded: (() => void) | null;
}

/** One mixer's gain stages: its own voices pass {@link input} (mute and solo), then {@link output} (volume) with its children. */
interface Bus {
  /** The mixer. */
  readonly mixer: Mixer;
  /** Gate for the mixer's own voices. */
  readonly input: GainNodeLike;
  /** The mixer's volume, applied to its voices and its children's output. */
  readonly output: GainNodeLike;
  /** Last input gain set. */
  lastInput: number;
  /** Last output gain set. */
  lastOutput: number;
  /** Channel splitter feeding the meters, when metering. */
  splitter: AudioNodeLike | null;
  /** Left channel meter. */
  left: AnalyserNodeLike | null;
  /** Right channel meter. */
  right: AnalyserNodeLike | null;
}

/** The backend's state for one handle. */
class Voice {
  /** Pooled nodes, once started. */
  chain: Chain | null = null;

  /** The playing buffer source, if any. */
  source: AudioBufferSourceNodeLike | null = null;

  /** The streaming element, if any. */
  media: MediaSlot | null = null;

  /** Playing (has nodes). */
  started = false;

  /** Released by the handle; nodes return to the pool when the source has stopped. */
  released = false;

  /** Paused by the handle. */
  paused = false;

  /** File position in seconds at {@link clock}. */
  position = 0;

  /** Context time {@link position} was measured at. */
  clock = 0;

  /** Playback rate since {@link clock}. */
  rate = 1;

  /** A seek requested before the voice started, or -1. */
  pendingSeek = -1;

  /** Last gain scheduled. */
  lastGain = -1;

  /** Last dry gain scheduled. */
  lastDry = -1;

  /** Last wet gain scheduled. */
  lastWet = -1;

  /** Last panner X scheduled. */
  lastX = Number.NaN;

  /** Last panner Y scheduled. */
  lastY = Number.NaN;

  /** Last panner Z scheduled. */
  lastZ = Number.NaN;

  /** Consecutive updates with no gain. */
  silentUpdates = 0;

  /** A voice for `handle`. */
  constructor(readonly handle: SoundHandle) {}
}

/** Counters for the dev page and tests: how many graph nodes exist and how voices fared. */
export interface WebAudioStats {
  /** Voices with nodes right now. */
  voices: number;
  /** Buffer sources created. */
  sourcesCreated: number;
  /** Buffer sources that have ended (and were disconnected). */
  sourcesEnded: number;
  /** Node chains created (four nodes each). */
  chainsCreated: number;
  /** Node chains waiting in the pool. */
  chainsPooled: number;
  /** Media elements created for streams. */
  mediaCreated: number;
  /** Files decoded. */
  buffersDecoded: number;
  /** Files that failed to load or decode. */
  buffersFailed: number;
  /** One-shots dropped because audio was locked (no user gesture yet) or suspended. */
  droppedLocked: number;
  /** Voices silenced by a mixer's voice limit this frame. */
  limited: number;
}

/** Options for {@link WebAudioEngine.install}. */
export interface WebAudioOptions {
  /** Make the audio context (default: the browser's `AudioContext`). */
  createContext?: () => AudioContextLike;
  /** Make a media element for streams (default: `new Audio()`). */
  createMediaElement?: () => MediaElementLike;
  /** Where preferences persist (default: `localStorage`, when available). */
  storage?: StorageLike | null;
  /** Spatialize with HRTF (default) rather than equal-power panning. */
  hrtf?: boolean;
  /** AudioContext latency hint (default "balanced" to avoid WebGPU/GC render-quantum underrun crackling). */
  latencyHint?: "balanced" | "interactive" | "playback" | number;
  /** Listen for the first user gesture and unlock audio then (default true). */
  autoUnlock?: boolean;
  /** Keep mixing from a timer when no scene ticks (default true). */
  fallbackTimer?: boolean;
  /** Load every sound event's JSON at startup so plays start without a fetch (default true). */
  preloadEvents?: boolean;
  /** Decode the files of UI events at startup (default true), so the first hover or click sounds at once. */
  preloadUi?: boolean;
  /** Only preload UI files up to this many bytes (default 256 KB); bigger ones decode on first play. */
  preloadUiMaxBytes?: number;
}

/** The global constructors the defaults use, looked up without the DOM library. */
type BrowserGlobals = {
  AudioContext?: new (options?: { latencyHint?: string | number }) => AudioContextLike;
  webkitAudioContext?: new () => AudioContextLike;
  Audio?: new () => MediaElementLike;
  localStorage?: StorageLike;
  navigator?: { userActivation?: { hasBeenActive?: boolean } };
  addEventListener?: (type: string, listener: () => void, options?: { capture?: boolean }) => void;
  removeEventListener?: (type: string, listener: () => void, options?: { capture?: boolean }) => void;
  setInterval?: (callback: () => void, ms: number) => unknown;
  clearInterval?: (id: unknown) => void;
};

/**
 * The browser audio backend: mixes {@link SoundHandle}s through a Web Audio graph that mirrors the {@link Mixer} tree
 * (a mute/solo gate and a volume gain per mixer, then the master preference), spatializes positional sounds with a
 * panner relative to the listener, and applies the engine's falloff curve, air absorption and voice limits itself, so a sound
 * at a given distance is as loud as in the engine. Short files decode into buffers (cached per file); long compressed files
 * (music) stream through pooled media elements. Node chains are pooled and the per-frame update allocates nothing.
 *
 * Browsers only allow audio after a user gesture: until then the context does not exist, one-shot sounds are dropped
 * (as if they had already played) and looping ones (music, ambience) wait and start on unlock.
 */
export class WebAudioEngine implements AudioBackend {
  /** The installed engine, if any. */
  static current: WebAudioEngine | null = null;

  /** Counters; see {@link WebAudioStats}. */
  readonly stats: WebAudioStats = {
    voices: 0,
    sourcesCreated: 0,
    sourcesEnded: 0,
    chainsCreated: 0,
    chainsPooled: 0,
    mediaCreated: 0,
    buffersDecoded: 0,
    buffersFailed: 0,
    droppedLocked: 0,
    limited: 0,
  };

  /** Read mixer output levels each update (creates analysers; for tools). */
  metering = false;

  /** The audio context, once unlocked. */
  context: AudioContextLike | null = null;

  /** Spatialize with HRTF rather than equal-power panning. */
  readonly hrtf: boolean;

  /** Options as given. */
  private readonly options: WebAudioOptions;

  /** Final gain (master volume preference) into the soft-limiter or speakers. */
  private output: GainNodeLike | null = null;

  /** Transparent master soft-limiter between {@link output} and `context.destination`, when supported. */
  private limiter: DynamicsCompressorNodeLike | null = null;

  /** Buses by mixer. */
  private readonly buses = new Map<Mixer, Bus>();

  /** Buses in tree order. */
  private readonly busList: Bus[] = [];

  /** {@link Mixer.version} the buses were built for. */
  private mixerVersion = -1;

  /** Pooled node chains. */
  private readonly chains: Chain[] = [];

  /** Pooled media elements. */
  private readonly mediaPool: MediaSlot[] = [];

  /** Looping voices waiting for the context to run. */
  private readonly waiting: Voice[] = [];

  /** Resolvers waiting for the context to exist. */
  private readonly contextWaiters: Array<(context: AudioContextLike) => void> = [];

  /** The listener for the current update. */
  private listener: ListenerState = Sound.listenerState;

  /** Real time of the current update. */
  private now = 0;

  /** Real time of the last update. */
  private lastUpdate = Number.NEGATIVE_INFINITY;

  /** Real time the context was created; one-shots played before that are dropped, not played late. */
  private unlockedAt = Number.POSITIVE_INFINITY;

  /** Master gain last scheduled. */
  private lastMaster = Number.NaN;

  /** Startup work (index, mixer config, preloads) has run. */
  private startedUp = false;

  /** Preferences as last saved: master, music, game, voip. */
  private readonly savedPreferences = [Number.NaN, Number.NaN, Number.NaN, Number.NaN];

  /** Where preferences persist. */
  private readonly storage: StorageLike | null;

  /** Scratch buffer for meter reads. */
  private meterScratch: Float32Array | null = null;

  /** The gesture listener, while waiting for one. */
  private unlockListener: (() => void) | null = null;

  /** The fallback timer id. */
  private timer: unknown = null;

  /** Files already reported as failing. */
  private readonly reportedFailures = new Set<string>();

  /** Outside nodes fed into a mixer's bus (voice chat playback), reconnected whenever the buses are rebuilt. */
  private readonly mixerInputs: Array<{ node: AudioNodeLike; mixer: () => Mixer | null }> = [];

  /** Make the backend (prefer {@link install}). */
  constructor(options: WebAudioOptions = {}) {
    const g = globalThis as BrowserGlobals;
    this.options = options;
    this.hrtf = options.hrtf ?? true;
    this.storage = options.storage === undefined ? safeStorage(g) : options.storage;
    this.loadPreferences();

    if (options.autoUnlock ?? true) {
      if (g.navigator?.userActivation?.hasBeenActive)
        this.unlock();
      else
        this.listenForGesture(g);
    }

    if ((options.fallbackTimer ?? true) && g.setInterval) {
      this.timer = g.setInterval(() => {
        if (RealTime.now - this.lastUpdate > 0.1)
          this.update(Sound.listenerState);
      }, 100);
      (this.timer as { unref?: () => void } | null)?.unref?.();
    }
  }

  /**
   * Make this the engine's audio (`Sound.backend`). Returns null on the dedicated server or when the browser has no Web
   * Audio. Safe to call more than once: the first engine stays installed.
   */
  static install(options: WebAudioOptions = {}): WebAudioEngine | null {
    if (WebAudioEngine.current)
      return WebAudioEngine.current;

    const g = globalThis as BrowserGlobals;
    if (Application.isDedicatedServer || (!options.createContext && !g.AudioContext && !g.webkitAudioContext))
      return null;

    const engine = new WebAudioEngine(options);
    WebAudioEngine.current = engine;
    Sound.backend = engine;
    return engine;
  }

  /** "locked" before the first gesture, else the context's state ("running", "suspended"...). */
  get state(): string {
    return this.context ? this.context.state : "locked";
  }

  /** Every mixer bus in tree order (for meters and tools). */
  get mixers(): readonly Mixer[] {
    return this.busList.map((b) => b.mixer);
  }

  /** Create (or resume) the audio context. Call from a user gesture; the engine does this itself on the first one. */
  unlock(): void {
    if (!this.context) {
      const g = globalThis as BrowserGlobals;
      const create = this.options.createContext ?? (() => {
        const Context = g.AudioContext ?? g.webkitAudioContext;
        if (!Context)
          throw new Error("Web Audio is not available");

        return new Context({ latencyHint: this.options.latencyHint ?? "balanced" });
      });

      try {
        this.context = create();
      } catch (error) {
        Log.warning("Audio could not start", error);
        return;
      }

      this.unlockedAt = RealTime.now;
      this.output = this.context.createGain();
      const createCompressor = (this.context as AudioContextWithCompressor).createDynamicsCompressor;
      if (typeof createCompressor === "function") {
        const limiter = createCompressor.call(this.context);
        limiter.threshold.value = LIMITER_THRESHOLD_DB;
        limiter.knee.value = LIMITER_KNEE_DB;
        limiter.ratio.value = LIMITER_RATIO;
        limiter.attack.value = LIMITER_ATTACK_SECONDS;
        limiter.release.value = LIMITER_RELEASE_SECONDS;
        this.limiter = limiter;
        this.output.connect(limiter);
        limiter.connect(this.context.destination);
      } else {
        this.limiter = null;
        this.output.connect(this.context.destination);
      }

      this.rebuildBuses();
      for (const resolve of this.contextWaiters.splice(0))
        resolve(this.context);
    }

    if (this.context.state !== "running")
      void this.context.resume().then(() => this.flushWaiting(), () => undefined);
    else
      this.flushWaiting();
  }

  /**
   * Feed `node` (made on {@link context}) into the bus of the mixer `mixer` returns, Master when it returns null: its
   * sound then follows that mixer's volume, mute and the player's preference for it, as voice chat follows the Voice
   * mixer. The connection survives the mixer tree being reloaded. Returns the call that detaches it.
   */
  attachToMixer(node: AudioNodeLike, mixer: () => Mixer | null): () => void {
    const input = { node, mixer };
    this.mixerInputs.push(input);
    this.connectInput(input);
    return () => {
      const index = this.mixerInputs.indexOf(input);
      if (index >= 0)
        this.mixerInputs.splice(index, 1);

      node.disconnect();
    };
  }

  /** Connect one attached node to its mixer's bus (no-op before the context exists). */
  private connectInput(input: { node: AudioNodeLike; mixer: () => Mixer | null }): void {
    if (!this.context)
      return;

    this.syncBuses();
    const bus = this.buses.get(input.mixer() ?? Mixer.master) ?? this.busList[0];
    input.node.disconnect();
    if (bus)
      input.node.connect(bus.input);
  }

  /** Pause all audio output (the context clock stops). */
  suspend(): Promise<void> {
    return this.context ? this.context.suspend() : Promise.resolve();
  }

  /** Resume audio output after {@link suspend}. */
  resume(): Promise<void> {
    if (!this.context)
      return Promise.resolve();

    return this.context.resume().then(() => this.flushWaiting());
  }

  /** Remove the engine: stop everything, drop listeners and timers, and clear `Sound.backend`. */
  dispose(): void {
    SoundHandle._shutdown();
    const g = globalThis as BrowserGlobals;
    if (this.unlockListener)
      for (const type of UNLOCK_EVENTS)
        g.removeEventListener?.(type, this.unlockListener, { capture: true });

    if (this.timer !== null)
      g.clearInterval?.(this.timer);

    this.timer = null;
    this.unlockListener = null;
    if (WebAudioEngine.current === this)
      WebAudioEngine.current = null;

    if (Sound.backend === this)
      Sound.backend = null;
  }

  /** Begin playing a handle: load its file, then start a voice. */
  start(handle: SoundHandle): void {
    this.startup();
    const file = handle._file;
    if (!file || !handle.isValid)
      return;

    const voice = new Voice(handle);
    handle._voice = voice;
    if (this.isReady(file)) {
      this.begin(voice);
      return;
    }

    this.prepare(file).then(() => this.begin(voice), () => {
      handle.finished = true;
    });
  }

  /** Free a handle's voice: ramp it down, stop it and return its nodes to the pool. */
  release(handle: SoundHandle): void {
    const voice = handle._voice as Voice | null;
    if (!voice || voice.released)
      return;

    voice.released = true;
    const waiting = this.waiting.indexOf(voice);
    if (waiting >= 0)
      this.waiting.splice(waiting, 1);

    const ctx = this.context;
    if (voice.source && ctx && !voice.paused) {
      const t = ctx.currentTime;
      const gain = voice.chain!.gain.gain;
      anchorParam(gain, t, voice.lastGain < 0 ? 0 : voice.lastGain);
      gain.linearRampToValueAtTime(0, t + STOP_RAMP);
      voice.source.stop(t + STOP_RAMP);
      return;
    }

    if (voice.source) {
      voice.source.stop();
      return;
    }

    this.recycle(voice);
  }

  /** Playback position of a handle in seconds. */
  getTime(handle: SoundHandle): number {
    const voice = handle._voice as Voice | null;
    if (!voice || !voice.started)
      return voice && voice.pendingSeek >= 0 ? voice.pendingSeek : 0;

    if (voice.media)
      return voice.media.element.currentTime;

    return this.wrap(handle._file!, this.positionOf(voice));
  }

  /** Seek a handle to `seconds`. */
  setTime(handle: SoundHandle, seconds: number): void {
    const voice = handle._voice as Voice | null;
    if (!voice)
      return;

    const time = Math.max(0, seconds);
    if (!voice.started) {
      voice.pendingSeek = time;
      return;
    }

    if (voice.media) {
      voice.media.element.currentTime = time;
      return;
    }

    voice.position = time;
    voice.clock = this.context?.currentTime ?? 0;
    if (!voice.paused)
      this.startSource(voice, time, 0);
  }

  /** Load and decode a file ahead of its first play. */
  preload(file: SoundFile): void {
    this.startup();
    void file.ready.then(() => {
      if (!file.stream || !ResourceLibrary.provider?.url)
        void this.decode(file);
    });
  }

  /** Mix one frame: dispose finished handles, then push every voice's gain, panning and pitch into the graph. */
  update(listener: ListenerState): void {
    this.startup();
    this.savePreferences();
    this.now = RealTime.now;
    this.lastUpdate = this.now;
    this.listener = listener;

    const handles = SoundHandle._active;
    for (let i = 0; i < handles.length; i++)
      handles[i]._preTick(this.now);

    SoundHandle._compact();
    const ctx = this.context;
    if (!ctx || !this.output)
      return;

    this.syncBuses();
    const t = ctx.currentTime;
    const anySolo = Mixer.anySolo(Mixer.master);
    for (let i = 0; i < this.busList.length; i++) {
      const bus = this.busList[i];
      const mixer = bus.mixer;
      mixer._rank = 0;
      mixer.meter.current.voiceCount = 0;
      bus.lastInput = setParam(bus.input.gain, mixer.shouldMixVoices(anySolo) ? 1 : 0, bus.lastInput, t, false);
      bus.lastOutput = setParam(bus.output.gain, mixer.outputVolume, bus.lastOutput, t, false);
    }

    this.lastMaster = setParam(this.output.gain, AudioPreferences.masterVolume, this.lastMaster, t, false);

    let voices = 0;
    this.stats.limited = 0;
    for (let i = handles.length - 1; i >= 0; i--) {
      const voice = handles[i]._voice as Voice | null;
      if (voice && voice.started && !voice.released) {
        this.applyVoice(voice, false);
        voices++;
      }
    }

    this.stats.voices = voices;
    if (this.metering)
      this.readMeters();
  }

  /** Whether a file can start a voice right now. */
  private isReady(file: SoundFile): boolean {
    if (!file.isLoaded)
      return false;

    return file.stream && !!ResourceLibrary.provider?.url ? true : file._data !== null || file._failed;
  }

  /** Load a file's metadata and, unless it streams, decode it. */
  private async prepare(file: SoundFile): Promise<void> {
    await file.ready;
    if (file.stream && ResourceLibrary.provider?.url)
      return;

    await this.decode(file);
  }

  /** Fetch and decode a file once (waiting for the context to exist). */
  private decode(file: SoundFile): Promise<unknown> {
    file._decoding ??= (async () => {
      const provider = ResourceLibrary.provider;
      if (!provider)
        throw new Error("no asset provider");

      const bytes = await provider.readBinary(file.path);
      file.applyWavInfo(readWavInfo(bytes));
      const ctx = await this.contextReady();
      const buffer = await ctx.decodeAudioData(bytes);
      file._data = buffer;
      file.duration = buffer.duration;
      this.stats.buffersDecoded++;
    })().catch((error: unknown) => {
      file._failed = true;
      this.stats.buffersFailed++;
      if (!this.reportedFailures.has(file.path)) {
        this.reportedFailures.add(file.path);
        Log.warning(`Sound file ${file.path} could not be decoded: ${error instanceof Error ? error.message : error}`);
      }
    });

    return file._decoding;
  }

  /** The context, once it exists. */
  private contextReady(): Promise<AudioContextLike> {
    if (this.context)
      return Promise.resolve(this.context);

    return new Promise((resolve) => this.contextWaiters.push(resolve));
  }

  /** Start a voice whose file is ready, or park it until audio runs. */
  private begin(voice: Voice): void {
    const handle = voice.handle;
    const file = handle._file;
    if (!file || !handle.isValid || handle.finished || voice.released || voice.started)
      return;

    if (file._failed) {
      handle.finished = true;
      return;
    }

    // A one-shot played while audio was still locked would be stale by now: drop it as if it had played.
    const ctx = this.context;
    if (!file.loop && (!ctx || handle._createdTime < this.unlockedAt)) {
      this.stats.droppedLocked++;
      handle.finished = true;
      return;
    }

    if (!ctx || ctx.state !== "running") {
      if (!this.waiting.includes(voice))
        this.waiting.push(voice);

      return;
    }

    this.syncBuses();
    voice.chain = this.acquireChain();
    voice.started = true;
    voice.rate = clampRate(handle.pitch);
    const offset = voice.pendingSeek >= 0 ? voice.pendingSeek : Math.max(0, -handle._delay);
    voice.pendingSeek = -1;
    if (file.stream && ResourceLibrary.provider?.url && !file._data)
      this.startMedia(voice, offset);
    else
      this.startSource(voice, offset, Math.max(0, handle._delay));

    this.now = RealTime.now;
    this.applyVoice(voice, true);
  }

  /** Start (or restart) a voice's buffer source at `offset` seconds, `delay` seconds from now. */
  private startSource(voice: Voice, offset: number, delay: number): void {
    const ctx = this.context!;
    const file = voice.handle._file!;
    const buffer = file._data as AudioBufferLike | null;
    if (!buffer) {
      voice.handle.finished = true;
      return;
    }

    const previous = voice.source;
    const source = ctx.createBufferSource();
    this.stats.sourcesCreated++;
    source.buffer = buffer;
    source.loop = file.loop;
    if (file.loop) {
      source.loopStart = file.loopStart;
      source.loopEnd = file.loopEnd;
    }

    source.playbackRate.value = voice.rate;
    source.onended = () => this.sourceEnded(voice, source);
    source.connect(voice.chain!.gain);
    const when = ctx.currentTime + delay;
    voice.source = source;
    voice.position = Math.min(offset, buffer.duration);
    voice.clock = when;
    source.start(when, voice.position);
    previous?.stop();
  }

  /** A buffer source stopped: finish the handle if it ran out, or return the nodes once released. */
  private sourceEnded(voice: Voice, source: AudioBufferSourceNodeLike): void {
    this.stats.sourcesEnded++;
    source.onended = null;
    source.disconnect();
    if (voice.source !== source)
      return;

    voice.source = null;
    if (voice.released) {
      this.recycle(voice);
      return;
    }

    if (!voice.paused && !voice.handle._file?.loop)
      voice.handle.finished = true;
  }

  /** Start a streamed voice on a pooled media element. */
  private startMedia(voice: Voice, offset: number): void {
    const slot = this.acquireMedia();
    const element = slot.element;
    const file = voice.handle._file!;
    voice.media = slot;
    element.loop = file.loop;
    element.preservesPitch = false;
    element.playbackRate = clampMediaRate(voice.rate);
    element.src = ResourceLibrary.provider!.url!(file.path);
    if (offset > 0)
      element.currentTime = offset;

    slot.onEnded = () => {
      if (voice.media === slot && !element.loop && !voice.released)
        voice.handle.finished = true;
    };

    slot.node.connect(voice.chain!.gain);
    this.playMedia(voice, element);
  }

  /** Play an element, finishing the handle if the browser refuses. */
  private playMedia(voice: Voice, element: MediaElementLike): void {
    const played = element.play();
    if (played && typeof (played as Promise<void>).catch === "function") {
      (played as Promise<void>).catch((error: unknown) => {
        if (voice.media && voice.media.element === element && !voice.released && !voice.paused) {
          Log.warning(`Streaming ${voice.handle.name} failed: ${error instanceof Error ? error.message : error}`);
          voice.handle.finished = true;
        }
      });
    }
  }

  /** Hold a voice in place (engine paused handles neither play nor advance). */
  private pauseVoice(voice: Voice): void {
    if (voice.media) {
      voice.paused = true;
      voice.media.element.pause();
      return;
    }

    voice.position = this.positionOf(voice);
    voice.clock = this.context!.currentTime;
    voice.paused = true;
    const source = voice.source;
    if (source) {
      const t = this.context!.currentTime;
      const gain = voice.chain!.gain.gain;
      anchorParam(gain, t, voice.lastGain < 0 ? 0 : voice.lastGain);
      gain.linearRampToValueAtTime(0, t + STOP_RAMP);
      voice.lastGain = 0;
      source.stop(t + STOP_RAMP);
    }
  }

  /** Continue a paused voice from where it stopped. */
  private resumeVoice(voice: Voice): void {
    voice.paused = false;
    if (voice.media) {
      this.playMedia(voice, voice.media.element);
      return;
    }

    voice.clock = this.context!.currentTime;
    this.startSource(voice, this.wrap(voice.handle._file!, voice.position), 0);
  }

  /** Push one voice's state into its nodes (`immediate` jumps instead of smoothing, for a fresh voice). */
  private applyVoice(voice: Voice, immediate: boolean): void {
    const ctx = this.context!;
    const handle = voice.handle;
    const chain = voice.chain!;
    if (handle.paused) {
      if (!voice.paused)
        this.pauseVoice(voice);

      return;
    }

    if (voice.paused)
      this.resumeVoice(voice);

    const t = ctx.currentTime;
    const mixer = handle.targetMixer ?? Mixer.default ?? Mixer.master;
    const bus = this.buses.get(mixer) ?? this.buses.get(Mixer.default) ?? this.busList[0];
    if (chain.bus !== bus && bus) {
      if (chain.bus) {
        chain.dry.disconnect();
        chain.wet.disconnect();
      }

      chain.dry.connect(bus.input);
      chain.wet.connect(bus.input);
      chain.bus = bus;
    }

    // Positional sounds from a scene the listener is not in are not heard and take no voice slot (engine mixes per listener).
    const l = this.listener;
    const local = handle.listenLocal || handle._scene === null;
    const heard = local || handle._scene === l.scene;
    let limited = false;
    if (heard) {
      limited = mixer._rank++ >= mixer.maxVoices;
      if (limited)
        this.stats.limited++;
      else
        mixer.meter.current.voiceCount++;
    }

    let gain = limited || !heard ? 0 : handle.volume * handle._fadeVolume(this.now);
    let wet = 0;
    const dx = handle._x - l.x, dy = handle._y - l.y, dz = handle._z - l.z;
    const distance = local ? 0 : Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (!local) {
      if (handle.distanceAttenuation)
        gain *= distanceAttenuation(distance, handle.distance, handle.falloff);

      if (handle.airAbsorption)
        gain *= airAbsorption(distance);

      wet = spatialBlend(handle.spacialBlend, mixer.spatializing, distance);
    }

    if (!(gain > 0))
      gain = 0;

    // A voice that has been silent a while (out of range, over the voice limit, unheard) leaves the panner, so the audio
    // thread does not spatialize sounds nobody hears; engine skips such voices in its mix the same way.
    voice.silentUpdates = gain > 0 ? 0 : voice.silentUpdates + 1;
    if (wet > 0 && voice.silentUpdates < SILENT_UPDATES_BEFORE_IDLE) {
      // Into listener space (engine axes: +X forward, +Y left, +Z up) by the inverse listener rotation.
      const qx = -l.qx, qy = -l.qy, qz = -l.qz, qw = l.qw;
      const tx = 2 * (qy * dz - qz * dy);
      const ty = 2 * (qz * dx - qx * dz);
      const tz = 2 * (qx * dy - qy * dx);
      let forward = dx + qw * tx + (qy * tz - qz * ty);
      let left = dy + qw * ty + (qz * tx - qx * tz);
      let up = dz + qw * tz + (qx * ty - qy * tx);
      if (distance <= 0.1) {
        forward = 0.1;
        left = 0;
        up = 0;
      }

      const connecting = !chain.spatial;
      if (connecting) {
        chain.gain.connect(chain.panner);
        chain.spatial = true;
      }

      // Web Audio's listener faces -Z with +Y up and +X to the right.
      this.setPosition(voice, chain.panner, -left, up, -forward, t, immediate || connecting || voice.lastWet <= 0);
    } else if (chain.spatial && voice.silentUpdates >= SILENT_UPDATES_BEFORE_IDLE) {
      chain.gain.disconnect();
      chain.gain.connect(chain.dry);
      chain.spatial = false;
    }

    voice.lastGain = setParam(chain.gain.gain, gain, voice.lastGain, t, immediate);
    voice.lastDry = setParam(chain.dry.gain, 1 - wet, voice.lastDry, t, immediate);
    voice.lastWet = setParam(chain.wet.gain, wet, voice.lastWet, t, immediate);

    const rate = clampRate(handle.pitch);
    if (rate !== voice.rate) {
      voice.position = this.positionOf(voice);
      voice.clock = t;
      voice.rate = rate;
      if (voice.source)
        voice.source.playbackRate.setTargetAtTime(rate, t, GAIN_SMOOTHING);
      else if (voice.media)
        voice.media.element.playbackRate = clampMediaRate(rate);
    }
  }

  /** Move a panner (smoothed unless `immediate`), skipping tiny changes. */
  private setPosition(voice: Voice, panner: PannerNodeLike, x: number, y: number, z: number, t: number, immediate: boolean): void {
    if (!immediate && Math.abs(x - voice.lastX) < 0.01 && Math.abs(y - voice.lastY) < 0.01 && Math.abs(z - voice.lastZ) < 0.01)
      return;

    voice.lastX = x;
    voice.lastY = y;
    voice.lastZ = z;
    if (panner.positionX && panner.positionY && panner.positionZ) {
      setParam(panner.positionX, x, Number.NaN, t, immediate, POSITION_SMOOTHING);
      setParam(panner.positionY, y, Number.NaN, t, immediate, POSITION_SMOOTHING);
      setParam(panner.positionZ, z, Number.NaN, t, immediate, POSITION_SMOOTHING);
    } else {
      panner.setPosition?.(x, y, z);
    }
  }

  /** A voice's file position now, unwrapped. */
  private positionOf(voice: Voice): number {
    if (voice.paused || !this.context)
      return voice.position;

    return voice.position + Math.max(0, this.context.currentTime - voice.clock) * voice.rate;
  }

  /** Fold a position into the file's loop (or clamp it to the end). */
  private wrap(file: SoundFile, position: number): number {
    const duration = file.duration || (file._data as AudioBufferLike | null)?.duration || 0;
    if (duration <= 0)
      return position;

    if (!file.loop)
      return Math.min(position, duration);

    const end = file.loopEnd > 0 ? Math.min(file.loopEnd, duration) : duration;
    const start = Math.min(file.loopStart, end);
    if (position < end || end - start <= 0)
      return position;

    return start + ((position - start) % (end - start));
  }

  /** A node chain from the pool, or a new one. */
  private acquireChain(): Chain {
    const pooled = this.chains.pop();
    if (pooled) {
      this.stats.chainsPooled = this.chains.length;
      return pooled;
    }

    const ctx = this.context!;
    const panner = ctx.createPanner();
    panner.panningModel = this.hrtf ? "HRTF" : "equalpower";
    panner.distanceModel = "linear";
    panner.refDistance = 1;
    panner.maxDistance = 10000;
    panner.rolloffFactor = 0;
    const chain: Chain = { gain: ctx.createGain(), dry: ctx.createGain(), wet: ctx.createGain(), panner, spatial: false, bus: null };
    chain.gain.connect(chain.dry);
    panner.connect(chain.wet);
    this.stats.chainsCreated++;
    return chain;
  }

  /** A media element slot from the pool, or a new one. */
  private acquireMedia(): MediaSlot {
    const pooled = this.mediaPool.pop();
    if (pooled)
      return pooled;

    const g = globalThis as BrowserGlobals;
    const create = this.options.createMediaElement ?? (() => {
      if (!g.Audio)
        throw new Error("media elements are not available");

      return new g.Audio();
    });

    const element = create();
    element.preload = "auto";
    const slot: MediaSlot = { element, node: this.context!.createMediaElementSource(element), onEnded: null };
    element.addEventListener("ended", () => slot.onEnded?.());
    this.stats.mediaCreated++;
    return slot;
  }

  /** Return a released voice's nodes to the pools. */
  private recycle(voice: Voice): void {
    const chain = voice.chain;
    voice.chain = null;
    if (voice.media) {
      const slot = voice.media;
      voice.media = null;
      slot.onEnded = null;
      slot.element.pause();
      slot.element.removeAttribute("src");
      slot.element.load();
      slot.node.disconnect();
      if (this.mediaPool.length < MEDIA_POOL_LIMIT)
        this.mediaPool.push(slot);
    }

    if (!chain)
      return;

    chain.dry.disconnect();
    chain.wet.disconnect();
    chain.bus = null;
    if (chain.spatial) {
      chain.gain.disconnect();
      chain.gain.connect(chain.dry);
      chain.spatial = false;
    }

    if (this.chains.length >= CHAIN_POOL_LIMIT) {
      chain.gain.disconnect();
      chain.panner.disconnect();
      return;
    }

    const t = this.context?.currentTime ?? 0;
    for (const param of [chain.gain.gain, chain.dry.gain, chain.wet.gain]) {
      param.cancelScheduledValues(0);
      param.setValueAtTime(0, t);
    }

    this.chains.push(chain);
    this.stats.chainsPooled = this.chains.length;
  }

  /** Rebuild the buses if the mixer tree changed shape (or was replaced) since they were built. */
  private syncBuses(): void {
    if (this.mixerVersion !== Mixer.version)
      this.rebuildBuses();
  }

  /** Mirror the mixer tree as gain buses. */
  private rebuildBuses(): void {
    const ctx = this.context;
    if (!ctx || !this.output)
      return;

    for (const bus of this.busList) {
      bus.input.disconnect();
      bus.output.disconnect();
      bus.splitter?.disconnect();
    }

    this.buses.clear();
    this.busList.length = 0;
    this.mixerVersion = Mixer.version;
    const build = (mixer: Mixer, parent: Bus | null) => {
      const bus: Bus = { mixer, input: ctx.createGain(), output: ctx.createGain(), lastInput: Number.NaN, lastOutput: Number.NaN, splitter: null, left: null, right: null };
      bus.input.connect(bus.output);
      bus.output.connect(parent ? parent.output : this.output!);
      this.buses.set(mixer, bus);
      this.busList.push(bus);
      for (const child of mixer._children)
        build(child, bus);
    };

    build(Mixer.master, null);
    for (const input of this.mixerInputs)
      this.connectInput(input);
  }

  /** Read each bus's output peak into its mixer's meter. */
  private readMeters(): void {
    const ctx = this.context!;
    const scratch = (this.meterScratch ??= new Float32Array(METER_SAMPLES));
    for (const bus of this.busList) {
      if (!bus.left || !bus.right) {
        bus.splitter = ctx.createChannelSplitter(2);
        bus.left = ctx.createAnalyser();
        bus.right = ctx.createAnalyser();
        bus.left.fftSize = METER_SAMPLES;
        bus.right.fftSize = METER_SAMPLES;
        bus.output.connect(bus.splitter);
        bus.splitter.connect(bus.left, 0, 0);
        bus.splitter.connect(bus.right, 1, 0);
      }

      const frame = bus.mixer.meter.current;
      frame.maxLevelLeft = peak(bus.left, scratch);
      frame.maxLevelRight = peak(bus.right, scratch);
    }
  }

  /** Start looping voices that waited for audio to run. */
  private flushWaiting(): void {
    if (!this.context || this.context.state !== "running")
      return;

    for (const voice of this.waiting.splice(0)) {
      if (!voice.handle._file?.loop && RealTime.now - voice.handle._createdTime > STALE_ONESHOT_SECONDS) {
        this.stats.droppedLocked++;
        voice.handle.finished = true;
        continue;
      }

      this.begin(voice);
    }
  }

  /** Index the project's sounds, load its mixer tree and preload events once an asset provider exists. */
  private startup(): void {
    if (this.startedUp || !ResourceLibrary.provider)
      return;

    this.startedUp = true;
    void SoundIndex.load().then(async () => {
      if (SoundIndex.has("config/mixer.json")) {
        try {
          Mixer.loadFromSettings(await ResourceLibrary.readJson("config/mixer.json"));
        } catch (error) {
          Log.warning("Mixer settings could not be loaded", error);
        }
      }

      if (this.options.preloadEvents === false)
        return;

      for (const path of SoundIndex.events.values()) {
        const event = SoundEvent.load(path);
        if (this.options.preloadUi !== false)
          void event.ready.then((loaded) => {
            if (loaded.isLoaded && soundEventData(loaded).ui)
              for (const sound of soundEventData(loaded).sounds)
                if (SoundIndex.size(sound) <= (this.options.preloadUiMaxBytes ?? 256 * 1024))
                  this.preload(SoundFile.load(sound));
          });
      }
    });
  }

  /** Wait for a user gesture, then unlock. */
  private listenForGesture(g: BrowserGlobals): void {
    if (!g.addEventListener)
      return;

    const listener = () => {
      for (const type of UNLOCK_EVENTS)
        g.removeEventListener?.(type, listener, { capture: true });

      this.unlockListener = null;
      this.unlock();
    };

    this.unlockListener = listener;
    for (const type of UNLOCK_EVENTS)
      g.addEventListener(type, listener, { capture: true });
  }

  /** Read saved preferences. */
  private loadPreferences(): void {
    try {
      const text = this.storage?.getItem(PREFERENCES_KEY);
      if (text) {
        const saved = JSON.parse(text) as Partial<typeof AudioPreferences>;
        for (const key of ["masterVolume", "musicVolume", "gameVolume", "voipVolume"] as const)
          if (typeof saved[key] === "number" && Number.isFinite(saved[key]))
            AudioPreferences[key] = saved[key]!;
      }
    } catch {
      // Unreadable preferences keep the defaults.
    }

    this.rememberPreferences();
  }

  /** Note the current preferences as saved. */
  private rememberPreferences(): void {
    const p = AudioPreferences;
    const saved = this.savedPreferences;
    saved[0] = p.masterVolume;
    saved[1] = p.musicVolume;
    saved[2] = p.gameVolume;
    saved[3] = p.voipVolume;
  }

  /** Save preferences when they changed since the last save (compared without allocating). */
  private savePreferences(): void {
    const p = AudioPreferences;
    const saved = this.savedPreferences;
    if (saved[0] === p.masterVolume && saved[1] === p.musicVolume && saved[2] === p.gameVolume && saved[3] === p.voipVolume)
      return;

    this.rememberPreferences();
    try {
      this.storage?.setItem(PREFERENCES_KEY, JSON.stringify({ masterVolume: p.masterVolume, musicVolume: p.musicVolume, gameVolume: p.gameVolume, voipVolume: p.voipVolume }));
    } catch {
      // Storage full or blocked: preferences last for this session.
    }
  }
}

/** `localStorage`, when the page may use it. */
function safeStorage(g: BrowserGlobals): StorageLike | null {
  try {
    return g.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Hold a parameter at its current computed value at `t` before starting a linear stop ramp (avoids mid-fade pops). */
function anchorParam(param: AudioParamLike, t: number, fallback: number): void {
  if (typeof param.cancelAndHoldAtTime === "function") {
    param.cancelAndHoldAtTime(t);
    return;
  }

  const current = Number.isFinite(param.value) ? param.value : fallback;
  param.cancelScheduledValues(t);
  param.setValueAtTime(current, t);
}

/** Schedule a parameter change: a jump when `immediate`, else a smoothed approach when it moved. Returns the new value. */
function setParam(param: AudioParamLike, value: number, last: number, t: number, immediate: boolean, smoothing = GAIN_SMOOTHING): number {
  if (immediate) {
    param.cancelScheduledValues(t);
    param.setValueAtTime(value, t);
    return value;
  }

  if (Math.abs(value - last) > EPSILON || Number.isNaN(last))
    param.setTargetAtTime(value, t, smoothing);

  return value;
}

/** Peak absolute sample from an analyser. */
function peak(analyser: AnalyserNodeLike, scratch: Float32Array): number {
  analyser.getFloatTimeDomainData(scratch);
  let max = 0;
  for (let i = 0; i < scratch.length; i++) {
    const v = Math.abs(scratch[i]);
    if (v > max)
      max = v;
  }

  return max;
}

/** A buffer playback rate engine would use (pitch), kept positive. */
function clampRate(pitch: number): number {
  return Number.isFinite(pitch) && pitch > 0.01 ? pitch : 0.01;
}

/** Media elements only play between 1/16x and 16x. */
function clampMediaRate(rate: number): number {
  return Math.min(16, Math.max(0.0625, rate));
}
