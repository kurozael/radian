import { afterEach, describe, expect, it } from "vitest";
import { Game } from "../core/game.ts";
import { GameObject } from "../core/gameobject.ts";
import { RealTime } from "../core/time.ts";
import { Curve } from "../math/curve.ts";
import { Rotation } from "../math/rotation.ts";
import { Transform } from "../math/transform.ts";
import { Vector3 } from "../math/vector3.ts";
import { SoundEvent } from "../resources/assets.ts";
import {
  AudioPreferences,
  DEFAULT_FALLOFF,
  Mixer,
  MixerHandle,
  RangedFloat,
  RangeType,
  Sound,
  SoundHandle,
  SoundSelectionMode,
  airAbsorption,
  distanceAttenuation,
  nextSound,
  parseSoundEvent,
  readWavInfo,
  soundEventData,
  spatialBlend,
} from "./index.ts";

/** Vast's `sound/weapons/autocannon.fire.sound`, as the importer writes it. */
const AUTOCANNON = {
  UI: false,
  Volume: "0.200000003",
  Pitch: "0.899999976 1.10000002",
  Decibels: 70,
  SelectionMode: "Random",
  Sounds: ["sound/weapons/autocannon.fire.wav"],
  OcclusionEnabled: true,
  ReverbEnabled: true,
  AirAbsorption: true,
  DistanceAttenuation: true,
  Distance: 5000,
  Falloff: [
    { x: 0, y: 1, in: 0, out: -1.8, mode: "Mirrored" },
    { x: 0.05, y: 0.22, in: 3.5, out: -3.5, mode: "Mirrored" },
    { x: 0.2, y: 0.04, in: 0.16, out: -0.16, mode: "Mirrored" },
    { x: 1, y: 0, in: 0, out: 0, mode: "Mirrored" },
  ],
  DefaultMixer: { Name: "game", Id: "2d2f37df-40d0-421a-a6a4-d07310e23d64" },
  __references: [],
  __version: 1,
};

/** A sound event resource filled from JSON without loading it. */
function eventFrom(json: Record<string, unknown>, path = `sound/test/${Math.random().toString(36).slice(2)}.sound`): SoundEvent {
  const event = new SoundEvent(path);
  (event as unknown as { parse(json: unknown): void }).parse(json);
  event.state = "loaded";
  event.version++;
  return event;
}

/** A minimal WAV: PCM16 header, `frames` silent stereo frames and optional `cue ` / `LIST mark` loop chunks. */
function wav(options: { rate?: number; frames?: number; cue?: number; loopLength?: number; format?: number } = {}): ArrayBuffer {
  const rate = options.rate ?? 48000;
  const frames = options.frames ?? 16;
  const chunks: Array<[string, Uint8Array]> = [];
  const fmt = new DataView(new ArrayBuffer(16));
  fmt.setUint16(0, options.format ?? 1, true);
  fmt.setUint16(2, 2, true);
  fmt.setUint32(4, rate, true);
  fmt.setUint32(8, rate * 4, true);
  fmt.setUint16(12, 4, true);
  fmt.setUint16(14, 16, true);
  chunks.push(["fmt ", new Uint8Array(fmt.buffer)]);
  chunks.push(["data", new Uint8Array(frames * 4)]);
  if (options.cue !== undefined) {
    const cue = new DataView(new ArrayBuffer(28));
    cue.setUint32(0, 1, true);
    cue.setUint32(4, 1, true);
    cue.setUint32(24, options.cue, true);
    chunks.push(["cue ", new Uint8Array(cue.buffer)]);
    if (options.loopLength !== undefined) {
      const list = new DataView(new ArrayBuffer(24));
      [..."adtl"].forEach((c, i) => list.setUint8(i, c.charCodeAt(0)));
      [..."ltxt"].forEach((c, i) => list.setUint8(4 + i, c.charCodeAt(0)));
      list.setUint32(8, 20, true);
      list.setUint32(12, 1, true);
      list.setUint32(16, options.loopLength, true);
      [..."mark"].forEach((c, i) => list.setUint8(20 + i, c.charCodeAt(0)));
      chunks.push(["LIST", new Uint8Array(list.buffer)]);
    }
  }

  const size = 12 + chunks.reduce((n, [, body]) => n + 8 + body.length, 0);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  const ascii = (offset: number, text: string) => [...text].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  ascii(0, "RIFF");
  view.setUint32(4, size - 8, true);
  ascii(8, "WAVE");
  let offset = 12;
  for (const [id, body] of chunks) {
    ascii(offset, id);
    view.setUint32(offset + 4, body.length, true);
    out.set(body, offset + 8);
    offset += 8 + body.length;
  }

  return out.buffer;
}

