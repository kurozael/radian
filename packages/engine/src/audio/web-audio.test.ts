import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Game } from "../core/game.ts";
import { GameObject } from "../core/gameobject.ts";
import { Scene } from "../core/scene.ts";
import { RealTime } from "../core/time.ts";
import { Rotation } from "../math/rotation.ts";
import { Vector3 } from "../math/vector3.ts";
import { ResourceLibrary, type AssetProvider } from "../resources/resource-library.ts";
import { AudioPreferences, Mixer } from "./mixer.ts";
import { airAbsorption, distanceAttenuation } from "./attenuation.ts";
import { SoundFile } from "./sound-file.ts";
import { SoundHandle } from "./sound-handle.ts";
import { SoundIndex } from "./sound-index.ts";
import { Sound } from "./sound.ts";
import { WebAudioEngine } from "./web-audio.ts";
// Registers the sound components and the per-scene SoundSystem, as the engine entry does.
import "./index.ts";
import type { AudioBufferLike, AudioContextLike, AudioParamLike, MediaElementLike, StorageLike } from "./web-audio-types.ts";

/** Records what the backend schedules: the latest value wins. */
class FakeParam implements AudioParamLike {
  /** Scheduling calls made. */
  calls = 0;

  /** A parameter at `value`. */
  constructor(public value: number) {}

  /** Jump to the target (the fake has no time). */
  setTargetAtTime(target: number): void {
    this.value = target;
    this.calls++;
  }

  /** Jump to the value. */
  setValueAtTime(value: number): void {
    this.value = value;
    this.calls++;
  }

  /** Jump to the ramp's end. */
  linearRampToValueAtTime(value: number): void {
    this.value = value;
    this.calls++;
  }

  /** Nothing is scheduled ahead. */
  cancelScheduledValues(): void {}
}

/** A node that remembers where it is connected. */
class FakeNode {
  /** Connected destinations. */
  readonly outputs: FakeNode[] = [];

  /** Add a destination. */
  connect(destination: FakeNode): FakeNode {
    this.outputs.push(destination);
    return destination;
  }

  /** Drop every destination. */
  disconnect(): void {
    this.outputs.length = 0;
  }
}

/** A gain node. */
class FakeGain extends FakeNode {
  /** The gain. */
  readonly gain = new FakeParam(1);
}

/** A dynamics compressor node for master soft-limiter tests. */
class FakeCompressor extends FakeNode {
  readonly threshold = new FakeParam(-24);
  readonly knee = new FakeParam(30);
  readonly ratio = new FakeParam(12);
  readonly attack = new FakeParam(0.003);
  readonly release = new FakeParam(0.25);
}

/** A panner node. */
class FakePanner extends FakeNode {
  /** Panning model. */
  panningModel = "equalpower";
  /** Distance model. */
  distanceModel = "inverse";
  /** Reference distance. */
  refDistance = 1;
  /** Maximum distance. */
  maxDistance = 10000;
  /** Built-in rolloff. */
  rolloffFactor = 1;
  /** Position X. */
  readonly positionX = new FakeParam(0);
  /** Position Y. */
  readonly positionY = new FakeParam(0);
  /** Position Z. */
  readonly positionZ = new FakeParam(0);
}

/** A buffer source that ends when the test says so. */
class FakeSource extends FakeNode {
  /** The buffer. */
  buffer: AudioBufferLike | null = null;
  /** Looping. */
  loop = false;
  /** Loop start. */
  loopStart = 0;
  /** Loop end. */
  loopEnd = 0;
  /** Playback rate. */
  readonly playbackRate = new FakeParam(1);
  /** End callback. */
  onended: (() => void) | null = null;
  /** The start call, once made. */
  started: { when: number; offset: number } | null = null;
  /** The stop time, once stopped. */
  stoppedAt: number | null = null;

  /** Record the start. */
  start(when = 0, offset = 0): void {
    this.started = { when, offset };
  }

