import { Game } from "../core/game.ts";
import { Guid } from "../core/guid.ts";
import { Log } from "../core/log.ts";
import type { ValueCodec } from "../core/type-library.ts";

/**
 * The player's volume preferences (engine `Sound.MasterVolume` and `Preferences.MusicVolume` / `GameVolume` /
 * `VoipVolume`), 0-1 each. The music, game and voice levels scale the mixers with those names, outside the editor,
 * the way engine applies them in `Mixer.FinishMixing`; the master level scales the final output. The browser audio
 * backend persists them per user.
 */
export const AudioPreferences = {
  /** Global output level (engine `Sound.MasterVolume`). */
  masterVolume: 1,

  /** Level of the mixer named "Music". */
  musicVolume: 1,

  /** Level of the mixer named "Game". */
  gameVolume: 1,

  /** Level of the mixer named "Voice". */
  voipVolume: 1,
};

/** One metering sample of a mixer's output (engine `AudioMeter.Frame`). */
export interface AudioMeterFrame {
  /** Peak level of the left channel over the last block, 0-1 (above 1 clips). */
  maxLevelLeft: number;
  /** Peak level of the right channel over the last block. */
  maxLevelRight: number;
  /** The louder of the two channels. */
  readonly maxLevel: number;
  /** Voices mixed into the mixer this frame (over-limit voices are not counted). */
  voiceCount: number;
}

/**
 * A mixer's output meter (engine `AudioMeter`). The audio backend fills {@link current} in place each frame while
 * metering is enabled; voice counts are always kept.
 */
export class AudioMeter {
  /** The latest frame, updated in place. */
  readonly current: AudioMeterFrame = {
    maxLevelLeft: 0,
    maxLevelRight: 0,
    get maxLevel(): number {
      return Math.max(this.maxLevelLeft, this.maxLevelRight);
    },
    voiceCount: 0,
  };
}

/** the engine JSON form of a mixer (`Mixer.Serialize`), as `ProjectSettings/Mixer.config` stores the tree. */
export interface MixerJson {
  /** {@link Mixer.id}. */
  Guid?: string;
  /** {@link Mixer.name}. */
  Name?: string;
  /** {@link Mixer.volume}. */
  Volume?: number;
  /** {@link Mixer.mute}. */
  Mute?: boolean;
  /** {@link Mixer.solo}. */
  Solo?: boolean;
  /** {@link Mixer.spatializing}. */
  Spatializing?: number;
  /** Legacy misspelling of `Spatializing`. */
  Spacializing?: number;
  /** {@link Mixer.maxVoices}. */
  MaxVoices?: number;
  /** {@link Mixer.distanceAttenuation}. */
  DistanceAttenuation?: number;
  /** {@link Mixer.occlusion}. */
  Occlusion?: number;
  /** {@link Mixer.reverb}. */
  Reverb?: number;
  /** {@link Mixer.airAbsorption}. */
  AirAbsorption?: number;
  /** Legacy: false zeroes occlusion. */
  OcclusionEnabled?: boolean;
  /** Legacy: false zeroes reverb. */
  ReverbEnabled?: boolean;
  /** Marks {@link Mixer.default}. */
  IsDefault?: boolean;
  /** DSP processors, kept as-is. */
  Processors?: unknown[];
  /** Child mixers. */
  Children?: MixerJson[];
  /** Anything else (occlusion tags...), ignored. */
  [key: string]: unknown;
}

/**
 * A node of the mixing tree (engine `Sandbox.Audio.Mixer`, ported from upstream engine
 * `engine/Sandbox.Engine/Systems/Audio/Mixer*.cs`, MIT): scales its voices and child mixers by {@link volume}, can be
 * muted or soloed and caps how many voices it plays at once. Sounds pick a mixer through
 * {@link SoundHandle.targetMixer} (or the event's default mixer); everything else plays on {@link Mixer.default}.
 * This is the data side; the browser backend mirrors the tree as Web Audio gain buses. DSP processors are kept for
 * saving but not run.
 */
export class Mixer {
  /** The root mixer: every other mixer feeds it (engine `Mixer.Master`). */
  static master: Mixer;

  /** Where sounds without a target mixer play (engine `Mixer.Default`). */
  static default: Mixer;

  /** The voice chat mixer (engine `Mixer.Voice`). */
  static voice: Mixer;

  /** Bumped when the tree changes shape, so backends rebuild their buses. */
  static version = 0;