afterEach(() => {
  Mixer.resetToDefault();
  AudioPreferences.masterVolume = 1;
  AudioPreferences.musicVolume = 1;
  AudioPreferences.gameVolume = 1;
  AudioPreferences.voipVolume = 1;
  Game.isEditor = false;
});

describe("RangedFloat", () => {
  it("parses the engine's fixed and ranged forms", () => {
    const fixed = RangedFloat.parse("0.400000006");
    expect(fixed.range).toBe(RangeType.Fixed);
    expect(fixed.min).toBeCloseTo(0.4, 6);
    expect(fixed.getValue()).toBeCloseTo(0.4, 6);

    const ranged = RangedFloat.parse("0.899999976 1.10000002");
    expect(ranged.range).toBe(RangeType.Between);
    expect(ranged.min).toBeCloseTo(0.9, 6);
    expect(ranged.max).toBeCloseTo(1.1, 6);
    expect(ranged.getValue(() => 0)).toBeCloseTo(0.9, 6);
    expect(ranged.getValue(() => 0.5)).toBeCloseTo(1.0, 6);

    expect(RangedFloat.parse(0.75).min).toBe(0.75);
    expect(RangedFloat.parse("2,3").max).toBe(3);
    expect(RangedFloat.parse("[2 3 0]").range).toBe(RangeType.Fixed);
    expect(RangedFloat.parse([1, 2, 1]).max).toBe(2);
    expect(RangedFloat.parse("nonsense").min).toBe(0);
    expect(RangedFloat.parse(undefined, 1).min).toBe(1);
    expect(RangedFloat.parse(new RangedFloat(0.5, 0.75).toString()).max).toBe(0.75);
  });
});

describe("SoundEvent parsing", () => {
  it("reads a Vast .sound file with the engine's names", () => {
    const data = parseSoundEvent(AUTOCANNON);
    expect(data.ui).toBe(false);
    expect(data.volume.min).toBeCloseTo(0.2, 6);
    expect(data.pitch.range).toBe(RangeType.Between);
    expect(data.selectionMode).toBe(SoundSelectionMode.Random);
    expect(data.sounds).toEqual(["sound/weapons/autocannon.fire.wav"]);
    expect(data.distance).toBe(5000);
    expect(data.distanceAttenuation).toBe(true);
    expect(data.defaultMixer.name).toBe("game");
    expect(data.defaultMixer.get()).toBe(Mixer.default);
    expect(data.falloff.evaluate(0.05)).toBeCloseTo(0.22, 6);
  });

  it("fills the engine's defaults and legacy keys", () => {
    const data = parseSoundEvent({ Sounds: ["Sound/A.vsnd", 3, ""], Occlusion: false, Reflections: false, SelectionMode: 2 });
    expect(data.sounds).toEqual(["sound/a.wav"]);
    expect(data.volume.min).toBe(1);
    expect(data.pitch.min).toBe(1);
    expect(data.distance).toBe(15000);
    expect(data.falloff).toBe(DEFAULT_FALLOFF);
    expect(data.occlusionEnabled).toBe(false);
    expect(data.reverbEnabled).toBe(false);
    expect(data.selectionMode).toBe(SoundSelectionMode.Backward);
    expect(data.defaultMixer.get()).toBeNull();
  });

  it("exposes the parsed fields on SoundEvent itself", () => {
    const event = eventFrom({ ...AUTOCANNON, UI: true, DefaultMixer: { Name: "unknown", Id: "00000000-0000-0000-0000-000000000000" } });
    expect(event.ui).toBe(true);
    expect(event.distance).toBe(5000);
    expect(event.pitchRange.max).toBeCloseTo(1.1, 6);
    expect(event.volume).toBeCloseTo(0.2, 6);
    expect(event.defaultMixer.get()).toBeNull();
    expect(soundEventData(event)).toBe(soundEventData(event));
  });

  it("picks sounds like the engine's GetNextSound", () => {
    const sounds = ["sound/a.wav", "sound/b.wav", "sound/c.wav"];
    const forward = eventFrom({ Sounds: sounds, SelectionMode: "Forward" });
    expect([nextSound(forward), nextSound(forward), nextSound(forward), nextSound(forward)]).toEqual(["sound/a.wav", "sound/b.wav", "sound/c.wav", "sound/a.wav"]);

    const backward = eventFrom({ Sounds: sounds, SelectionMode: "Backward" });
    expect([nextSound(backward), nextSound(backward), nextSound(backward)]).toEqual(["sound/a.wav", "sound/c.wav", "sound/b.wav"]);

    const random = eventFrom({ Sounds: sounds, SelectionMode: "Random" });
    expect(nextSound(random, () => 0.99)).toBe("sound/c.wav");
    expect(nextSound(random, () => 0)).toBe("sound/a.wav");

    const exclusive = eventFrom({ Sounds: sounds, SelectionMode: "RandomExclusive" });
    expect(nextSound(exclusive, () => 0.5)).toBe("sound/b.wav");
    expect(nextSound(exclusive, () => 0.5)).toBe("sound/c.wav");

    expect(nextSound(eventFrom({ Sounds: [] }))).toBeNull();
  });
});

