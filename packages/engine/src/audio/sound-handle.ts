import { Game } from "../core/game.ts";
import { isValid, type GameObject } from "../core/gameobject.ts";
import type { Scene } from "../core/scene.ts";
import { RealTime } from "../core/time.ts";
import type { Curve } from "../math/curve.ts";
import { Rotation } from "../math/rotation.ts";
import { Transform } from "../math/transform.ts";
import { Vector3 } from "../math/vector3.ts";
import { DEFAULT_FADEIN, DEFAULT_FADEOUT, DEFAULT_FALLOFF } from "./attenuation.ts";
import { Mixer } from "./mixer.ts";
import type { SoundEventData } from "./sound-event.ts";
import type { SoundFile } from "./sound-file.ts";

/** Bits for properties a caller set explicitly, so an event that finishes loading later does not override them. */
const OVERRIDE = {
  /** {@link SoundHandle.distance}. */
  distance: 1,
  /** {@link SoundHandle.falloff}. */
  falloff: 2,
  /** {@link SoundHandle.targetMixer}. */
  targetMixer: 4,
  /** {@link SoundHandle.listenLocal}. */
  listenLocal: 8,
  /** {@link SoundHandle.distanceAttenuation}. */
  distanceAttenuation: 16,
  /** {@link SoundHandle.airAbsorption}. */
  airAbsorption: 32,
  /** {@link SoundHandle.occlusionEnabled}. */
  occlusion: 64,
  /** {@link SoundHandle.reverbEnabled}. */
  reverb: 128,
} as const;

/** What the audio backend does with handles. Set on {@link SoundHandle.backend} by the client; null plays nothing. */
export interface SoundBackend {
  /** A handle has its sound file: load it and start a voice when ready. */
  start(handle: SoundHandle): void;
  /** A handle was disposed: free its voice. */
  release(handle: SoundHandle): void;
  /** Playback position of a handle's voice in seconds. */
  getTime(handle: SoundHandle): number;
  /** Move a handle's voice to `seconds`. */
  setTime(handle: SoundHandle, seconds: number): void;
}

/** Live handles, oldest first (engine `SoundHandle.active`). Compacted by the audio update. */
const active: SoundHandle[] = [];

/**
 * A playing sound (engine `SoundHandle`, ported from upstream engine `engine/Sandbox.Engine/Systems/Audio/SoundHandle*.cs`,
 * MIT): move it, change its volume or pitch, follow a GameObject, stop it with a fade. Returned by `Sound.play`.
 * The handle stays valid until it finishes (or is stopped) and the next audio update disposes it; then
 * {@link isStopped} is true. Writes are cheap field sets; the audio backend reads them once per frame.
 */
export class SoundHandle {
  /** The audio backend, or null on the dedicated server and in tests without audio. */
  static backend: SoundBackend | null = null;

  /** A shared, already-stopped handle returned where engine returns `SoundHandle.Empty` (no audio). */
  static get empty(): SoundHandle {
    emptyHandle ??= new SoundHandle(true);
    return emptyHandle;
  }

  /** A debug name: the sound file's resource name, `ship.warp.begin` (engine `SoundHandle.Name`). */
  name = "";

  /** Volume, multiplied into everything else (the event's volume is already applied). */
  volume = 1;

  /** Pitch: 1 is unchanged, 2 an octave up and twice as fast. */
  pitch = 1;

  /** How 3D the sound is: 0 plays from both speakers, 1 fully positional. */
  spacialBlend = 1;

  /** The curve the volume follows while {@link stop} fades it out. */
  fadeout: Curve = DEFAULT_FADEOUT;

  /** The curve the volume follows while a fade-in runs. */
  fadein: Curve = DEFAULT_FADEIN;

  /** How much this sound feeds room reverb, 0-1 (reverb is not simulated in the browser). */
  reverb = 1;

  /** Paused sounds hold their place and make no sound. */
  paused = false;

  /** The sound is done: set when it ends or a stop finishes; the next update disposes the handle. */
  finished = false;

  /** Local-player voice audio, only heard with voice loopback on. */
  loopback = false;

  /** Peak level of the last mixed block (written by the backend when metering). */
  amplitude = 0;

  /** Update the position every frame from {@link parent}. */
  followParent = false;

  /** Offset from {@link parent} while following it. */
  localTransform: Transform = Transform.identity;

  /** The GameObject this sound belongs to; `GameObject.stopAllSounds` stops it. */
  parent: GameObject | null = null;

  /** @internal The file being played, once the event resolved. */
  _file: SoundFile | null = null;

  /** @internal Backend voice state. */
  _voice: unknown = null;

