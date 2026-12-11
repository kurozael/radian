import { Component } from "../core/component.ts";
import type { Scene } from "../core/scene.ts";
import { TimeUntil } from "../core/time.ts";
import { property, register } from "../core/type-library.ts";
import { SceneRegistry } from "../components/scene-registry.ts";
import { CurveCodec } from "../components/particles/particle-values.ts";
import { BBox } from "../math/bbox.ts";
import { Color } from "../math/color.ts";
import { Curve } from "../math/curve.ts";
import { Rotation } from "../math/rotation.ts";
import { Transform } from "../math/transform.ts";
import { Vector3 } from "../math/vector3.ts";
import { Gizmo } from "../render/gizmo.ts";
import { SoundEvent } from "../resources/assets.ts";
import { MixerHandle } from "./mixer.ts";
import { Sound } from "./sound.ts";
import type { SoundHandle } from "./sound-handle.ts";

/** A uniform float in `[min, max]` (engine `Random.Shared.Float`). */
function randomFloat(min: number, max: number): number {
  return min + (max - min) * Math.random();
}

/**
 * Shared settings of the sound components (engine `BaseSoundComponent`, ported from upstream engine
 * `engine/Sandbox.Engine/Scene/Components/Audio/BaseSoundComponent.cs`, MIT): which event to play, on which mixer, and
 * optional overrides of the event's volume, pitch, attenuation, occlusion and reverb.
 */
export abstract class BaseSoundComponent extends Component {
  /** The mixer to play through (the event's own mixer when it names none). */
  @property({ kind: "value", codec: MixerHandle.codec })
  targetMixer: MixerHandle = MixerHandle.none;

  /** The sound event to play. */
  @property({ kind: "resource", resource: "sound", group: "Sound" })
  soundEvent: SoundEvent | null = null;

  /** Start playing when the component is enabled. */
  @property({ group: "Sound" })
  playOnStart = true;

  /** Stop the current sound when a new one starts. */
  @property({ group: "Sound" })
  stopOnNew = false;

  /** Override the event's volume, pitch and 2D flag. */
  @property({ group: "Sound Override" })
  soundOverride = false;

  /** Volume while {@link soundOverride} is on. */
  @property({ group: "Sound Override", range: { min: 0, max: 1 } })
  volume = 1;

  /** Pitch while {@link soundOverride} is on. */
  @property({ group: "Sound Override", range: { min: 0, max: 2 } })
  pitch = 1;

  /** Play as a 2D sound at the listener. */
  @property({ group: "Sound Override" })
  force2d = false;

  /** Replay the sound on a timer. */
  @property({ group: "Repeat" })
  repeat = false;

  /** Shortest wait before repeating, in seconds. */
  @property({ group: "Repeat" })
  minRepeatTime = 1;

  /** Longest wait before repeating, in seconds. */
  @property({ group: "Repeat" })
  maxRepeatTime = 1;

  /** Override the event's distance attenuation. */
  @property({ group: "Distance Attenuation Override" })
  distanceAttenuationOverride = false;

  /** Distance attenuation while overriding. */
  @property({ group: "Distance Attenuation Override" })
  distanceAttenuation = false;

  /** Range in units while overriding. */
  @property({ group: "Distance Attenuation Override" })
  distance = 512;

  /** Falloff over distance / range while overriding. */
  @property({ kind: "value", codec: CurveCodec, group: "Distance Attenuation Override" })
  falloff: Curve = new Curve([Curve.frame(0, 1, Math.PI, -Math.PI), Curve.frame(1, 0)]);

  /** Override the event's occlusion. */
  @property({ group: "Occlusion Override" })
  occlusionOverride = false;

  /** Occlusion while overriding. */
  @property({ group: "Occlusion Override" })
  occlusionEnabled = false;

  /** Override the event's reverb. */
  @property({ group: "Reverb Override" })
  reverbOverride = false;