describe("attenuation", () => {
  it("follows the engine's default falloff over distance / range", () => {
    expect(distanceAttenuation(0, 15000)).toBe(1);
    expect(distanceAttenuation(750, 15000)).toBeCloseTo(0.22, 6);
    expect(distanceAttenuation(3000, 15000)).toBeCloseTo(0.04, 6);
    expect(distanceAttenuation(15000, 15000)).toBe(0);
    expect(distanceAttenuation(40000, 15000)).toBe(0);
    expect(distanceAttenuation(250, 5000)).toBeCloseTo(0.22, 6);

    // Monotonic: never louder further away. (The last Hermite segment undershoots 0 by ~3e-5 near the end, in the engine too;
    // the backend clamps gains at 0.)
    let previous = 1;
    for (let d = 0; d <= 15000; d += 50) {
      const gain = distanceAttenuation(d, 15000);
      expect(gain).toBeLessThanOrEqual(previous + 1e-4);
      expect(gain).toBeGreaterThanOrEqual(-1e-4);
      previous = gain;
    }

    // Between keys the curve is the engine's cubic Hermite: at 2.5% of the range it sits well between 1 and 0.22.
    const mid = distanceAttenuation(375, 15000);
    expect(mid).toBeGreaterThan(0.4);
    expect(mid).toBeLessThan(0.7);
  });

  it("matches the falloff the engine editor evaluates for Vast's events", () => {
    // `ResourceLibrary.Get<SoundEvent>( "sound/weapons/autocannon.fire.sound" ).Falloff.Evaluate( t )`, read from the
    // running engine editor through editor CLI.
    const measured: Array<[number, number]> = [
      [0, 1], [0.0125, 0.8736719], [0.025, 0.620625], [0.05, 0.22], [0.1, 0.09733333], [0.15, 0.05133328],
      [0.2, 0.04], [0.5, 0.008593749], [0.9, -3.125146e-5], [0.99, -1.1622906e-6], [1, 0],
    ];
    const falloff = parseSoundEvent(AUTOCANNON).falloff;
    for (const [t, value] of measured) {
      expect(falloff.evaluate(t)).toBeCloseTo(value, 6);
      expect(distanceAttenuation(t * 5000, 5000, falloff)).toBeCloseTo(value, 6);
    }
  });

  it("uses a custom falloff and guards a zero range", () => {
    const linear = new Curve([Curve.frame(0, 1, 0, 0, 3), Curve.frame(1, 0)]);
    expect(distanceAttenuation(250, 1000, linear)).toBeCloseTo(0.75, 6);
    expect(distanceAttenuation(10, 0, linear)).toBe(0);
  });

  it("absorbs a little in air and eases spatialization near the head", () => {
    expect(airAbsorption(0)).toBe(1);
    expect(airAbsorption(15000)).toBeCloseTo(Math.exp(-0.000084 * 15000 * 0.0254), 9);
    expect(airAbsorption(15000)).toBeGreaterThan(0.96);

    expect(spatialBlend(1, 1, 500)).toBe(1);
    expect(spatialBlend(1, 0, 500)).toBe(0);
    expect(spatialBlend(1, 1, 0.5)).toBe(0);
    expect(spatialBlend(1, 1, 16.5)).toBeCloseTo(0.5, 6);
    expect(spatialBlend(0.5, 1, 100)).toBe(0.5);
  });
});