  /** @internal Scene the sound was played in; null plays it at the listener. */
  _scene: Scene | null;

  /** @internal Real time the handle was made (newest voices win the voice limit). */
  readonly _createdTime: number;

  /** @internal Seconds to delay the start (negative skips into the sound). */
  _delay = 0;

  /** @internal Properties the caller set explicitly (bits of `OVERRIDE`), which a late-loading event keeps. */
  _overrides = 0;

  /** @internal Whether the event has been applied (false while it loads). */
  _resolved = true;

  /** @internal Fading out since this real time, or -1. */
  _fadeOutStart = -1;

  /** @internal Fade-out length in seconds. */
  _fadeOutTime = 0;

  /** @internal Fading in since this real time, or -1. */
  _fadeInStart = -1;

  /** @internal Fade-in length in seconds. */
  _fadeInTime = 0;

  /** @internal World position, kept as scalars so following a parent does not allocate. */
  _x = 0;

  /** @internal World position Y. */
  _y = 0;

  /** @internal World position Z. */
  _z = 0;

  /** Cached {@link position} for the scalars, or null when they changed. */
  private positionCache: Vector3 | null = Vector3.zero;

  /** The direction the sound faces (unused by the browser mix: sources are omnidirectional). */
  private _rotation: Rotation = Rotation.identity;

  /** Disposed. */
  private destroyed: boolean;

  /** Backing field of {@link distance}. */
  private _distance = 15000;

  /** Backing field of {@link falloff}. */
  private _falloff: Curve = DEFAULT_FALLOFF;

  /** Backing field of {@link targetMixer}. */
  private _targetMixer: Mixer | null = null;

  /** Backing field of {@link listenLocal}. */
  private _listenLocal = false;

  /** Backing field of {@link distanceAttenuation}. */
  private _distanceAttenuation = true;

  /** Backing field of {@link airAbsorption}. */
  private _airAbsorption = true;

  /** Backing field of {@link occlusionEnabled}. */
  private _occlusionEnabled = true;

  /** Backing field of {@link reverbEnabled}. */
  private _reverbEnabled = true;

  /** A live handle in the active scene. Made by `Sound.play` / `Sound.playFile`; `empty` makes the shared dead handle. */
  constructor(empty = false) {
    this.destroyed = empty;
    this._createdTime = RealTime.now;
    this._scene = empty ? null : Game.activeScene;
    if (!empty)
      active.push(this);
  }

  /** World position of the sound. */
  get position(): Vector3 {
    return (this.positionCache ??= new Vector3(this._x, this._y, this._z));
  }

  set position(value: Vector3) {
    this._x = value.x;
    this._y = value.y;
    this._z = value.z;
    this.positionCache = value;
  }

  /** The direction the sound faces. */
  get rotation(): Rotation {
    return this._rotation;
  }

  set rotation(value: Rotation) {
    this._rotation = value;
  }

  /** Position and rotation together. */
  get transform(): Transform {
    return new Transform(this.position, this._rotation);
  }

  set transform(value: Transform) {
    this.position = value.position;
    this._rotation = value.rotation;
  }

  /** How many units away the sound can be heard. */
  get distance(): number {
    return this._distance;
  }

  set distance(value: number) {
    this._distance = value;
    this._overrides |= OVERRIDE.distance;
  }

  /** Gain over distance / {@link distance}. */
  get falloff(): Curve {
    return this._falloff;
  }

  set falloff(value: Curve) {
    this._falloff = value;
    this._overrides |= OVERRIDE.falloff;
  }

  /** The mixer to play on; null uses `Mixer.default`. */
  get targetMixer(): Mixer | null {
    return this._targetMixer;
  }

  set targetMixer(value: Mixer | null) {
    this._targetMixer = value;
    this._overrides |= OVERRIDE.targetMixer;
  }

  /** Play at the listener as a 2D sound, whatever the position (UI, music). */
  get listenLocal(): boolean {
    return this._listenLocal;
  }

  set listenLocal(value: boolean) {
    this._listenLocal = value;
    this._overrides |= OVERRIDE.listenLocal;
  }

  /** Whether the sound fades out over {@link distance}. */
  get distanceAttenuation(): boolean {
    return this._distanceAttenuation;
  }

  set distanceAttenuation(value: boolean) {
    this._distanceAttenuation = value;
    this._overrides |= OVERRIDE.distanceAttenuation;
  }

  /** Whether air absorbs the sound over distance. */
  get airAbsorption(): boolean {
    return this._airAbsorption;
  }

  set airAbsorption(value: boolean) {
    this._airAbsorption = value;
    this._overrides |= OVERRIDE.airAbsorption;
  }