  /** Record the stop. */
  stop(when = 0): void {
    this.stoppedAt = when;
  }

  /** The audio thread reached the end (or the stop time). */
  end(): void {
    this.onended?.();
  }
}

/** A media element for streams. */
class FakeMedia implements MediaElementLike {
  /** Source URL. */
  src = "";
  /** Looping. */
  loop = false;
  /** Preload hint. */
  preload = "";
  /** Position. */
  currentTime = 0;
  /** Length. */
  duration = 120;
  /** Rate. */
  playbackRate = 1;
  /** Pitch preservation. */
  preservesPitch = true;
  /** Playing. */
  playing = false;
  /** Event listeners. */
  private readonly listeners = new Map<string, () => void>();

  /** Start playing. */
  play(): Promise<void> {
    this.playing = true;
    return Promise.resolve();
  }

  /** Stop playing. */
  pause(): void {
    this.playing = false;
  }

  /** Reset. */
  load(): void {}

  /** Clear an attribute. */
  removeAttribute(name: string): void {
    if (name === "src")
      this.src = "";
  }

  /** Listen for an event. */
  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, listener);
  }

  /** Fire an event. */
  fire(type: string): void {
    this.listeners.get(type)?.();
  }
}

/** An audio context with a hand-driven clock. */
class FakeContext implements AudioContextLike {
  /** The clock, advanced by tests. */
  currentTime = 0;
  /** Output rate. */
  readonly sampleRate = 48000;
  /** Context state. */
  state = "running";
  /** The speakers. */
  readonly destination = new FakeNode();
  /** Every buffer source made. */
  readonly sources: FakeSource[] = [];
  /** Every media element routed in. */
  readonly media: FakeMedia[] = [];
  /** Gain nodes made. */
  gains = 0;
  /** Panners made. */
  panners = 0;

  /** Make a gain node. */
  createGain(): FakeGain {
    this.gains++;
    return new FakeGain();
  }

  /** Make a panner. */
  createPanner(): FakePanner {
    this.panners++;
    return new FakePanner();
  }

  /** Make a buffer source. */
  createBufferSource(): FakeSource {
    const source = new FakeSource();
    this.sources.push(source);
    return source;
  }

  /** Route a media element. */
  createMediaElementSource(element: MediaElementLike): FakeNode {
    this.media.push(element as FakeMedia);
    return new FakeNode();
  }

  /** Make an analyser that always reads 0.25. */
  createAnalyser(): FakeNode & { fftSize: number; getFloatTimeDomainData(array: Float32Array): void } {
    return Object.assign(new FakeNode(), { fftSize: 256, getFloatTimeDomainData: (array: Float32Array) => array.fill(0.25) });
  }

  /** Make a splitter. */
  createChannelSplitter(): FakeNode {
    return new FakeNode();
  }

  /** "Decode" to a 2 second buffer. */
  decodeAudioData(): Promise<AudioBufferLike> {
    return Promise.resolve({ duration: 2, sampleRate: 48000, numberOfChannels: 2 });
  }

  /** Start the clock. */
  resume(): Promise<void> {
    this.state = "running";
    return Promise.resolve();
  }

  /** Stop the clock. */
  suspend(): Promise<void> {
    this.state = "suspended";
    return Promise.resolve();
  }
}