  /** Unique id, for lookups and saving. */
  id: Guid = Guid.newGuid();

  /** Display name; lookups by name ignore case. */
  name = "";

  /** Muted mixers (and their children) play nothing. */
  mute = false;

  /** When any mixer is soloed, only soloed mixers (and their children) play their voices. */
  solo = false;

  /** Most voices this mixer plays at once; the newest win, older ones are silenced until a slot frees up. */
  maxVoices = 64;

  /** 0 plays sounds unspatialized out of both speakers, 1 fully spatializes them. */
  spatializing = 1;

  /** How much sounds get quieter over distance (engine keeps it for the editor; the falloff curve decides). */
  distanceAttenuation = 1;

  /** How much sounds can be occluded (occlusion is not simulated in the browser). */
  occlusion = 1;

  /** How much reverb is applied (reverb is not simulated in the browser). */
  reverb = 1;

  /** How much the air absorbs energy over distance. */
  airAbsorption = 1;

  /** The output meter. */
  readonly meter = new AudioMeter();

  /** DSP processors as loaded, kept so the tree saves back unchanged. */
  processors: unknown[] = [];

  /** @internal Voices ranked on this mixer during the backend's current update (voice limiting). */
  _rank = 0;

  /** The output level, 0-1. */
  private _volume = 1;

  /** Parent mixer, or null for the master. */
  private parent: Mixer | null;

  /** Child mixers in order. */
  private readonly children: Mixer[] = [];

  /** A mixer under `parent` (null makes a root). Use {@link addChild} to grow the tree. */
  constructor(parent: Mixer | null = null) {
    this.parent = parent;
  }

  /** Output level, clamped to 0-1. */
  get volume(): number {
    return this._volume;
  }

  set volume(value: number) {
    this._volume = Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
  }

  /** True for the root mixer. */
  get isMaster(): boolean {
    return this.parent === null;
  }

  /** Number of direct children. */
  get childCount(): number {
    return this.children.length;
  }

  /** The parent mixer, or null for the master. */
  get parentMixer(): Mixer | null {
    return this.parent;
  }

  /** Add a new child mixer and return it. */
  addChild(): Mixer {
    const child = new Mixer(this);
    this.children.push(child);
    Mixer.version++;
    return child;
  }

  /** Remove this mixer (and its children) from the tree. */
  destroy(): void {
    const parent = this.parent;
    if (!parent)
      return;

    const index = parent.children.indexOf(this);
    if (index >= 0)
      parent.children.splice(index, 1);

    this.parent = null;
    Mixer.version++;
  }

  /** A copy of the child list. */
  getChildren(): Mixer[] {
    return this.children.slice();
  }

  /** @internal The live child list, for allocation-free walks. */
  get _children(): readonly Mixer[] {
    return this.children;
  }

  /** True when `mixer` is an ancestor of this one. */
  isDescendantOf(mixer: Mixer): boolean {
    for (let p = this.parent; p; p = p.parent)
      if (p === mixer)
        return true;

    return false;
  }

  /** Muted itself or through a parent. */
  isMuted(): boolean {
    for (let m: Mixer | null = this; m; m = m.parent)
      if (m.mute)
        return true;

    return false;
  }

  /** Soloed itself or through a parent. */
  isSolo(): boolean {
    for (let m: Mixer | null = this; m; m = m.parent)
      if (m.solo)
        return true;

    return false;
  }

  /** True when `mixer` or any mixer under it is soloed. */
  static anySolo(mixer: Mixer): boolean {
    if (mixer.solo)
      return true;

    for (const child of mixer.children)
      if (Mixer.anySolo(child))
        return true;

    return false;
  }

  /** Whether this mixer mixes its own voices: not muted, and soloed when anything is (engine `ShouldMixVoices`). */
  shouldMixVoices(anySolo = Mixer.anySolo(Mixer.master)): boolean {
    if (this.isMuted())
      return false;

    return anySolo ? this.isSolo() : true;
  }

  /**
   * The gain this mixer applies to everything it outputs: {@link volume} times the player's preference for the
   * mixers named Music, Game and Voice (outside the editor, as the engine does).
   */
  get outputVolume(): number {
    let volume = this._volume;
    if (!Game.isEditor) {
      const name = this.name.toLowerCase();
      if (name === "music")
        volume *= AudioPreferences.musicVolume;
      else if (name === "game")
        volume *= AudioPreferences.gameVolume;
      else if (name === "voice")
        volume *= AudioPreferences.voipVolume;
    }

    return volume;
  }