  /** Whether geometry may occlude the sound (not simulated in the browser). */
  get occlusionEnabled(): boolean {
    return this._occlusionEnabled;
  }

  set occlusionEnabled(value: boolean) {
    this._occlusionEnabled = value;
    this._overrides |= OVERRIDE.occlusion;
  }

  /** Whether the sound feeds reverb (not simulated in the browser). */
  get reverbEnabled(): boolean {
    return this._reverbEnabled;
  }

  set reverbEnabled(value: boolean) {
    this._reverbEnabled = value;
    this._overrides |= OVERRIDE.reverb;
  }

  /** Not disposed yet (engine `IsValid`). */
  get isValid(): boolean {
    return !this.destroyed;
  }

  /** True once the handle is disposed (finished or stopped, after the next update). */
  get isStopped(): boolean {
    return this.destroyed;
  }

  /** True until the handle is disposed. */
  get isPlaying(): boolean {
    return !this.destroyed;
  }

  /** True while a {@link stop} fade runs. */
  get isFadingOut(): boolean {
    return this._fadeOutStart >= 0;
  }

  /** Samples per second of the playing file (48000 until known). */
  get sampleRate(): number {
    return this._file?.sampleRate || 48000;
  }

  /** Playback position in seconds; setting it seeks. */
  get time(): number {
    if (this.destroyed)
      return 0;

    return SoundHandle.backend?.getTime(this) ?? 0;
  }

  set time(seconds: number) {
    if (!this.destroyed)
      SoundHandle.backend?.setTime(this, seconds);
  }

  /** Stop the sound, fading out over `fadeTime` seconds (0 cuts it immediately, even during a slower fade-out). */
  stop(fadeTime = 0): void {
    if (this.finished)
      return;

    if (fadeTime <= 0) {
      this.finished = true;
      return;
    }

    if (this._fadeOutStart >= 0)
      return;

    this._fadeOutStart = RealTime.now;
    this._fadeOutTime = fadeTime;
  }

  /** Free the sound now. */
  dispose(): void {
    if (this.destroyed)
      return;

    this.destroyed = true;
    this.finished = true;
    SoundHandle.backend?.release(this);
    this._voice = null;
    this.parent = null;
  }

  /** @internal Start fading in over `seconds`. */
  _startFadeIn(seconds: number): void {
    if (seconds > 0) {
      this._fadeInStart = RealTime.now;
      this._fadeInTime = seconds;
    }
  }

  /**
   * @internal Take a sound event's settings, as the engine `Sound.Play` does: volume and pitch multiply what the handle has,
   * and the rest applies unless the caller set it while the event was still loading. UI events play at the listener
   * without distance effects, on the UI mixer unless the event names one.
   */
  _applyEvent(data: SoundEventData, volume: number, pitch: number): void {
    const set = this._overrides;
    const keep = (bit: number) => (set & bit) !== 0;
    this.volume *= volume;
    this.pitch *= pitch;
    if (!keep(OVERRIDE.distance))
      this._distance = data.distance;

    if (!keep(OVERRIDE.falloff))
      this._falloff = data.falloff;

    if (!keep(OVERRIDE.targetMixer))
      this._targetMixer = data.defaultMixer.get();

    if (data.ui) {
      if (!keep(OVERRIDE.listenLocal))
        this._listenLocal = true;

      if (!keep(OVERRIDE.distanceAttenuation))
        this._distanceAttenuation = false;

      if (!keep(OVERRIDE.airAbsorption))
        this._airAbsorption = false;

      if (!keep(OVERRIDE.occlusion))
        this._occlusionEnabled = false;

      if (!keep(OVERRIDE.reverb))
        this._reverbEnabled = false;

      if (!keep(OVERRIDE.targetMixer) && this._targetMixer === null)
        this._targetMixer = Mixer.findMixerByName("UI");
    } else {
      if (!keep(OVERRIDE.distanceAttenuation))
        this._distanceAttenuation = data.distanceAttenuation;

      if (!keep(OVERRIDE.airAbsorption))
        this._airAbsorption = data.airAbsorption;

      if (!keep(OVERRIDE.occlusion))
        this._occlusionEnabled = data.occlusionEnabled;

      if (!keep(OVERRIDE.reverb))
        this._reverbEnabled = data.reverbEnabled;
    }

    this._resolved = true;
  }