/** A minimal PCM16 WAV, optionally with a `cue ` loop point. */
function wav(cue?: number): ArrayBuffer {
  const chunks: Array<[string, Uint8Array]> = [];
  const fmt = new DataView(new ArrayBuffer(16));
  fmt.setUint16(0, 1, true);
  fmt.setUint16(2, 2, true);
  fmt.setUint32(4, 48000, true);
  fmt.setUint32(8, 192000, true);
  fmt.setUint16(12, 4, true);
  fmt.setUint16(14, 16, true);
  chunks.push(["fmt ", new Uint8Array(fmt.buffer)], ["data", new Uint8Array(64)]);
  if (cue !== undefined) {
    const body = new DataView(new ArrayBuffer(28));
    body.setUint32(0, 1, true);
    body.setUint32(24, cue, true);
    chunks.push(["cue ", new Uint8Array(body.buffer)]);
  }

  const size = 12 + chunks.reduce((n, [, b]) => n + 8 + b.length, 0);
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  const ascii = (o: number, s: string) => [...s].forEach((c, i) => view.setUint8(o + i, c.charCodeAt(0)));
  ascii(0, "RIFF");
  view.setUint32(4, size - 8, true);
  ascii(8, "WAVE");
  let offset = 12;
  for (const [id, body] of chunks) {
    ascii(offset, id);
    view.setUint32(offset + 4, body.length, true);
    bytes.set(body, offset + 8);
    offset += 8 + body.length;
  }

  return bytes.buffer;
}

/** A `.sound` event file. */
function soundJson(sound: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ UI: false, Volume: "1", Pitch: "1", SelectionMode: "Random", Sounds: [sound], Distance: 15000, DistanceAttenuation: true, AirAbsorption: true, DefaultMixer: { Name: "unknown", Id: "00000000-0000-0000-0000-000000000000" }, ...extra });
}

/** The fake project's assets. */
const files = new Map<string, string | ArrayBuffer>([
  ["sound/ui/ui.click.sound", soundJson("sound/ui/ui.click.wav", { UI: true, Volume: "0.400000006", DefaultMixer: { Name: "ui", Id: "00000000-0000-0000-0000-000000000000" } })],
  ["sound/ui/ui.click.wav", wav()],
  ["sound/gate.jump.sound", soundJson("sound/gate.jump.wav")],
  ["sound/gate.jump.wav", wav()],
  ["sound/gate.spinning.sound", soundJson("sound/gate.spinning.wav")],
  ["sound/gate.spinning.wav", wav()],
  ["sound/gate.spinning.wav.meta", JSON.stringify({ loop: true, start: 0, end: 0, rate: 44100 })],
  ["sound/weapons/autocannon.fire.sound", soundJson("sound/weapons/autocannon.fire.wav", { Volume: "0.200000003", Pitch: "0.899999976 1.10000002", Distance: 5000, DefaultMixer: { Name: "game", Id: "00000000-0000-0000-0000-000000000000" } })],
  ["sound/weapons/autocannon.fire.wav", wav()],
  ["sound/cue.sound", soundJson("sound/cue.wav")],
  ["sound/cue.wav", wav(4800)],
  ["sound/music/track.sound", soundJson("sound/music/track.mp3", { UI: true, Volume: "0.300000012", DefaultMixer: { Name: "music", Id: "00000000-0000-0000-0000-000000000000" } })],
  ["sound/music/track.mp3", new ArrayBuffer(8)],
  ["sound/music/track.mp3.meta", JSON.stringify({ loop: true })],
]);

/** The manifest the index reads (music over 4 MB streams; smaller loops decode cleanly into Web Audio buffers). */
const manifest = JSON.stringify({ assets: [...files.keys()].map((path) => ({ path, size: path.endsWith(".mp3") ? 5_000_000 : 1000 })) });

/** Serves {@link files}. */
const provider: AssetProvider = {
  async readText(path) {
    if (path === "manifest.json")
      return manifest;

    const value = files.get(path);
    if (typeof value !== "string")
      throw new Error(`HTTP 404 for ${path}`);

    return value;
  },
  async readBinary(path) {
    const value = files.get(path);
    if (!(value instanceof ArrayBuffer))
      throw new Error(`HTTP 404 for ${path}`);

    return value.slice(0);
  },
  url: (path) => `/assets/${path}`,
};

/** Saved preferences. */
const storage: StorageLike & { saved: string | null } = {
  saved: null,
  getItem: () => storage.saved,
  setItem: (_key, value) => {
    storage.saved = value;
  },
};

