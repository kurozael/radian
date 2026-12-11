import { Application } from "../core/game.ts";
import { GameObject } from "../core/gameobject.ts";
import { Log } from "../core/log.ts";
import type { Scene } from "../core/scene.ts";
import { RealTime } from "../core/time.ts";
import { Rotation } from "../math/rotation.ts";
import { Transform } from "../math/transform.ts";
import { Vector3 } from "../math/vector3.ts";
import { SoundEvent } from "../resources/assets.ts";
import { AudioPreferences, Mixer } from "./mixer.ts";
import { nextSound, soundEventData } from "./sound-event.ts";
import { SoundFile } from "./sound-file.ts";
import { SoundHandle, type SoundBackend } from "./sound-handle.ts";
import { SoundIndex } from "./sound-index.ts";

/** Seconds without an update after which another scene may take over the listener. */
const LISTENER_STALE_SECONDS = 0.5;

/**
 * Where the mix hears from: the active scene's camera, or its `AudioListener` when it has one (engine `Scene.Listener`).
 * Kept as scalars, written in place every frame.
 */
export class ListenerState {
  /** The scene the listener is in; positional sounds from other scenes are not heard. */
  scene: Scene | null = null;

  /** Position X. */
  x = 0;

  /** Position Y. */
  y = 0;

  /** Position Z. */
  z = 0;

  /** Rotation quaternion X. */
  qx = 0;

  /** Rotation quaternion Y. */
  qy = 0;

  /** Rotation quaternion Z. */
  qz = 0;

  /** Rotation quaternion W. */
  qw = 1;

  /** Real time of the last update. */
  updatedAt = Number.NEGATIVE_INFINITY;

  /** Copy a position and rotation in. */
  set(position: Vector3, rotation: Rotation): void {
    this.x = position.x;
    this.y = position.y;
    this.z = position.z;
    this.qx = rotation.x;
    this.qy = rotation.y;
    this.qz = rotation.z;
    this.qw = rotation.w;
    this.updatedAt = RealTime.now;
  }
}

/** The client's audio implementation: the handle hooks plus the per-frame mix update. */
export interface AudioBackend extends SoundBackend {
  /** Apply every handle to the mix for this frame. */
  update(listener: ListenerState): void;
  /** Start loading and decoding a file ahead of its first play. */
  preload(file: SoundFile): void;
}

/** Event names already reported missing, so a missing sound logs once. */
const reportedMissing = new Set<string>();

/**
 * Playing sounds (engine `Sound`, ported from upstream engine `engine/Sandbox.Engine/Systems/Audio/Sound*.cs`, MIT).
 * `Sound.play("ui.hover")` plays a sound event by name or path and returns its {@link SoundHandle}; pass a position to
 * place it in the world. On the dedicated server (no audio) every call is a harmless no-op returning
 * {@link SoundHandle.empty}. In the browser a sound event that is still loading plays as soon as it arrives, so the
 * returned handle is usable immediately.
 */
export class Sound {
  /** The listener the mix hears from, updated each frame by the scene audio system. */
  static readonly listenerState = new ListenerState();

  /** The audio implementation, or null where there is no audio. */
  private static backendImpl: AudioBackend | null = null;

  /** The audio implementation, or null where there is no audio (set by the browser client). */
  static get backend(): AudioBackend | null {
    return Sound.backendImpl;
  }

  static set backend(value: AudioBackend | null) {
    Sound.backendImpl = value;
    SoundHandle.backend = value;
  }

  /** The listener's transform (engine `Sound.Listener`). Setting it moves the listener until a camera next updates it. */
  static get listener(): Transform {
    const l = Sound.listenerState;
    return new Transform(new Vector3(l.x, l.y, l.z), new Rotation(l.qx, l.qy, l.qz, l.qw));
  }

  static set listener(value: Transform) {
    Sound.listenerState.set(value.position, value.rotation);
  }

  /** The player's master volume, 0-1 (engine `Sound.MasterVolume`). */
  static get masterVolume(): number {
    return AudioPreferences.masterVolume;
  }