  /**
   * @internal The per-frame bookkeeping (engine `PreTick`): dispose a finished handle, finish a completed fade-out,
   * and follow the parent. Returns whether the handle should be heard this frame.
   */
  _preTick(now: number): boolean {
    if (this.destroyed)
      return false;

    if (this.finished) {
      this.dispose();
      return false;
    }

    if (this._fadeOutStart >= 0 && now - this._fadeOutStart >= this._fadeOutTime)
      this.finished = true;

    if (this._fadeInStart >= 0 && now - this._fadeInStart >= this._fadeInTime)
      this._fadeInStart = -1;

    if (this.paused)
      return false;

    this.followParentNow();
    return true;
  }

  /** @internal The fade gain at `now`: the fade-out and fade-in curves at their progress (engine `FadeVolume`). */
  _fadeVolume(now: number): number {
    if (this.finished)
      return 0;

    let volume = 1;
    if (this._fadeOutStart >= 0)
      volume *= this.fadeout.evaluateDelta(progress(now - this._fadeOutStart, this._fadeOutTime));

    if (this._fadeInStart >= 0)
      volume *= this.fadein.evaluateDelta(progress(now - this._fadeInStart, this._fadeInTime));

    return volume;
  }

  /** Move to the parent's transform plus {@link localTransform}, without allocating. */
  private followParentNow(): void {
    if (!this.followParent)
      return;

    const parent = this.parent;
    if (!isValid(parent)) {
      this.parent = null;
      this.followParent = false;
      return;
    }

    const world = parent.worldTransform;
    const local = this.localTransform.position;
    const r = world.rotation;
    const s = world.scale;
    const vx = local.x * s.x, vy = local.y * s.y, vz = local.z * s.z;
    // Rotate (vx, vy, vz) by the parent rotation: v + 2w(q x v) + 2q x (q x v).
    const tx = 2 * (r.y * vz - r.z * vy);
    const ty = 2 * (r.z * vx - r.x * vz);
    const tz = 2 * (r.x * vy - r.y * vx);
    const x = world.position.x + vx + r.w * tx + (r.y * tz - r.z * ty);
    const y = world.position.y + vy + r.w * ty + (r.z * tx - r.x * tz);
    const z = world.position.z + vz + r.w * tz + (r.x * ty - r.y * tx);
    if (x !== this._x || y !== this._y || z !== this._z) {
      this._x = x;
      this._y = y;
      this._z = z;
      this.positionCache = null;
    }
  }

  /** Every live handle, oldest first. Read-only; do not keep it across frames. */
  static get _active(): readonly SoundHandle[] {
    return active;
  }

  /** @internal Drop disposed handles from the active list, keeping order. Returns the live count. */
  static _compact(): number {
    let write = 0;
    for (let i = 0; i < active.length; i++) {
      const handle = active[i];
      if (handle.isValid)
        active[write++] = handle;
    }

    active.length = write;
    return write;
  }

  /** Add every playing, unpaused handle to `handles` (engine `SoundHandle.GetActive`). */
  static getActive(handles: SoundHandle[]): void {
    for (const handle of active)
      if (handle.isValid && !handle.paused && handle._voice !== null)
        handles.push(handle);
  }

  /** Stop every handle (optionally only those on `mixer`), fading over `fade` seconds. */
  static stopAll(fade = 0, mixer: Mixer | null = null): void {
    for (let i = active.length - 1; i >= 0; i--) {
      const handle = active[i];
      if (mixer && handle.targetMixer !== mixer)
        continue;

      if (handle.isValid)
        handle.stop(fade);
    }
  }

  /** Stop every handle following `parent` (engine `GameObject.StopAllSounds`). */
  static stopAllWithParent(parent: GameObject, fade = 0): void {
    for (let i = active.length - 1; i >= 0; i--) {
      const handle = active[i];
      if (handle.parent === parent && handle.isValid)
        handle.stop(fade);
    }
  }

  /** @internal A scene went away: cut its positional sounds and forget it on its 2D ones. */
  static _sceneDestroyed(scene: Scene): void {
    for (let i = active.length - 1; i >= 0; i--) {
      const handle = active[i];
      if (handle._scene !== scene)
        continue;

      handle._scene = null;
      if (!handle.listenLocal)
        handle.dispose();
    }
  }

  /** Dispose every handle (shutdown, tests). */
  static _shutdown(): void {
    for (let i = active.length - 1; i >= 0; i--)
      active[i].dispose();

    active.length = 0;
  }
}

/** The shared empty handle. */
let emptyHandle: SoundHandle | null = null;

/** Elapsed / length clamped to 0-1 (engine `RealTimeUntil.Fraction`). */
function progress(elapsed: number, length: number): number {
  if (length <= 0)
    return 1;

  const t = elapsed / length;
  return t < 0 ? 0 : t > 1 ? 1 : t;
}