/** Let fetches, decodes and promise chains run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 12; i++)
    await new Promise((resolve) => setTimeout(resolve, 0));
}

let ctx: FakeContext;
let engine: WebAudioEngine;

/** The chain gain of a handle's voice. */
function voiceOf(handle: SoundHandle): { chain: { gain: FakeGain; dry: FakeGain; wet: FakeGain; panner: FakePanner; bus: { mixer: Mixer } | null }; source: FakeSource | null } {
  return handle._voice as never;
}

beforeAll(() => {
  ResourceLibrary.setProvider(provider);
  SoundIndex.reset();
  Mixer.resetToDefault();
  ctx = new FakeContext();
  engine = WebAudioEngine.install({ createContext: () => ctx, createMediaElement: () => new FakeMedia(), autoUnlock: false, fallbackTimer: false, preloadEvents: false, storage })!;
});

afterAll(() => {
  engine.dispose();
  ResourceLibrary.provider = null;
});

afterEach(() => {
  vi.restoreAllMocks();
  SoundHandle._shutdown();
  Mixer.resetToDefault();
  AudioPreferences.masterVolume = 1;
  AudioPreferences.musicVolume = 1;
  for (const scene of Scene.all)
    scene.destroyImmediate();

  Game.activeScene = null;
  Sound.listenerState.scene = null;
});