  static set masterVolume(value: number) {
    AudioPreferences.masterVolume = Math.max(0, Number.isFinite(value) ? value : 0);
  }

  /**
   * Play a sound event, by name (`"ui.hover"`), path (`"sound/ui/ui.hover.sound"`) or resource (engine `Sound.Play`).
   * The second argument is a world position (`Sound.Play( name, position )`), a mixer (`Sound.Play( name, mixer )`) or
   * a fade-in time; `fadeInTime` follows a position. Returns null when the event does not exist.
   */
  static play(soundEvent: string | SoundEvent | null | undefined, positionOrFade?: Vector3 | Mixer | number | null, fadeInTime = 0): SoundHandle | null {
    let fade = fadeInTime;
    let position: Vector3 | null = null;
    let mixer: Mixer | null = null;
    if (typeof positionOrFade === "number")
      fade = positionOrFade;
    else if (positionOrFade instanceof Vector3)
      position = positionOrFade;
    else if (positionOrFade instanceof Mixer)
      mixer = positionOrFade;

    const handle = Sound.playEvent(soundEvent, fade);
    if (handle && handle.isValid) {
      if (position)
        handle.position = position;

      if (mixer)
        handle.targetMixer = mixer;
    }

    return handle;
  }

  /**
   * Play an audio file directly (engine `Sound.PlayFile`): a {@link SoundFile} or its path, at `volume` and `pitch`,
   * starting after `delay` seconds (negative skips into it), fading in over `fadeInTime`.
   */
  static playFile(soundFile: SoundFile | string | null | undefined, volume = 1, pitch = 1, delay = 0, fadeInTime = 0): SoundHandle | null {
    if (!Sound.backendImpl || Application.isDedicatedServer)
      return SoundHandle.empty;

    if (!soundFile)
      return null;

    const file = typeof soundFile === "string" ? SoundFile.load(soundFile) : soundFile;
    if (!file.isValid)
      return null;

    const handle = new SoundHandle();
    // Engine names a handle after its file's resource name (`Sound.PlayFile( ..., soundFile.ResourceName )`).
    handle.name = file.resourceName;
    handle.volume = volume;
    handle.pitch = pitch;
    handle._delay = delay;
    handle._startFadeIn(fadeInTime);
    handle._file = file;
    Sound.backendImpl.start(handle);
    return handle;
  }

  /** Stop every sound, fading over `fade` seconds (engine `Sound.StopAll`). */
  static stopAll(fade = 0): void {
    SoundHandle.stopAll(fade);
  }

  /** Load a sound event and decode its files ahead of time, so the first play has no delay (engine `Sound.Preload`). */
  static preload(eventName: string): void {
    if (!Sound.backendImpl || Application.isDedicatedServer)
      return;

    void Sound.resolveEvent(eventName).then((event) => {
      if (!event?.isLoaded)
        return;

      for (const path of soundEventData(event).sounds)
        Sound.backendImpl?.preload(SoundFile.load(path));
    });
  }

  /**
   * The sound event for a name or path once the asset index has loaded, or null when the project has none by that
   * name (engine `SoundEvent.Find`: a path first, then the resource name, ignoring case).
   */
  static async resolveEvent(name: string): Promise<SoundEvent | null> {
    await SoundIndex.load();
    const path = SoundIndex.eventPath(name);
    if (!path || (SoundIndex.available && !SoundIndex.has(path)))
      return null;

    return SoundEvent.load(path).ready;
  }

  /** Mix the frame: run the backend's update for the current listener. Called by the scene audio system. */
  static update(): void {
    Sound.backendImpl?.update(Sound.listenerState);
  }

  /**
   * @internal A scene with a camera or audio listener ticked: it takes the listener when the listener has no scene, is
   * already its own, has gone stale, or belongs to an editor scene while this one is a game scene.
   */
  static _listenFrom(scene: Scene, position: Vector3, rotation: Rotation): void {
    const l = Sound.listenerState;
    const current = l.scene;
    if (current !== scene && current !== null && RealTime.now - l.updatedAt <= LISTENER_STALE_SECONDS && !(current.isEditor && !scene.isEditor))
      return;

    l.scene = scene;
    l.set(position, rotation);
  }