  /** Reverb while overriding. */
  @property({ group: "Reverb Override" })
  reverbEnabled = false;

  /** The playing sound, if any. */
  protected soundHandle: SoundHandle | null = null;

  /** Start the sound. */
  startSound(): void {}

  /** Stop the sound. */
  stopSound(): void {}

  /** Push this component's overrides onto a handle (engine `ApplyOverrides`). */
  protected applyOverrides(h: SoundHandle | null): void {
    if (!h || !h.isValid)
      return;

    h.targetMixer = this.targetMixer.get(h.targetMixer);
    if (this.soundOverride) {
      h.volume = this.volume;
      h.pitch = this.pitch;
      h.listenLocal = this.force2d;
    }

    if (this.occlusionOverride)
      h.occlusionEnabled = this.occlusionEnabled;

    if (this.reverbOverride)
      h.reverbEnabled = this.reverbEnabled;

    if (this.distanceAttenuationOverride) {
      h.distanceAttenuation = this.distanceAttenuation;
      h.distance = this.distance;
      h.falloff = this.falloff;
    }

    if (this.force2d) {
      h.position = FORCE_2D_POSITION;
      h.occlusionEnabled = false;
      h.airAbsorption = false;
      h.distanceAttenuation = false;
    }
  }

  /** Restart the sound (the inspector's Test Sound button). */
  protected testSound(): void {
    this.stopSound();
    this.startSound();
  }
}

/** Where engine parks forced-2D sounds: just in front of the listener. */
const FORCE_2D_POSITION = Vector3.forward.mul(10);

/**
 * Plays a sound at a point in the world, following the GameObject (engine `SoundPointComponent`, ported from upstream engine
 * `engine/Sandbox.Engine/Scene/Components/Audio/SoundPointComponent.cs`, MIT).
 */
@register("Sandbox.SoundPointComponent", { title: "Sound Point", icon: "volume_up", category: "Audio" })
export class SoundPointComponent extends BaseSoundComponent {
  /** When the next repeat is due. */
  private timeUntilRepeat: TimeUntil = TimeUntil.from(0);

  /** Restart on enable. */
  protected override onEnabled(): void {
    this.stopSound();
    if (this.playOnStart)
      this.startSound();
  }

  /** Play the event at this object (unless it is still playing). */
  override startSound(): void {
    if (this.stopOnNew) {
      this.soundHandle?.stop(0.1);
      this.soundHandle = null;
    }

    if (this.soundHandle?.isPlaying)
      return;

    if (!this.soundEvent)
      return;

    this.soundHandle = Sound.play(this.soundEvent, this.worldPosition);
    this.applyOverrides(this.soundHandle);
    this.timeUntilRepeat = TimeUntil.from(randomFloat(this.minRepeatTime, this.maxRepeatTime));
  }

  /** Fade the sound out. */
  override stopSound(): void {
    this.soundHandle?.stop(0.1);
    this.soundHandle = null;
    this.timeUntilRepeat = TimeUntil.from(0);
  }

  /** Follow the object and handle repeats. */
  protected override onUpdate(): void {
    const handle = this.soundHandle;
    if (handle?.isValid) {
      handle.position = this.worldPosition;
      this.applyOverrides(handle);
    }

    if (this.repeat && this.timeUntilRepeat.relative <= 0)
      this.startSound();
  }

  /** Stop when disabled. */
  protected override onDisabled(): void {
    this.stopSound();
  }

  /** Engine `ITemporaryEffect.IsActive`: the sound is still playing. */
  get isTemporaryEffectActive(): boolean {
    return !!this.soundHandle?.isValid && this.soundHandle.isPlaying;
  }