describe("WebAudioEngine", () => {
  it("drops one-shots made before the first gesture and starts loops on unlock", async () => {
    expect(engine.state).toBe("locked");
    const oneShot = Sound.play("ui.click")!;
    const loop = Sound.play("gate.spinning")!;
    expect(oneShot.isValid).toBe(true);
    await settle();
    expect(oneShot.finished).toBe(false);
    expect(ctx.sources).toHaveLength(0);

    engine.unlock();
    await settle();
    expect(engine.state).toBe("running");
    expect(oneShot.finished).toBe(true);
    expect(engine.stats.droppedLocked).toBe(1);
    expect(ctx.sources).toHaveLength(1);
    expect(ctx.sources[0].loop).toBe(true);
    expect(loop.isPlaying).toBe(true);

    Sound.update();
    expect(oneShot.isStopped).toBe(true);
  });

  it("plays a UI event on the UI mixer at its volume, then frees its nodes when it ends", async () => {
    const pooled = engine.stats.chainsPooled;
    const handle = Sound.play("ui.click")!;
    await settle();
    const voice = voiceOf(handle);
    const source = voice.source!;
    expect(source.started).toEqual({ when: 0, offset: 0 });
    expect(handle.listenLocal).toBe(true);
    expect(handle.targetMixer).toBe(Mixer.findMixerByName("UI"));
    expect(voice.chain.gain.gain.value).toBeCloseTo(0.4, 6);
    expect(voice.chain.dry.gain.value).toBe(1);
    expect(voice.chain.wet.gain.value).toBe(0);
    expect(voice.chain.bus!.mixer.name).toBe("UI");
    expect(voice.chain.gain.outputs).toEqual([voice.chain.dry]);

    ctx.currentTime = 0.5;
    Sound.update();
    expect(handle.time).toBeCloseTo(0.5, 6);
    expect(SoundHandle._active).toContain(handle);

    source.end();
    expect(handle.finished).toBe(true);
    expect(handle.isPlaying).toBe(true);
    Sound.update();
    expect(handle.isStopped).toBe(true);
    expect(source.outputs).toHaveLength(0);
    expect(engine.stats.chainsPooled).toBe(pooled + 1);
    expect(SoundHandle._active).not.toContain(handle);
  });

  it("attenuates positional sounds with the engine's falloff and pans them around the listener", async () => {
    const scene = new Scene();
    Sound._listenFrom(scene, Vector3.zero, Rotation.identity);
    const handle = Sound.play("gate.jump", new Vector3(750, 0, 0))!;
    await settle();
    Sound.update();
    // Engine names the handle after the file's resource name, dots kept.
    expect(handle.name).toBe("gate.jump");
    const voice = voiceOf(handle);
    const expected = distanceAttenuation(750, 15000) * airAbsorption(750);
    expect(voice.chain.gain.gain.value).toBeCloseTo(expected, 6);
    expect(voice.chain.gain.gain.value).toBeCloseTo(0.22, 2);
    expect(voice.chain.wet.gain.value).toBe(1);
    expect(voice.chain.dry.gain.value).toBe(0);
    expect(voice.chain.gain.outputs).toContain(voice.chain.panner);
    expect(voice.chain.panner.rolloffFactor).toBe(0);
    // In front (+X) is Web Audio's -Z.
    expect(voice.chain.panner.positionZ.value).toBeCloseTo(-750, 6);
    expect(voice.chain.panner.positionX.value).toBeCloseTo(0, 6);

    // To the left (+Y) is -X.
    handle.position = new Vector3(0, 500, 0);
    Sound.update();
    expect(voice.chain.panner.positionX.value).toBeCloseTo(-500, 6);

    // Turn to face it: now it is in front.
    Sound._listenFrom(scene, Vector3.zero, Rotation.from(0, 90, 0));
    Sound.update();
    expect(voice.chain.panner.positionZ.value).toBeCloseTo(-500, 4);
    expect(voice.chain.panner.positionX.value).toBeCloseTo(0, 4);

    // Out of range is silent, and a voice silent for a while leaves its panner until it is audible again.
    handle.position = new Vector3(20000, 0, 0);
    Sound.update();
    expect(voice.chain.gain.gain.value).toBe(0);
    for (let i = 0; i < 6; i++)
      Sound.update();

    expect(voice.chain.gain.outputs).toEqual([voice.chain.dry]);
    handle.position = new Vector3(300, 0, 0);
    Sound.update();
    expect(voice.chain.gain.outputs).toContain(voice.chain.panner);
    expect(voice.chain.panner.positionX.value).toBeCloseTo(300, 4);

    // Destroying the scene stops its positional sounds.
    scene.destroyImmediate();
    expect(handle.isStopped).toBe(true);
  });

  it("does not let positional sounds from another scene be heard", async () => {
    const heard = new Scene();
    Sound._listenFrom(heard, Vector3.zero, Rotation.identity);
    const other = new Scene();
    expect(Game.activeScene).toBe(other);
    const handle = Sound.play("gate.jump", new Vector3(10, 0, 0))!;
    await settle();
    Sound.update();
    expect(voiceOf(handle).chain.gain.gain.value).toBe(0);
  });

  it("fades out along the fadeout curve, then releases the voice", async () => {
    let now = 100;
    vi.spyOn(RealTime, "now", "get").mockImplementation(() => now);
    const handle = Sound.play("ui.click")!;
    await settle();
    const voice = voiceOf(handle);
    const source = voice.source!;
    handle.stop(1);
    handle.stop(5);
    now += 0.5;
    Sound.update();
    expect(voice.chain.gain.gain.value).toBeCloseTo(0.4 * 0.5, 6);
    now += 0.25;
    Sound.update();
    expect(voice.chain.gain.gain.value).toBeCloseTo(0.4 * 0.15625, 6);
    now += 0.3;
    Sound.update();
    expect(handle.finished).toBe(true);
    expect(voice.chain.gain.gain.value).toBe(0);
    Sound.update();
    expect(handle.isStopped).toBe(true);
    expect(source.stoppedAt).not.toBeNull();
    source.end();
    expect(source.outputs).toHaveLength(0);
  });

  it("fades in over the given time", async () => {
    let now = 50;
    vi.spyOn(RealTime, "now", "get").mockImplementation(() => now);
    const handle = Sound.play("ui.click", 2)!;
    await settle();
    expect(voiceOf(handle).chain.gain.gain.value).toBe(0);
    now += 1;
    Sound.update();
    expect(voiceOf(handle).chain.gain.gain.value).toBeCloseTo(0.2, 6);
    now += 1.5;
    Sound.update();
    expect(voiceOf(handle).chain.gain.gain.value).toBeCloseTo(0.4, 6);
  });

  it("silences the oldest voices past a mixer's voice limit", async () => {
    const ui = Mixer.findMixerByName("UI")!;
    ui.maxVoices = 2;
    const handles = [Sound.play("ui.click")!, Sound.play("ui.click")!, Sound.play("ui.click")!];
    await settle();
    Sound.update();
    expect(handles.map((h) => voiceOf(h).chain.gain.gain.value)).toEqual([0, expect.closeTo(0.4, 6), expect.closeTo(0.4, 6)]);
    expect(engine.stats.limited).toBe(1);
    expect(ui.meter.current.voiceCount).toBe(2);

    handles[2].stop();
    Sound.update();
    Sound.update();
    expect(voiceOf(handles[0]).chain.gain.gain.value).toBeCloseTo(0.4, 6);
  });

  it("drives mixer buses from volume, mute, solo and the player's preferences", async () => {
    const handle = Sound.play("ui.click")!;
    await settle();
    const bus = voiceOf(handle).chain.bus as unknown as { input: FakeGain; output: FakeGain };
    const ui = Mixer.findMixerByName("UI")!;
    ui.volume = 0.5;
    Sound.update();
    expect(bus.output.gain.value).toBe(0.5);
    expect(bus.input.gain.value).toBe(1);

    Mixer.master.mute = true;
    Sound.update();
    expect(bus.input.gain.value).toBe(0);
    Mixer.master.mute = false;
    Mixer.findMixerByName("Game")!.solo = true;
    Sound.update();
    expect(bus.input.gain.value).toBe(0);
    Mixer.findMixerByName("Game")!.solo = false;

    AudioPreferences.masterVolume = 0.3;
    AudioPreferences.musicVolume = 0.25;
    Sound.update();
    const output = (engine as unknown as { output: FakeGain }).output;
    expect(output.gain.value).toBe(0.3);
    expect(JSON.parse(storage.saved!)).toMatchObject({ masterVolume: 0.3, musicVolume: 0.25 });

    engine.metering = true;
    Sound.update();
    expect(ui.meter.current.maxLevel).toBe(0.25);
    engine.metering = false;
  });

  it("keeps what the caller set while an event is still loading", async () => {
    const handle = Sound.play("autocannon.fire", new Vector3(100, 0, 0))!;
    expect(handle._resolved).toBe(false);
    handle.volume *= 2;
    handle.targetMixer = Mixer.findMixerByName("UI");
    await settle();
    expect(handle._resolved).toBe(true);
    expect(handle.volume).toBeCloseTo(0.4, 6);
    expect(handle.pitch).toBeGreaterThanOrEqual(0.9);
    expect(handle.pitch).toBeLessThanOrEqual(1.1);
    expect(handle.distance).toBe(5000);
    expect(handle.targetMixer!.name).toBe("UI");
    expect(handle.position).toEqual(new Vector3(100, 0, 0));
    expect(voiceOf(handle).source!.playbackRate.value).toBeCloseTo(handle.pitch, 6);
  });

  it("returns null for an event the project does not have", async () => {
    await SoundIndex.load();
    expect(Sound.play("does.not.exist")).toBeNull();
    expect(Sound.play(null)).toBeNull();
  });

  it("loops files their .meta marks as looping, and pauses, resumes and seeks", async () => {
    const handle = Sound.play("gate.spinning")!;
    await settle();
    const first = voiceOf(handle).source!;
    expect(first.loop).toBe(true);
    expect(SoundFile.load("sound/gate.spinning.wav").loop).toBe(true);

    ctx.currentTime = 10;
    Sound.update();
    const time = handle.time;
    handle.paused = true;
    Sound.update();
    expect(first.stoppedAt).not.toBeNull();
    first.end();
    expect(handle.finished).toBe(false);

    ctx.currentTime = 20;
    handle.paused = false;
    Sound.update();
    const second = voiceOf(handle).source!;
    expect(second).not.toBe(first);
    expect(second.started!.offset).toBeCloseTo(time, 6);

    handle.time = 0.25;
    expect(voiceOf(handle).source!.started!.offset).toBeCloseTo(0.25, 6);
    expect(handle.time).toBeCloseTo(0.25, 6);
  });

  it("loops a WAV that declares a cue point and has no loop settings", async () => {
    const handle = Sound.play("cue")!;
    await settle();
    const source = voiceOf(handle).source!;
    expect(source.loop).toBe(true);
    expect(source.loopStart).toBeCloseTo(0.1, 6);
  });

  it("streams long music through a pooled media element", async () => {
    const handle = Sound.play("track")!;
    await settle();
    expect(SoundFile.load("sound/music/track.mp3").stream).toBe(true);
    const element = ctx.media.at(-1)!;
    expect(element.src).toBe("/assets/sound/music/track.mp3");
    expect(element.loop).toBe(true);
    expect(element.playing).toBe(true);
    expect(element.preservesPitch).toBe(false);
    expect(handle.targetMixer!.name).toBe("Music");

    handle.volume = 0.1;
    Sound.update();
    expect(voiceOf(handle).chain.gain.gain.value).toBeCloseTo(0.1, 6);
    element.currentTime = 42;
    expect(handle.time).toBe(42);

    handle.stop();
    Sound.update();
    Sound.update();
    expect(handle.isStopped).toBe(true);
    expect(element.src).toBe("");
    expect(element.playing).toBe(false);

    const again = Sound.play("track")!;
    await settle();
    expect(ctx.media.at(-1)).toBe(element);
    expect(again.isPlaying).toBe(true);
  });

  it("follows a GameObject with playSound and stops with stopAllSounds", async () => {
    const scene = new Scene();
    Sound._listenFrom(scene, Vector3.zero, Rotation.identity);
    const go = new GameObject(true, "Gate", scene);
    go.worldPosition = new Vector3(100, 0, 0);
    const handle = go.playSound("gate.jump", new Vector3(0, 0, 10))!;
    await settle();
    expect(handle.parent).toBe(go);
    go.worldPosition = new Vector3(300, 50, 0);
    Sound.update();
    expect(handle.position).toEqual(new Vector3(300, 50, 10));
    go.stopAllSounds();
    expect(handle.finished).toBe(true);
  });

  it("inserts a master soft-limiter between output and destination when supported", () => {
    const compressors: FakeCompressor[] = [];
    const localCtx = Object.assign(new FakeContext(), {
      createDynamicsCompressor(): FakeCompressor {
        const node = new FakeCompressor();
        compressors.push(node);
        return node;
      },
    });
    const localEngine = new WebAudioEngine({ createContext: () => localCtx, autoUnlock: false, fallbackTimer: false, preloadEvents: false, storage: null });
    try {
      localEngine.unlock();
      expect(compressors).toHaveLength(1);
      const limiter = compressors[0];
      const output = (localEngine as unknown as { output: FakeGain }).output;
      expect(output.outputs).toEqual([limiter]);
      expect(limiter.outputs).toEqual([localCtx.destination]);
      expect(limiter.threshold.value).toBe(-2);
      expect(limiter.knee.value).toBe(4);
      expect(limiter.ratio.value).toBe(12);
      expect(limiter.attack.value).toBeCloseTo(0.003, 6);
      expect(limiter.release.value).toBeCloseTo(0.12, 6);
    } finally {
      localEngine.dispose();
    }
  });

  it("falls back to direct output-to-destination connection when createDynamicsCompressor is absent", () => {
    const localCtx = new FakeContext();
    const localEngine = new WebAudioEngine({ createContext: () => localCtx, autoUnlock: false, fallbackTimer: false, preloadEvents: false, storage: null });
    try {
      localEngine.unlock();
      const output = (localEngine as unknown as { output: FakeGain }).output;
      expect(output.outputs).toEqual([localCtx.destination]);
    } finally {
      localEngine.dispose();
    }
  });
});