  /** @internal A scene was destroyed: stop its positional sounds and release the listener if it held it. */
  static _sceneDestroyed(scene: Scene): void {
    SoundHandle._sceneDestroyed(scene);
    if (Sound.listenerState.scene === scene)
      Sound.listenerState.scene = null;
  }

  /** Resolve the event and make the handle (engine `Sound.Play( SoundEvent, fadeInTime )`). */
  private static playEvent(soundEvent: string | SoundEvent | null | undefined, fadeInTime: number): SoundHandle | null {
    if (!Sound.backendImpl || Application.isDedicatedServer)
      return SoundHandle.empty;

    if (!soundEvent)
      return null;

    let event: SoundEvent | null = null;
    if (typeof soundEvent === "string") {
      const path = SoundIndex.eventPath(soundEvent);
      if (SoundIndex.loaded) {
        if (!path || (SoundIndex.available && !SoundIndex.has(path))) {
          Sound.reportMissing(soundEvent);
          return null;
        }

        event = SoundEvent.load(path);
      } else if (path) {
        event = SoundEvent.load(path);
      }
    } else {
      event = soundEvent;
    }

    if (event?.state === "error")
      return null;

    const handle = new SoundHandle();
    handle._startFadeIn(fadeInTime);
    if (event?.isLoaded) {
      Sound.resolve(handle, event);
      return handle;
    }

    // Still loading (or the name index is): the handle plays once the event arrives.
    handle._resolved = false;
    const name = typeof soundEvent === "string" ? soundEvent : soundEvent.path;
    const pending = event ? event.ready : Sound.resolveEvent(name);
    void pending.then((loaded) => {
      if (!handle.isValid)
        return;

      if (!loaded?.isLoaded) {
        Sound.reportMissing(name);
        handle.finished = true;
        return;
      }

      Sound.resolve(handle, loaded);
    });

    return handle;
  }

  /** Apply a loaded event to a handle and start its voice. */
  private static resolve(handle: SoundHandle, event: SoundEvent): void {
    const data = soundEventData(event);
    const path = nextSound(event);
    if (!path) {
      handle.finished = true;
      handle._resolved = true;
      return;
    }

    const file = SoundFile.load(path);
    handle._file = file;
    handle.name = file.resourceName;
    handle._applyEvent(data, data.volume.getValue(), data.pitch.getValue());
    Sound.backendImpl?.start(handle);
  }

  /** Log a missing event once per name (engine logs "Couldn't find sound event"). */
  private static reportMissing(name: string): void {
    if (reportedMissing.has(name))
      return;

    reportedMissing.add(name);
    Log.info(`Couldn't find sound event ${name}`);
  }
}

Mixer.stopAllHook = (fade, mixer) => SoundHandle.stopAll(fade, mixer);

declare module "../core/gameobject.ts" {
  /** Engine `GameObject.Sound.cs`: sounds that follow a GameObject. */
  interface GameObject {
    /** Play a sound that follows this object, offset by `positionOffset` (engine `PlaySound`). */
    playSound(sound: SoundEvent | string | null | undefined, positionOffset?: Vector3): SoundHandle | null;
    /** Stop every sound following this object (engine `StopAllSounds`). */
    stopAllSounds(fadeOutTime?: number): void;
  }
}

GameObject.prototype.playSound = function playSound(this: GameObject, sound: SoundEvent | string | null | undefined, positionOffset: Vector3 = Vector3.zero): SoundHandle | null {
  if (!sound || (typeof sound !== "string" && !sound.isValid))
    return null;

  const handle = Sound.play(sound, this.worldPosition);
  if (!handle || !handle.isValid)
    return handle;

  handle.parent = this;
  handle.followParent = true;
  handle.localTransform = new Transform(positionOffset);
  return handle;
};

GameObject.prototype.stopAllSounds = function stopAllSounds(this: GameObject, fadeOutTime = 0): void {
  SoundHandle.stopAllWithParent(this, fadeOutTime);
};