describe("Mixer", () => {
  it("builds the engine's default tree", () => {
    expect(Mixer.master.name).toBe("Master");
    expect(Mixer.master.getChildren().map((m) => m.name)).toEqual(["Music", "Game", "UI", "Voice"]);
    expect(Mixer.default.name).toBe("Game");
    expect(Mixer.voice.name).toBe("Voice");
    expect(Mixer.findMixerByName("ui")).toBe(Mixer.findMixerByName("UI"));
    expect(Mixer.findMixerByName("music")!.spatializing).toBe(0);
    expect(Mixer.findMixerByName("game")!.spatializing).toBe(1);
    expect(Mixer.findMixerByName("nope")).toBeNull();
  });

  it("multiplies volumes down the tree with the player's preferences", () => {
    const game = Mixer.findMixerByName("Game")!;
    const music = Mixer.findMixerByName("Music")!;
    Mixer.master.volume = 0.5;
    game.volume = 0.8;
    AudioPreferences.masterVolume = 0.9;
    AudioPreferences.gameVolume = 0.5;
    expect(game.outputVolume).toBeCloseTo(0.4, 6);
    expect(game.effectiveVolume()).toBeCloseTo(0.9 * 0.5 * 0.8 * 0.5, 6);
    expect(music.effectiveVolume()).toBeCloseTo(0.9 * 0.5, 6);

    // The editor ignores the player's mixer preferences, like the engine.
    Game.isEditor = true;
    expect(game.outputVolume).toBeCloseTo(0.8, 6);

    game.volume = 4;
    expect(game.volume).toBe(1);
  });

  it("mutes through parents and solos", () => {
    const game = Mixer.findMixerByName("Game")!;
    const ui = Mixer.findMixerByName("UI")!;
    const child = game.addChild();
    child.name = "Weapons";

    Mixer.master.mute = true;
    expect(child.effectiveVolume()).toBe(0);
    Mixer.master.mute = false;

    game.solo = true;
    expect(Mixer.anySolo(Mixer.master)).toBe(true);
    expect(child.shouldMixVoices()).toBe(true);
    expect(ui.shouldMixVoices()).toBe(false);
    expect(Mixer.master.shouldMixVoices()).toBe(false);
  });

  it("loads a project's Mixer.config and round-trips it", () => {
    Mixer.loadFromSettings({
      Mixers: {
        Guid: "11111111-1111-1111-1111-111111111111",
        Name: "Master",
        Volume: 0.9,
        Children: [
          { Guid: "22222222-2222-2222-2222-222222222222", Name: "Music", Volume: 0.6 },
          { Guid: "33333333-3333-3333-3333-333333333333", Name: "Effects", IsDefault: true, MaxVoices: 12, Processors: [{ __type: "Sandbox.Audio.LowPassProcessor" }] },
        ],
      },
    });

    expect(Mixer.master.volume).toBeCloseTo(0.9, 6);
    expect(Mixer.default.name).toBe("Effects");
    expect(Mixer.default.maxVoices).toBe(12);
    expect(Mixer.findMixerByName("Music")!.spatializing).toBe(0);
    expect(Mixer.voice.name).toBe("Voice");
    expect(Mixer.findMixerByGuid("33333333-3333-3333-3333-333333333333")).toBe(Mixer.default);
    expect(new MixerHandle("whatever", "22222222-2222-2222-2222-222222222222").get()!.name).toBe("Music");

    const json = Mixer.master.serialize();
    expect(json.Children!.map((c) => c.Name)).toEqual(["Music", "Effects", "Voice"]);
    expect(json.Children![1].IsDefault).toBe(true);
    expect(json.Children![1].Processors).toHaveLength(1);

    Mixer.loadFromSettings({ Mixers: { Name: "Master" } });
    expect(Mixer.default).toBe(Mixer.master);
    Mixer.loadFromSettings(null);
    expect(Mixer.default.name).toBe("Game");
  });

  it("references mixers by handle", () => {
    const ui = MixerHandle.from({ Name: "UI", Id: "00000000-0000-0000-0000-000000000000" });
    expect(ui.name).toBe("ui");
    expect(ui.get()).toBe(Mixer.findMixerByName("UI"));
    expect(MixerHandle.from("unknown").get(Mixer.master)).toBe(Mixer.master);
    expect(MixerHandle.none.getOrDefault()).toBe(Mixer.default);
    expect(MixerHandle.codec.write(MixerHandle.codec.read({ Name: "music", Id: Mixer.findMixerByName("music")!.id }, null))).toEqual({ Name: "music", Id: Mixer.findMixerByName("music")!.id });
  });
});

