import { ResourceLibrary } from "../resources/resource-library.ts";
import { registerPropertyClass, type ValueCodec } from "../core/type-library.ts";
import { Vector2 } from "../math/vector2.ts";

/** Texture filtering for sprites (engine `FilterMode`; values match the native enum). */
export enum FilterMode {
  /** Nearest texel. */
  Point = 0x0,
  /** Bilinear. */
  Bilinear = 0x14,
  /** Trilinear. */
  Trilinear = 0x15,
  /** Anisotropic. */
  Anisotropic = 0x55,
}

/** How an animation repeats (engine `Sprite.LoopMode`). */
export enum SpriteLoopMode {
  /** Play once and hold the last frame. */
  None,
  /** Restart from the loop start. */
  Loop,
  /** Bounce between the loop start and end. */
  PingPong,
}

/** One frame of a sprite animation. */
export interface SpriteFrame {
  /** Normalized texture path, or null for a transparent frame. */
  readonly texture: string | null;
}

/** A named sprite animation (engine `Sprite.Animation`). */
export interface SpriteAnimation {
  /** Animation name. */
  readonly name: string;
  /** Frames per second. */
  readonly frameRate: number;
  /** Pivot, 0-1 across the image (0.5, 0.5 is the center). */
  readonly origin: Vector2;
  /** How the animation repeats. */
  readonly loopMode: SpriteLoopMode;
  /** First frame of the loop, -1 for the first frame. */
  readonly loopStart: number;
  /** Last frame of the loop, -1 for the last frame. */
  readonly loopEnd: number;
  /** The frames. */
  readonly frames: readonly SpriteFrame[];
}

/** The JSON of one animation. */
interface SpriteAnimationJson {
  Name?: string;
  FrameRate?: number;
  Origin?: string;
  LoopMode?: string;
  LoopStart?: number;
  LoopEnd?: number;
  Frames?: Array<{ Texture?: string | null }>;
}

/**
 * A static or animated 2D image (engine `Sandbox.Sprite`, a GameResource), as sprite renderers reference it: an
 * embedded resource (`{ "$compiler": "embed", "data": { "Animations": [...] } }`) or a `.sprite` path. Immutable;
 * keeps its JSON so files round-trip byte-for-byte.
 */
export class Sprite {
  /** The animations; the first plays by default. */
  readonly animations: readonly SpriteAnimation[];

  /** The JSON this sprite was read from. */
  private readonly json: unknown;

  constructor(animations: readonly SpriteAnimation[], json: unknown = undefined) {
    this.animations = animations;
    this.json = json;
  }

  /** A one-frame sprite showing `texture` (engine `Sprite.FromTexture`). */
  static fromTexture(texture: string): Sprite {
    return new Sprite([{ name: "Default", frameRate: 15, origin: new Vector2(0.5, 0.5), loopMode: SpriteLoopMode.Loop, loopStart: -1, loopEnd: -1, frames: [{ texture: ResourceLibrary.normalizePath(texture) }] }]);
  }

  /** Index of the animation called `name` (case-insensitive), or -1. */
  getAnimationIndex(name: string): number {
    const lower = name.toLowerCase();
    return this.animations.findIndex((a) => a.name.toLowerCase() === lower);
  }

  /** The animation at `index`, or null. */
  getAnimation(index: number): SpriteAnimation | null {
    return this.animations[index] ?? null;
  }

  /** Parse an embedded sprite, or a `.sprite` path (an empty sprite until resource files are supported). */
  static fromJson(json: unknown): Sprite | null {
    if (json === null || json === undefined)
      return null;

    const data = typeof json === "object" ? ((json as { data?: unknown }).data ?? json) : null;
    const list = data && typeof data === "object" ? (data as { Animations?: SpriteAnimationJson[] }).Animations : undefined;
    const animations = (list ?? []).map((a): SpriteAnimation => ({
      name: a.Name ?? "Default",
      frameRate: a.FrameRate ?? 15,
      origin: a.Origin ? Vector2.parse(a.Origin) : new Vector2(0.5, 0.5),
      loopMode: a.LoopMode === "None" ? SpriteLoopMode.None : a.LoopMode === "PingPong" ? SpriteLoopMode.PingPong : SpriteLoopMode.Loop,
      loopStart: a.LoopStart ?? -1,
      loopEnd: a.LoopEnd ?? -1,
      frames: (a.Frames ?? []).map((f) => ({ texture: f.Texture ? ResourceLibrary.normalizePath(f.Texture) : null })),
    }));

    return new Sprite(animations, json);
  }

