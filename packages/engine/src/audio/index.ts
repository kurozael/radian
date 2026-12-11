// Isomorphic audio API (engine Sound, SoundHandle, SoundEvent data, Mixer, sound components). The browser backend that
// makes it audible is web-audio.ts, installed by "@radianengine/engine/client"; without it every call is a no-op.
export { RangedFloat, RangeType } from "./ranged-float.ts";
export { AudioPreferences, AudioMeter, Mixer, MixerHandle, type AudioMeterFrame, type MixerJson } from "./mixer.ts";
export {
  AIR_ABSORPTION,
  DEFAULT_FADEIN,
  DEFAULT_FADEOUT,
  DEFAULT_FALLOFF,
  INCHES_TO_METERS,
  NEAR_FIELD_DISTANCE,
  airAbsorption,
  distanceAttenuation,
  spatialBlend,
} from "./attenuation.ts";
export { SoundSelectionMode, nextSound, parseSoundEvent, soundEventData, type SoundEventData } from "./sound-event.ts";
export { SoundFile, readWavInfo, STREAM_COMPRESSED_BYTES, STREAM_PCM_BYTES, type WavInfo } from "./sound-file.ts";
export { SoundIndex } from "./sound-index.ts";
export { SoundHandle, type SoundBackend } from "./sound-handle.ts";
export { Sound, ListenerState, type AudioBackend } from "./sound.ts";
export { BaseSoundComponent, SoundPointComponent, SoundBoxComponent, AudioListener } from "./sound-components.ts";
export { SoundSystem } from "./sound-system.ts";