describe("WAV headers", () => {
  it("reads the format and the cue loop like the engine's SoundData", () => {
    expect(readWavInfo(wav({ rate: 44100 }))).toMatchObject({ format: 1, channels: 2, sampleRate: 44100, bitsPerSample: 16, loopStart: -1, loopEnd: 0 });
    expect(readWavInfo(wav({ cue: 100 }))).toMatchObject({ loopStart: 100, loopEnd: 0 });
    expect(readWavInfo(wav({ cue: 100, loopLength: 50 }))).toMatchObject({ loopStart: 100, loopEnd: 150 });
    expect(readWavInfo(new ArrayBuffer(4))).toBeNull();
    expect(readWavInfo(new TextEncoder().encode("ID3 not a wav file").buffer)).toBeNull();
  });
});

describe("Sound without audio", () => {
  it("is a harmless no-op, as on the dedicated server", () => {
    expect(Sound.backend).toBeNull();
    const handle = Sound.play("ui.hover");
    expect(handle).toBe(SoundHandle.empty);
    expect(handle!.isStopped).toBe(true);
    handle!.volume = 0.5;
    handle!.position = new Vector3(1, 2, 3);
    handle!.stop(1);
    expect(Sound.play("anything", new Vector3(1, 0, 0))!.isValid).toBe(false);
    expect(Sound.playFile("sound/a.wav")!.isValid).toBe(false);
    Sound.stopAll(0.5);
    Sound.preload("ui.hover");
    Sound.update();
    expect(SoundHandle._active).toHaveLength(0);

    const go = new GameObject(true, "Speaker", null);
    expect(go.playSound("ui.hover")!.isValid).toBe(false);
    go.stopAllSounds(0.1);
  });

  it("lets stop(0) cut a sound that is already fading out", () => {
    const released: SoundHandle[] = [];
    const previousBackend = Sound.backend;
    Sound.backend = {
      start: () => {},
      release: (handle) => released.push(handle),
      getTime: () => 0,
      setTime: () => {},
      preload: () => {},
      update: () => {
        for (const handle of SoundHandle._active)
          handle._preTick(RealTime.now);
        SoundHandle._compact();
      },
    };

    try {
      const handle = new SoundHandle();
      handle.listenLocal = true;
      handle.stop(2);
      expect(handle.finished).toBe(false);
      expect(handle.isFadingOut).toBe(true);

      Sound.stopAll(0);
      expect(handle.finished).toBe(true);
      Sound.update();
      expect(handle.isStopped).toBe(true);
      expect(released).toEqual([handle]);
      expect(SoundHandle._active).toHaveLength(0);
    } finally {
      SoundHandle._shutdown();
      Sound.backend = previousBackend;
    }
  });

  it("keeps the listener transform", () => {
    Sound.listener = new Transform(new Vector3(1, 2, 3), Rotation.from(0, 90, 0));
    expect(Sound.listener.position).toEqual(new Vector3(1, 2, 3));
    expect(Sound.listener.rotation.forward.y).toBeCloseTo(1, 6);
  });
});