  /** the engine JSON form: the original JSON when unchanged, otherwise an embedded resource. */
  toJson(): unknown {
    if (this.json !== undefined)
      return this.json;

    return {
      $compiler: "embed",
      $source: null,
      data: {
        Animations: this.animations.map((a) => ({
          Name: a.name,
          FrameRate: a.frameRate,
          Origin: a.origin.toString(),
          LoopMode: SpriteLoopMode[a.loopMode],
          LoopStart: a.loopStart,
          LoopEnd: a.loopEnd,
          Frames: a.frames.map((f) => ({ Texture: f.texture, BroadcastMessages: [] })),
        })),
        __references: null,
      },
      compiled: null,
    };
  }

  /** Property codec. */
  static readonly codec: ValueCodec = {
    read: (json) => Sprite.fromJson(json),
    write: (value) => (value instanceof Sprite ? value.toJson() : value ?? null),
  };
}

/** Playback of one sprite animation (engine `Sprite.AnimationState`). */
export class SpriteAnimationState {
  /** The frame showing. */
  currentFrameIndex = 0;

  /** Playing backwards in a ping-pong loop. */
  isPingPonging = false;

  /** Seconds since the frame changed. */
  timeSinceLastFrame = 0;

  /** Speed multiplier; 0 pauses. */
  playbackSpeed = 1;

  /** The animation finished (non-looping) this advance. */
  justFinished = false;

  private lastAnimation: SpriteAnimation | null = null;

  /** Back to the first frame. */
  resetState(): void {
    this.currentFrameIndex = 0;
    this.isPingPonging = false;
    this.timeSinceLastFrame = 0;
  }

  /** Advance by `deltaTime` seconds; true when the frame changed. */
  tryAdvanceFrame(animation: SpriteAnimation | null, deltaTime: number): boolean {
    if (!animation || this.playbackSpeed === 0 || !(deltaTime >= 0))
      return false;

    if (animation !== this.lastAnimation) {
      this.lastAnimation = animation;
      this.resetState();
    }

    this.justFinished = false;
    const count = animation.frames.length;
    if (count <= 1) {
      this.currentFrameIndex = 0;
      this.timeSinceLastFrame = 0;
      return false;
    }

    const fps = animation.frameRate * Math.abs(this.playbackSpeed);
    if (!(fps > 0))
      return false;

    const frameTime = 1 / fps;
    let elapsed = this.timeSinceLastFrame + deltaTime;
    let advanced = false;
    const start = animation.loopStart < 0 ? 0 : Math.min(animation.loopStart, count - 1);
    const end = animation.loopEnd < 0 ? count - 1 : Math.min(Math.max(animation.loopEnd, start), count - 1);

    while (elapsed >= frameTime) {
      elapsed -= frameTime;
      advanced = true;
      const step = this.playbackSpeed < 0 !== this.isPingPonging ? -1 : 1;
      let next = this.currentFrameIndex + step;

      if (animation.loopMode === SpriteLoopMode.None) {
        if (next >= count || next < 0) {
          next = Math.max(0, Math.min(count - 1, next));
          this.justFinished = true;
          this.currentFrameIndex = next;
          elapsed %= frameTime;
          break;
        }
      } else if (animation.loopMode === SpriteLoopMode.Loop) {
        if (next > end) {
          next = start;
          this.justFinished = true;
        } else if (next < start) {
          next = end;
          this.justFinished = true;
        }
      } else if (next > end || next < start) {
        this.isPingPonging = !this.isPingPonging;
        next = this.currentFrameIndex - step;
        if (next < start || next > end)
          next = this.currentFrameIndex;
      }

      this.currentFrameIndex = next;
    }

    this.timeSinceLastFrame = elapsed;
    return advanced;
  }
}

registerPropertyClass(Sprite, { kind: "value", codec: Sprite.codec });