  /**
   * The gain a voice on this mixer gets before its own volume and attenuation: every {@link outputVolume} up the
   * tree, the master preference, and 0 when the mixer does not mix its voices (muted, or not soloed).
   */
  effectiveVolume(anySolo = Mixer.anySolo(Mixer.master)): number {
    if (!this.shouldMixVoices(anySolo))
      return 0;

    let volume = AudioPreferences.masterVolume;
    for (let m: Mixer | null = this; m; m = m.parent)
      volume *= m.outputVolume;

    return volume;
  }

  /** Stop every sound playing on this mixer, fading over `fade` seconds. */
  stopAll(fade = 0): void {
    Mixer.stopAllHook?.(fade, this);
  }

  /** @internal Set by the sound system so {@link stopAll} reaches the handles without an import cycle. */
  static stopAllHook: ((fade: number, mixer: Mixer) => void) | null = null;

  /** the engine JSON form, children included. */
  serialize(): MixerJson {
    const json: MixerJson = {
      Guid: this.id,
      Name: this.name,
      Volume: this._volume,
      Mute: this.mute,
      Solo: this.solo,
      Spatializing: this.spatializing,
      MaxVoices: this.maxVoices,
      DistanceAttenuation: this.distanceAttenuation,
      Occlusion: this.occlusion,
      Reverb: this.reverb,
      AirAbsorption: this.airAbsorption,
    };

    if (Mixer.default === this)
      json.IsDefault = true;

    json.Processors = this.processors.slice();
    json.Children = this.children.map((c) => c.serialize());
    return json;
  }

  /** Fill from the engine JSON form, replacing the children (engine `Mixer.Deserialize`). */
  deserialize(json: MixerJson): void {
    this.id = typeof json.Guid === "string" ? Guid.normalize(json.Guid) : this.id;
    this.name = typeof json.Name === "string" ? json.Name : "Unnammed Mixer";
    this.volume = numberOr(json.Volume, 1);
    this.mute = json.Mute === true;
    this.solo = json.Solo === true;

    // Music and UI default to plain 2D playback, like the engine.
    const is2d = this.name === "Music" || this.name === "UI";
    this.spatializing = numberOr(json.Spatializing ?? json.Spacializing, is2d ? 0 : 1);
    this.distanceAttenuation = numberOr(json.DistanceAttenuation, is2d ? 0 : 1);
    this.occlusion = numberOr(json.Occlusion, is2d ? 0 : 1);
    this.reverb = numberOr(json.Reverb, 1);
    this.airAbsorption = numberOr(json.AirAbsorption, is2d ? 0 : 1);
    if (json.OcclusionEnabled === false)
      this.occlusion = 0;

    if (json.ReverbEnabled === false)
      this.reverb = 0;

    this.maxVoices = Math.trunc(numberOr(json.MaxVoices, 64));
    this.children.length = 0;
    Mixer.version++;

    if (json.IsDefault === true)
      Mixer.default = this;

    if (Array.isArray(json.Children))
      for (const child of json.Children)
        if (child && typeof child === "object")
          this.addChild().deserialize(child);

    this.processors = Array.isArray(json.Processors) ? json.Processors.slice() : [];
    if (this.processors.length > 0)
      Log.info(`Mixer ${this.name}: ${this.processors.length} DSP processor(s) are kept but not run in the browser`);
  }

  /** Rebuild the engine's default tree: Master with Music, Game (the default), UI and Voice. */
  static resetToDefault(): void {
    const master = new Mixer(null);
    master.name = "Master";

    const music = master.addChild();
    music.name = "Music";
    make2d(music);

    const game = master.addChild();
    game.name = "Game";

    const ui = master.addChild();
    ui.name = "UI";
    make2d(ui);

    const voice = master.addChild();
    voice.name = "Voice";

    Mixer.master = master;
    Mixer.default = game;
    Mixer.voice = voice;
    Mixer.version++;
  }