  /** Draw a wireframe speaker icon with sound-wave arcs, plus the attenuation sphere when selected. */
  protected override drawGizmos(): void {
    const selected = Gizmo.isSelected;
    Gizmo.scope(new Transform(this.worldPosition, this.worldRotation), () => {
      Gizmo.draw.color = selected ? new Color(0.4, 0.92, 1, 0.95) : new Color(0.35, 0.85, 1, 0.52);

      // Compact speaker driver box behind the origin.
      Gizmo.draw.lineBBox(new BBox(new Vector3(-5, -2.5, -2.5), new Vector3(-1, 2.5, 2.5)));

      // Flared speaker cone facing +X.
      const coneBack = [
        new Vector3(-1, 2.5, 2.5),
        new Vector3(-1, -2.5, 2.5),
        new Vector3(-1, -2.5, -2.5),
        new Vector3(-1, 2.5, -2.5),
      ];
      const coneFront = [
        new Vector3(3, 5.5, 5.5),
        new Vector3(3, -5.5, 5.5),
        new Vector3(3, -5.5, -5.5),
        new Vector3(3, 5.5, -5.5),
      ];
      Gizmo.draw.lineStrip(coneFront, true);
      for (let i = 0; i < 4; i++)
        Gizmo.draw.line(coneBack[i], coneFront[i]);

      // Two concentric sound-wave arcs radiating forward along +X in the X-Y and X-Z planes.
      const arcSteps = 8;
      const halfArc = Math.PI * 0.28;
      for (const radius of [8.5, 13.5]) {
        let prevXY: Vector3 | null = null;
        let prevXZ: Vector3 | null = null;
        for (let i = 0; i <= arcSteps; i++) {
          const theta = -halfArc + (i / arcSteps) * halfArc * 2;
          const x = Math.cos(theta) * radius;
          const t = Math.sin(theta) * radius;
          const pXY = new Vector3(x, t, 0);
          const pXZ = new Vector3(x, 0, t);
          if (prevXY && prevXZ) {
            Gizmo.draw.line(prevXY, pXY);
            Gizmo.draw.line(prevXZ, pXZ);
          }
          prevXY = pXY;
          prevXZ = pXZ;
        }
      }

      if (!selected || this.force2d)
        return;

      const attenuationRadius = this.effectiveAttenuationDistance();
      if (attenuationRadius > 0) {
        Gizmo.draw.color = new Color(0.35, 0.85, 1, 0.45);
        Gizmo.draw.lineSphere(Vector3.zero, attenuationRadius, 36);
      }
    });
  }

  /** Effective 3D attenuation distance for editor gizmo preview, or 0 when attenuated range is disabled. */
  private effectiveAttenuationDistance(): number {
    if (this.distanceAttenuationOverride)
      return this.distanceAttenuation && Number.isFinite(this.distance) && this.distance > 0 ? this.distance : 0;

    const eventDistance = this.soundEvent?.settings?.Distance;
    if (typeof eventDistance === "number" && Number.isFinite(eventDistance) && eventDistance > 0)
      return eventDistance;

    return Number.isFinite(this.distance) && this.distance > 0 ? this.distance : 0;
  }
}

/**
 * Plays a sound from the point of a box nearest the listener, so a room or area sounds like it surrounds you (engine
 * `SoundBoxComponent`, ported from upstream engine `engine/Sandbox.Engine/Scene/Components/Audio/SoundBoxComponent.cs`, MIT).
 */
@register("Sandbox.SoundBoxComponent", { title: "Sound Box", icon: "surround_sound", category: "Audio" })
export class SoundBoxComponent extends BaseSoundComponent {
  /** The box size in units. */
  @property({ title: "Box Size", group: "Box" })
  scale: Vector3 = new Vector3(50, 50, 50);

  /** Where the sound plays: the point of the box nearest the listener. */
  sndPos: Vector3 = Vector3.zero;

  /** When the next repeat is due. */
  private timeUntilRepeat: TimeUntil = TimeUntil.from(0);

  /** The box in world space. */
  get inner(): BBox {
    return BBox.fromPositionAndSize(this.worldPosition, this.scale);
  }

  /** Start on enable. */
  protected override onEnabled(): void {
    if (this.playOnStart)
      this.startSound();
  }

