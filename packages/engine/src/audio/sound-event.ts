import { Curve, type CurveJson } from "../math/curve.ts";
import { ResourceLibrary } from "../resources/resource-library.ts";
import { SoundEvent } from "../resources/assets.ts";
import { DEFAULT_FALLOFF } from "./attenuation.ts";
import { MixerHandle } from "./mixer.ts";
import { RangedFloat } from "./ranged-float.ts";

/** How a sound event picks among its sounds (engine `SoundEvent.SoundSelectionMode`). */
export enum SoundSelectionMode {
  /** Each play takes the next sound, wrapping around. */
  Forward = 1,
  /** Each play takes the previous sound, wrapping around. */
  Backward = 2,
  /** A random sound each play. */
  Random = 3,
  /** A random sound, never the same one twice in a row. */
  RandomExclusive = 4,
}

/** Everything a `.sound` file says, parsed (engine `SoundEvent`'s properties). */
export interface SoundEventData {
  /** A 2D sound: played at the listener, unattenuated, on the UI mixer unless it names another (engine `UI`). */
  readonly ui: boolean;
  /** Volume per play. */
  readonly volume: RangedFloat;
  /** Pitch per play (1 is unchanged; also changes speed). */
  readonly pitch: RangedFloat;
  /** How {@link sounds} is picked from. */
  readonly selectionMode: SoundSelectionMode;
  /** Audio file paths, normalized. */
  readonly sounds: readonly string[];
  /** Whether geometry may occlude it. */
  readonly occlusionEnabled: boolean;
  /** Whether it feeds room reverb. */
  readonly reverbEnabled: boolean;
  /** Whether air absorbs it over distance. */
  readonly airAbsorption: boolean;
  /** Whether it fades out over {@link distance}. */
  readonly distanceAttenuation: boolean;
  /** How far away it can be heard, in world units. */
  readonly distance: number;
  /** Gain over distance / {@link distance}. */
  readonly falloff: Curve;
  /** The mixer it plays on when the caller does not pick one. */
  readonly defaultMixer: MixerHandle;
}

/** A boolean field, or `fallback` when absent. */
function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/** A selection mode from its engine name or number. */
function selectionMode(value: unknown): SoundSelectionMode {
  if (typeof value === "number" && SoundSelectionMode[value] !== undefined)
    return value;

  if (typeof value === "string") {
    const mode = (SoundSelectionMode as unknown as Record<string, number>)[value];
    if (typeof mode === "number")
      return mode;
  }

  return SoundSelectionMode.Random;
}

/** Parse a `.sound` file's JSON with the engine's defaults for anything missing (legacy `Occlusion` / `Reflections` included). */
export function parseSoundEvent(json: unknown): SoundEventData {
  const j = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  const sounds = Array.isArray(j.Sounds) ? j.Sounds.filter((s): s is string => typeof s === "string" && s !== "").map((s) => ResourceLibrary.normalizePath(s)) : [];
  const distance = typeof j.Distance === "number" && Number.isFinite(j.Distance) ? j.Distance : 15000;

  return {
    ui: bool(j.UI, false),
    volume: RangedFloat.parse(j.Volume ?? 1, 1),
    pitch: RangedFloat.parse(j.Pitch ?? 1, 1),
    selectionMode: selectionMode(j.SelectionMode),
    sounds,
    occlusionEnabled: bool(j.OcclusionEnabled ?? j.Occlusion, true),
    reverbEnabled: bool(j.ReverbEnabled ?? j.Reflections, true),
    airAbsorption: bool(j.AirAbsorption, true),
    distanceAttenuation: bool(j.DistanceAttenuation, true),
    distance,
    falloff: j.Falloff === undefined || j.Falloff === null ? DEFAULT_FALLOFF : Curve.from(j.Falloff as CurveJson),
    defaultMixer: MixerHandle.from(j.DefaultMixer),
  };
}

/** Parsed data plus selection state for one loaded event. */
interface EventState {
  /** The resource version the data was parsed from. */
  version: number;
  /** The settings object the data was parsed from. */
  settings: unknown;
  /** Parsed fields. */
  data: SoundEventData;
  /** Engine `SoundEvent.InputIndex`: the last pick, for Forward / Backward / RandomExclusive. */
  inputIndex: number;
}

/** Parsed state per event, rebuilt when the resource reloads. */
const states = new WeakMap<SoundEvent, EventState>();