  /**
   * Load a project's mixer tree: the engine `Mixer.config` shape (`{ "Mixers": { ...master... } }`) or a bare master
   * object. Null or invalid settings keep the default tree. A missing Voice mixer is added.
   */
  static loadFromSettings(settings: unknown): void {
    Mixer.resetToDefault();
    const root = settings && typeof settings === "object" ? ((settings as { Mixers?: unknown }).Mixers ?? settings) : null;
    if (!root || typeof root !== "object" || Array.isArray(root))
      return;

    // A tree that marks no mixer IsDefault sends unassigned sounds to the master, like the engine.
    const resetDefault = Mixer.default;
    const master = new Mixer(null);
    master.deserialize(root as MixerJson);
    Mixer.master = master;
    if (Mixer.default === resetDefault)
      Mixer.default = master;

    let voice = Mixer.findMixerByName("Voice");
    if (!voice) {
      voice = master.addChild();
      voice.name = "Voice";
    }

    Mixer.voice = voice;
    Mixer.version++;
  }

  /** The mixer called `name` (ignoring case) anywhere in the tree, or null. */
  static findMixerByName(name: string | null | undefined, target: Mixer | null = Mixer.master): Mixer | null {
    if (!target || !name)
      return null;

    if (target.name.toLowerCase() === name.toLowerCase())
      return target;

    for (const child of target.children) {
      const found = Mixer.findMixerByName(name, child);
      if (found)
        return found;
    }

    return null;
  }

  /** The mixer with id `id` anywhere in the tree, or null. */
  static findMixerByGuid(id: Guid | null | undefined, target: Mixer | null = Mixer.master): Mixer | null {
    if (!target || !id || Guid.isEmpty(id))
      return null;

    if (target.id === Guid.normalize(id))
      return target;

    for (const child of target.children) {
      const found = Mixer.findMixerByGuid(id, child);
      if (found)
        return found;
    }

    return null;
  }
}

/** Turn off the spatial simulation for a 2D mixer (Music, UI). */
function make2d(mixer: Mixer): void {
  mixer.spatializing = 0;
  mixer.distanceAttenuation = 0;
  mixer.occlusion = 0;
  mixer.reverb = 0;
  mixer.airAbsorption = 0;
}

/** `value` when it is a finite number, else `fallback`. */
function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * A reference to a mixer by id and name (engine `MixerHandle`), as sound events and sound components store it. Resolves
 * by id first, then by name, so references survive a mixer tree being recreated. Equality ignores name case.
 */
export class MixerHandle {
  /** Lowercase mixer name. */
  readonly name: string;

  /** Mixer id, or the empty guid. */
  readonly id: Guid;

  /** A handle by name and optional id. */
  constructor(name = "", id: Guid = Guid.empty) {
    this.name = name.toLowerCase();
    this.id = Guid.normalize(id);
  }

  /** The handle with no mixer (resolves to the fallback). */
  static readonly none = new MixerHandle("unknown");

  /** A handle for a mixer, a name, or engine JSON (`"ui"` or `{ "Name": "ui", "Id": "..." }`). */
  static from(value: unknown): MixerHandle {
    if (value instanceof MixerHandle)
      return value;

    if (value instanceof Mixer)
      return new MixerHandle(value.name, value.id);

    if (typeof value === "string")
      return new MixerHandle(value, Mixer.findMixerByName(value)?.id ?? Guid.empty);

    if (value && typeof value === "object") {
      const json = value as { Name?: unknown; Id?: unknown };
      return new MixerHandle(typeof json.Name === "string" ? json.Name : "", typeof json.Id === "string" ? json.Id : Guid.empty);
    }

    return MixerHandle.none;
  }

  /** The mixer: by id, then by name, else `fallback`. */
  get(fallback: Mixer | null = null): Mixer | null {
    return Mixer.findMixerByGuid(this.id) ?? Mixer.findMixerByName(this.name) ?? fallback;
  }

  /** The mixer, or the default (else the master). */
  getOrDefault(): Mixer {
    return this.get(Mixer.default ?? Mixer.master) as Mixer;
  }

  /** True when both name the same mixer. */
  equals(other: MixerHandle): boolean {
    return this.name === other.name;
  }

  /** The name. */
  toString(): string {
    return this.name;
  }

  /** the engine JSON form. */
  toJson(): { Name: string; Id: Guid } {
    return { Name: this.name || "unknown", Id: this.id };
  }

  /** Property codec: reads and writes the engine JSON form. */
  static readonly codec: ValueCodec = {
    read: (json) => MixerHandle.from(json),
    write: (value) => (value instanceof MixerHandle ? value.toJson() : value),
  };
}

Mixer.resetToDefault();