  /** Play the event at the nearest point of the box. */
  override startSound(): void {
    if (this.stopOnNew) {
      this.soundHandle?.stop(0.1);
      this.soundHandle = null;
    }

    if (this.soundHandle?.isValid && this.soundHandle.isPlaying)
      return;

    this.soundHandle = Sound.play(this.soundEvent);
    if (this.soundHandle?.isValid) {
      this.soundHandle.position = this.sndPos;
      this.applyOverrides(this.soundHandle);
    }

    this.timeUntilRepeat = TimeUntil.from(randomFloat(this.minRepeatTime, this.maxRepeatTime));
  }

  /** Track the listener and handle repeats. */
  protected override onUpdate(): void {
    if (this.soundHandle) {
      this.soundHandle.position = this.sndPos;
      this.applyOverrides(this.soundHandle);
    }

    this.shortestDistanceToSurface();
    if (this.repeat && this.timeUntilRepeat.relative <= 0)
      this.startSound();
  }

  /** Fade the sound out. */
  override stopSound(): void {
    this.soundHandle?.stop(0.1);
  }

  /** Stop when destroyed. */
  protected override onDestroy(): void {
    this.stopSound();
  }

  /** Move {@link sndPos} to the point of the box nearest the listener (allocating only when it moves). */
  private shortestDistanceToSurface(): void {
    const l = Sound.listenerState;
    const p = this.worldPosition;
    const hx = this.scale.x * 0.5, hy = this.scale.y * 0.5, hz = this.scale.z * 0.5;
    const x = Math.min(p.x + hx, Math.max(p.x - hx, l.x));
    const y = Math.min(p.y + hy, Math.max(p.y - hy, l.y));
    const z = Math.min(p.z + hz, Math.max(p.z - hz, l.z));
    if (x !== this.sndPos.x || y !== this.sndPos.y || z !== this.sndPos.z)
      this.sndPos = new Vector3(x, y, z);
  }

  /** Draw the sound box region in world-aligned space matching {@link inner}. */
  protected override drawGizmos(): void {
    const sx = Math.abs(this.scale.x);
    const sy = Math.abs(this.scale.y);
    const sz = Math.abs(this.scale.z);
    if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz))
      return;

    const selected = Gizmo.isSelected;
    Gizmo.scope(new Transform(this.worldPosition, Rotation.identity), () => {
      Gizmo.draw.color = selected ? new Color(0.4, 0.92, 1, 0.92) : new Color(0.35, 0.85, 1, 0.3);
      Gizmo.draw.lineBBox(BBox.fromPositionAndSize(Vector3.zero, new Vector3(sx, sy, sz)));
    });
  }
}

/** Audio listeners per scene. */
const listeners = new SceneRegistry<AudioListener>();

/**
 * When enabled, the scene is heard from this object instead of the camera (engine `AudioListener`, ported from
 * upstream engine `engine/Sandbox.Engine/Scene/Components/Audio/AudioListener.cs`, MIT). The browser mixes for one
 * listener, so with several the first enabled one wins.
 */
@register("Sandbox.AudioListener", { title: "Listener", icon: "hearing", category: "Audio", aliases: ["SoundListener", "Sandbox.SoundListener"] })
export class AudioListener extends Component {
  /** Hear from this position but face the way the camera faces. */
  @property
  useCameraDirection = true;

  /** The first enabled listener in `scene`, or null. */
  static activeIn(scene: Scene): AudioListener | null {
    const set = listeners.get(scene);
    if (set)
      for (const listener of set)
        if (listener.active)
          return listener;

    return null;
  }

  /** Register with the scene. */
  protected override onEnabled(): void {
    const scene = this.scene;
    if (scene)
      listeners.add(scene, this);
  }

  /** Unregister. */
  protected override onDisabled(): void {
    const scene = this.scene;
    if (scene)
      listeners.remove(scene, this);
  }
}