/** The event's state, parsed from its JSON (`SoundEvent.settings`) on first use and after a reload. */
function stateOf(event: SoundEvent): EventState {
  let state = states.get(event);
  if (!state || state.version !== event.version || state.settings !== event.settings) {
    state = { version: event.version, settings: event.settings, data: parseSoundEvent(event.settings), inputIndex: state?.inputIndex ?? 0 };
    states.set(event, state);
  }

  return state;
}

/** The parsed fields of a loaded sound event. */
export function soundEventData(event: SoundEvent): SoundEventData {
  return stateOf(event).data;
}

/** A uniform integer in `[min, max]` (engine `Random.Int`). */
function randomInt(min: number, max: number, random: () => number): number {
  return min + Math.min(max - min, Math.floor(random() * (max - min + 1)));
}

/**
 * The sound file to play next (engine `SoundEvent.GetNextSound`, kept bit-for-bit including its order of reading and
 * advancing the index), or null when the event has none.
 */
export function nextSound(event: SoundEvent, random: () => number = Math.random): string | null {
  const state = stateOf(event);
  const sounds = state.data.sounds;
  const count = sounds.length;
  if (count === 0)
    return null;

  if (count === 1)
    return sounds[0];

  let index = state.inputIndex;
  const maxIndex = count - 1;
  switch (state.data.selectionMode) {
    case SoundSelectionMode.Forward:
      index = index + 1 > maxIndex ? 0 : index + 1;
      break;

    case SoundSelectionMode.Backward:
      index = index - 1 < 0 ? maxIndex : index - 1;
      break;

    case SoundSelectionMode.Random:
      index = randomInt(0, maxIndex, random);
      state.inputIndex = index;
      break;

    case SoundSelectionMode.RandomExclusive:
      index = randomInt(0, maxIndex, random);
      if (index === state.inputIndex)
        index = index + 1 > maxIndex ? 0 : index + 1;

      state.inputIndex = index;
      break;
  }

  const sound = sounds[Math.min(state.inputIndex, maxIndex)];
  state.inputIndex = index;
  return sound;
}

declare module "../resources/assets.ts" {
  /** Engine `SoundEvent` properties, read from the `.sound` file (see {@link soundEventData}). */
  interface SoundEvent {
    /** Is this sound 2D (engine `UI`). */
    readonly ui: boolean;
    /** Volume range per play (engine `Volume`; {@link SoundEvent.volume} is its midpoint). */
    readonly volumeRange: RangedFloat;
    /** Pitch range per play (engine `Pitch`; {@link SoundEvent.pitch} is its midpoint). */
    readonly pitchRange: RangedFloat;
    /** How a sound is picked from the list. */
    readonly selectionMode: SoundSelectionMode;
    /** Whether geometry may occlude it. */
    readonly occlusionEnabled: boolean;
    /** Whether it feeds room reverb. */
    readonly reverbEnabled: boolean;
    /** Whether air absorbs it over distance. */
    readonly airAbsorption: boolean;
    /** Whether it fades out over distance. */
    readonly distanceAttenuation: boolean;
    /** How many units it can be heard from. */
    readonly distance: number;
    /** The falloff curve over distance / range. */
    readonly falloff: Curve;
    /** The mixer it plays on when none is given. */
    readonly defaultMixer: MixerHandle;
  }
}

/** Expose the parsed fields on every SoundEvent with the engine's (camelCased) names. */
function defineEventProperty<K extends keyof SoundEventData>(name: string, key: K): void {
  Object.defineProperty(SoundEvent.prototype, name, {
    configurable: true,
    get(this: SoundEvent): SoundEventData[K] {
      return soundEventData(this)[key];
    },
  });
}

defineEventProperty("ui", "ui");
defineEventProperty("volumeRange", "volume");
defineEventProperty("pitchRange", "pitch");
defineEventProperty("selectionMode", "selectionMode");
defineEventProperty("occlusionEnabled", "occlusionEnabled");
defineEventProperty("reverbEnabled", "reverbEnabled");
defineEventProperty("airAbsorption", "airAbsorption");
defineEventProperty("distanceAttenuation", "distanceAttenuation");
defineEventProperty("distance", "distance");
defineEventProperty("falloff", "falloff");
defineEventProperty("defaultMixer", "defaultMixer");
