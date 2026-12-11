import { Component } from "../../core/component.ts";
import { Game } from "../../core/game.ts";
import { GameObject, GameObjectFlags } from "../../core/gameobject.ts";
import type { Scene } from "../../core/scene.ts";
import { RealTime, Time } from "../../core/time.ts";
import { property, register } from "../../core/type-library.ts";
import { Color } from "../../math/color.ts";
import { Curve } from "../../math/curve.ts";
import { Gradient } from "../../math/gradient.ts";
import { Rotation } from "../../math/rotation.ts";
import { Transform } from "../../math/transform.ts";
import { Vector2 } from "../../math/vector2.ts";
import { Vector3 } from "../../math/vector3.ts";
import { Material, Model, Texture } from "../../resources/assets.ts";
import { RenderOptions } from "../render-options.ts";
import { ModelRenderer, PointLight } from "../rendering.ts";
import { BlendMode } from "../post-processing.ts";
import { SceneRegistry } from "../scene-registry.ts";
import { FilterMode, Sprite, SpriteAnimationState, type SpriteAnimation } from "../sprite.ts";
import { ParticleEffect, removeCallback } from "./particle-effect.ts";
import { CurveCodec, GradientCodec, ParticleFloat, ParticleGradient } from "./particle-values.ts";
import { Particle, ParticleListener } from "./particle.ts";

/** How a particle sprite faces (engine `ParticleSpriteRenderer.BillboardAlignment`). */
export enum BillboardAlignment {
  /** Face the camera, with roll. */
  LookAtCamera,
  /** Face the camera around the up axis only, with roll. */
  RotateToCamera,
  /** Use the particle's pitch, yaw and roll. */
  Particle,
  /** Use the GameObject's rotation combined with the particle's. */
  Object,
}

/** Particle draw order (engine `ParticleSpriteRenderer.ParticleSortMode`). */
export enum ParticleSortMode {
  /** Emission order. */
  Unsorted,
  /** Back to front. */
  ByDistance,
}

export { FilterMode };

/** Default render options JSON, shared by fresh renderers. */
function defaultRenderOptions(): RenderOptions {
  return new RenderOptions();
}

/**
 * Draws the particles of the {@link ParticleEffect} on its GameObject (engine `Sandbox.ParticleRenderer`, MIT).
 * Subclasses read the effect's particles; the client renderer draws them.
 */
export abstract class ParticleRenderer extends Component {
  static override executeInEditor = true;

  /** Render layers (engine `Renderer.RenderOptions`). */
  @property({ kind: "value", codec: RenderOptions.codec, group: "Advanced Rendering", optional: true }) renderOptions = defaultRenderOptions();

  /** The effect whose particles this draws. */
  particleEffect: ParticleEffect | null = null;

  private readonly createdCallback = (p: Particle) => this.onParticleCreated(p);
  private readonly postStepCallback = (delta: number) => this.onPostStep(delta);

  protected override onEnabled(): void {
    this.particleEffect = this.getComponent(ParticleEffect, true);
    if (this.particleEffect) {
      this.particleEffect.onParticleCreated.push(this.createdCallback);
      this.particleEffect.onPostStep.push(this.postStepCallback);
    }
  }

  protected override onDisabled(): void {
    const effect = this.particleEffect;
    if (effect) {
      removeCallback(effect.onParticleCreated, this.createdCallback);
      removeCallback(effect.onPostStep, this.postStepCallback);
      effect._onControllerDisabled(this);
    }
  }

  /** A particle became live. */
  protected onParticleCreated(_p: Particle): void {}

  /** The effect finished a step. */
  protected onPostStep(_delta: number): void {}
}

/** Active sprite particle renderers per scene, for the client renderer. */
export const particleSpriteRenderers = new SceneRegistry<ParticleSpriteRenderer>();

/**
 * Renders particles as 2D sprites, static or animated (engine `Sandbox.ParticleSpriteRenderer`, MIT): billboard
 * alignment, sprite sheets, additive or alpha blending, soft depth feathering, camera fading, fog, lighting and
 * motion blur. Data only; the client renderer's particle pass draws it.
 */
@register("Sandbox.ParticleSpriteRenderer", { title: "Particle Sprite Renderer", icon: "favorite", category: "Effects" })
export class ParticleSpriteRenderer extends ParticleRenderer {
  /** The sprite to draw; static or animated. */
  @property({ kind: "value", codec: Sprite.codec }) sprite: Sprite | null = null;

  /** The animation that starts playing. */
  @property({ kind: "string", title: "Animation", group: "Animation" })
  get startingAnimationName(): string {
    return this.currentAnimation?.name ?? this.sprite?.animations[0]?.name ?? "";
  }

  set startingAnimationName(value: string) {
    if (!this.sprite)
      return;

    const index = this.sprite.getAnimationIndex(value);
    if (index >= 0)
      this.setAnimation(index);
  }

  /** Animation speed multiplier. */
  @property({ group: "Animation" })
  get playbackSpeed(): number {
    return this.animationState.playbackSpeed;
  }

  set playbackSpeed(value: number) {
    this.animationState.playbackSpeed = value;
  }

  /** Sprite scale. */
  @property({ group: "Rendering", range: { min: 0, max: 2 } }) scale = 1;

  /** Additive blending. */
  @property({ group: "Rendering" }) additive = false;

  /** Cast shadows. */
  @property({ group: "Rendering", title: "Cast Shadows" }) shadows = false;

  /** Lit by the scene's lights, ambient and envmap (non-directionally, like the engine's particle lighting). */
  @property({ group: "Rendering" }) lighting = false;

  /** Drawn without blending. */
  @property({ group: "Rendering" }) opaque = false;

  /** Texture filtering. */
  @property({ enum: FilterMode, group: "Rendering" }) textureFilter = FilterMode.Bilinear;

  /** Billboard alignment. */
  @property({ enum: BillboardAlignment, group: "Rendering" }) alignment = BillboardAlignment.LookAtCamera;

  /** Draw order. */
  @property({ enum: ParticleSortMode, group: "Rendering" }) sortMode = ParticleSortMode.Unsorted;

  /** Softens intersections with geometry over this distance. */
  @property({ group: "Rendering", range: { min: 0, max: 50 } }) depthFeather = 0;

  /** Sprites closer to the camera than this are invisible. */
  @property({ group: "Rendering", range: { min: 0, max: 64 }, optional: true }) cameraFadeNear = 0;

  /** Sprites further than this are opaque; between the two they fade. Zero disables the fade. */
  @property({ group: "Rendering", range: { min: 0, max: 256 }, optional: true }) cameraFadeFar = 0;

  /** How much fog applies. */
  @property({ group: "Rendering", range: { min: 0, max: 1 } }) fogStrength = 1;

  /** Draw over a refracted background (needs {@link normalTexture}); not supported by the web renderer yet. */
  @property({ group: "Refraction", optional: true }) refraction = false;

  /** Tangent-space normal map for refraction. */
  @property({ kind: "resource", resource: "texture", group: "Refraction", optional: true }) normalTexture: Texture | null = null;

  /** Refraction offset in pixels. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Refraction", range: { min: 0, max: 64 }, optional: true }) refractionStrength = ParticleFloat.constant(8);

  /** Align to the velocity direction. */
  @property({ group: "Face Velocity" }) faceVelocity = false;

  /** Degrees added when facing velocity. */
  @property({ group: "Face Velocity", range: { min: 0, max: 360 } }) rotationOffset = 0;

  /** Smear copies along the velocity. */
  @property({ group: "Motion Blur" }) motionBlur = false;

  /** Also smear ahead of the particle. */
  @property({ group: "Motion Blur" }) leadingTrail = true;

  /** Copies per unit of speed. */
  @property({ group: "Motion Blur", range: { min: 0, max: 1 } }) blurAmount = 0.5;

  /** Spacing between copies. */
  @property({ group: "Motion Blur", range: { min: 0, max: 1 } }) blurSpacing = 0.5;

  /** Opacity falloff per copy. */
  @property({ group: "Motion Blur", range: { min: 0, max: 1 } }) blurOpacity = 0.5;

  /** Playback of the current animation. */
  readonly animationState = new SpriteAnimationState();

  private currentAnimationIndex = 0;
  private registeredIn: Scene | null = null;

  /** The animation playing, or null. */
  get currentAnimation(): SpriteAnimation | null {
    return this.sprite?.getAnimation(this.currentAnimationIndex) ?? null;
  }

  /** More than one animation. */
  get isAnimated(): boolean {
    return (this.sprite?.animations.length ?? 0) > 1;
  }

  /** Particles are depth sorted. */
  get isSorted(): boolean {
    return this.sortMode !== ParticleSortMode.Unsorted;
  }

  /** Pivot, 0-1 (engine `Pivot`: the animation's origin). */
  get pivot(): Vector2 {
    return this.currentAnimation?.origin ?? new Vector2(0.5, 0.5);
  }

  /** The texture of the current frame (engine `RenderTexture`), or null for transparent. */
  get renderTexture(): string | null {
    const animation = this.currentAnimation;
    if (!animation)
      return null;

    return animation.frames[this.animationState.currentFrameIndex]?.texture ?? null;
  }

  /** Play the animation at `index`. */
  setAnimation(index: number): void {
    if (!this.sprite || index < 0 || index >= this.sprite.animations.length)
      return;

    this.currentAnimationIndex = index;
    this.animationState.currentFrameIndex = 0;
  }

  /** @internal Advance the sprite animation (the particle pass calls this once a frame). */
  _advanceFrame(): void {
    this.animationState.tryAdvanceFrame(this.currentAnimation, Game.isPlaying ? Time.delta : RealTime.delta);
  }

  protected override onAwake(): void {
    this.tags.add("particles");
  }

  protected override onEnabled(): void {
    super.onEnabled();
    const scene = this.scene;
    if (scene) {
      particleSpriteRenderers.add(scene, this);
      this.registeredIn = scene;
    }
  }

  protected override onDisabled(): void {
    super.onDisabled();
    if (this.registeredIn) {
      particleSpriteRenderers.remove(this.registeredIn, this);
      this.registeredIn = null;
    }
  }
}

/**
 * Modifies an effect's particles every step (engine `Sandbox.ParticleController`, MIT). Finds the effect on this
 * object or an ancestor.
 */
export abstract class ParticleController extends Component {
  static override executeInEditor = true;

  /** The effect being controlled. */
  particleEffect: ParticleEffect | null = null;

  private readonly beforeStep = (delta: number) => this.onBeforeStep(delta);
  private readonly afterStep = (delta: number) => this.onAfterStep(delta);
  private readonly particleStep = (p: Particle, delta: number) => this.onParticleStep(p, delta);
  private readonly created = (p: Particle) => this.onParticleCreated(p);
  private readonly destroyed = (p: Particle) => this.onParticleDestroyed(p);

  protected override onEnabled(): void {
    const effect = this.getComponentInParent(ParticleEffect, true, true);
    this.particleEffect = effect;
    if (!effect)
      return;

    effect.onPreStep.push(this.beforeStep);
    effect.onStep.push(this.particleStep);
    effect.onPostStep.push(this.afterStep);
    effect.onParticleCreated.push(this.created);
    effect.onParticleDestroyed.push(this.destroyed);
  }

  protected override onDisabled(): void {
    const effect = this.particleEffect;
    if (!effect)
      return;

    removeCallback(effect.onPreStep, this.beforeStep);
    removeCallback(effect.onStep, this.particleStep);
    removeCallback(effect.onPostStep, this.afterStep);
    removeCallback(effect.onParticleCreated, this.created);
    removeCallback(effect.onParticleDestroyed, this.destroyed);
    effect._onControllerDisabled(this);
  }

  /** Before the particles step. */
  protected onBeforeStep(_delta: number): void {}

  /** After the particles step. */
  protected onAfterStep(_delta: number): void {}

  /** For each particle as it steps, with its life delta. */
  protected onParticleStep(_particle: Particle, _delta: number): void {}

  /** A particle became live. */
  protected onParticleCreated(_p: Particle): void {}

  /** A particle was destroyed. */
  protected onParticleDestroyed(_p: Particle): void {}
}

/** Attracts particles to a GameObject (engine `Sandbox.ParticleAttractor`, MIT). */
@register("Sandbox.ParticleAttractor", { title: "Particle Attractor", icon: "attractions", category: "Effects" })
export class ParticleAttractor extends ParticleController {
  /** What to attract toward. */
  @property({ kind: "gameobject" }) target: GameObject | null = null;

  /** Pull strength. */
  @property({ kind: "value", codec: ParticleFloat.codec }) force = ParticleFloat.constant(2);

  /** Distance cap on the pull. */
  @property({ kind: "value", codec: ParticleFloat.codec }) maxForce = ParticleFloat.constant(10);

  /** Random jitter on the target. */
  @property({ kind: "value", codec: ParticleFloat.codec }) randomness = ParticleFloat.constant(0);

  /** Spread each particle's target within this radius. */
  @property radius = 0;

  private hasTarget = false;
  private targetX = 0;
  private targetY = 0;
  private targetZ = 0;

  protected override onBeforeStep(): void {
    const target = this.target;
    this.hasTarget = !!target?.isValid;
    if (this.hasTarget) {
      const p = target!.worldPosition;
      this.targetX = p.x;
      this.targetY = p.y;
      this.targetZ = p.z;
    }
  }

  protected override onParticleStep(particle: Particle, delta: number): void {
    if (!this.hasTarget)
      return;

    let tx = this.targetX, ty = this.targetY, tz = this.targetZ;
    const force = this.force.evaluate(delta, particle.rand(23562));
    const maxForce = this.maxForce.evaluate(delta, particle.rand(6235));
    const randomness = this.randomness.evaluate(delta, particle.rand(71235));

    if (this.radius > 0) {
      let ox = particle.rand(1235) - 0.5, oy = particle.rand(6211) - 0.5, oz = particle.rand(1212) - 0.5;
      const l = Math.sqrt(ox * ox + oy * oy + oz * oz) || 1;
      const k = (this.radius * particle.rand(1623) * 2) / l;
      ox *= k;
      oy *= k;
      oz *= k;
      tx += ox;
      ty += oy;
      tz += oz;
    }

    if (randomness > 0) {
      const z = Math.random() * 2 - 1, a = Math.random() * Math.PI * 2, r = Math.cbrt(Math.random()) * randomness, xy = Math.sqrt(1 - z * z);
      tx += Math.cos(a) * xy * r;
      ty += Math.sin(a) * xy * r;
      tz += z * r;
    }

    let dx = tx - particle.px, dy = ty - particle.py, dz = tz - particle.pz;
    let distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (distance > 0.0001) {
      dx /= distance;
      dy /= distance;
      dz /= distance;
    }

    if (distance > maxForce)
      distance = maxForce;

    const k = delta * force * distance;
    particle.vx += dx * k;
    particle.vy += dy * k;
    particle.vz += dz * k;
  }
}

/** Hidden, unsaved helper objects that particles own (lights, models). */
function createParticleObject(scene: Scene | null, name: string): GameObject {
  const go = new GameObject(true, name, scene);
  go.flags |= GameObjectFlags.Hidden | GameObjectFlags.NotSaved | GameObjectFlags.NotNetworked;
  return go;
}

/**
 * Gives particles point lights (engine `Sandbox.ParticleLightRenderer`, MIT). Each light is a hidden PointLight
 * object (engine creates a ScenePointLight), so the renderer's lighting picks it up like any other light.
 */
@register("Sandbox.ParticleLightRenderer", { title: "Particle Light Renderer", icon: "tips_and_updates", category: "Effects" })
export class ParticleLightRenderer extends ParticleController {
  /** Share of particles that get a light. */
  @property({ group: "Performance", range: { min: 0, max: 1 } }) ratio = 1;

  /** Most lights at once. */
  @property({ kind: "int", group: "Performance" }) maximumLights = 8;

  /** Lights cast shadows. */
  @property({ group: "Performance" }) castShadows = false;

  /** Radius multiplier on the particle size. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Light Description" }) scale = ParticleFloat.constant(32);

  /** The light's linear attenuation term (engine sets `ScenePointLight.LinearAttenuation`). */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Light Description" }) attenuation = ParticleFloat.constant(1);

  /** Brightness over life. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Light Description" }) brightness = ParticleFloat.constant(1);

  /** Light color over life. */
  @property({ kind: "value", codec: ParticleGradient.codec, group: "Light Description" }) lightColor = ParticleGradient.constant(Color.white);

  /** Multiply by the particle's color and alpha. */
  @property({ group: "Light Description" }) useParticleColor = true;

  /** @internal Lights alive. */
  _currentLightCount = 0;

  protected override onParticleCreated(p: Particle): void {
    if (Math.random() > this.ratio || this._currentLightCount > this.maximumLights)
      return;

    this._currentLightCount++;
    p.addListener(new ParticleLight(this), this);
  }
}

const lightColor = { r: 0, g: 0, b: 0, a: 0 };

/** A particle's point light (engine `ParticleLight`). */
class ParticleLight extends ParticleListener {
  private go: GameObject | null = null;
  private light: PointLight | null = null;

  constructor(private readonly renderer: ParticleLightRenderer) {
    super();
  }

  onEnabled(): void {
    this.go = createParticleObject(this.renderer.scene, "Particle Light");
    this.light = this.go.addComponent(PointLight);
  }

  onDisabled(): void {
    this.renderer._currentLightCount--;
    this.go?.destroy();
    this.go = null;
    this.light = null;
  }

  onUpdate(p: Particle): void {
    const light = this.light;
    if (!light || !this.go?.isValid)
      return;

    const r = this.renderer;
    const brightness = r.brightness.evaluateFor(p, 2346);
    const c = r.lightColor.evaluateForInto(p, 6342, lightColor);
    const k = c.a * brightness;
    let cr = c.r * k, cg = c.g * k, cb = c.b * k;
    if (r.useParticleColor) {
      const pk = p.alpha * p.a;
      cr *= p.r * pk;
      cg *= p.g * pk;
      cb *= p.b * pk;
    }

    light.shadows = r.castShadows;
    light.lightColor = new Color(cr, cg, cb, 1);
    light.radius = r.scale.evaluateFor(p, 43) * p.sx;

    // Engine writes Attenuation to the light's LINEAR term (`so.LinearAttenuation`); the quadratic term keeps the
    // ScenePointLight default of 1.
    light.linearAttenuation = r.attenuation.evaluateFor(p, 4323);

    this.go.worldPosition = new Vector3(p.px, p.py, p.pz);
  }
}

/** One model choice for {@link ParticleModelRenderer} (engine `ParticleModelRenderer.ModelEntry`). */
interface ModelEntryJson {
  Model?: string | null;
  MaterialGroup?: string | null;
  BodyGroups?: unknown;
}

/**
 * Renders particles as models (engine `Sandbox.ParticleModelRenderer`, MIT). Each particle owns a hidden
 * ModelRenderer object (engine creates a SceneObject) that follows its position, rotation, size and color.
 */
@register("Sandbox.ParticleModelRenderer", { title: "Particle Model Renderer", icon: "category", category: "Effects" })
export class ParticleModelRenderer extends ParticleController {
  /** Render layers. */
  @property({ kind: "value", codec: RenderOptions.codec, group: "Advanced Rendering", optional: true }) renderOptions = defaultRenderOptions();

  /** Models to pick from (`{ Model, MaterialGroup, BodyGroups }`). */
  @property({ kind: "json" }) choices: ModelEntryJson[] = [{ Model: "models/dev/box.vmdl", MaterialGroup: null }];

  /** Material override. */
  @property(Material) materialOverride: Material | null = null;

  /** Skinned model whose bones local-space particles follow (bone following is not ported). */
  @property({ kind: "component" }) target: Component | null = null;

  /** Rotate the models with this GameObject. */
  @property rotateWithGameObject = false;

  /** Model scale. */
  @property({ kind: "value", codec: ParticleFloat.codec }) scale = ParticleFloat.constant(1);

  /** Cast shadows. */
  @property castShadows = true;

  protected override onParticleCreated(p: Particle): void {
    p.addListener(new ParticleModel(this), this);
  }
}

/** A particle's model (engine `ParticleModel`). */
class ParticleModel extends ParticleListener {
  private go: GameObject | null = null;
  private model: ModelRenderer | null = null;

  constructor(private readonly renderer: ParticleModelRenderer) {
    super();
  }

  onEnabled(): void {
    const choices = this.renderer.choices ?? [];
    const entry = choices.length ? choices[Math.floor(Math.random() * choices.length)] : null;
    this.go = createParticleObject(this.renderer.scene, "Particle Model");
    this.go.tags.parse(this.renderer.gameObject.tags.toString());
    const model = this.go.addComponent(ModelRenderer);
    model.model = Model.load(entry?.Model ?? "models/dev/box.vmdl");
    model.materialGroup = entry?.MaterialGroup ?? null;
    this.model = model;
  }

  onDisabled(): void {
    this.go?.destroy();
    this.go = null;
    this.model = null;
  }

  onUpdate(p: Particle): void {
    const model = this.model;
    if (!model || !this.go?.isValid)
      return;

    const r = this.renderer;
    let rotation = Rotation.from(p.pitch, p.yaw, p.roll);
    if (r.rotateWithGameObject)
      rotation = r.worldRotation.mul(rotation);

    const s = r.scale.evaluateFor(p, 2356);
    this.go.worldTransform = new Transform(new Vector3(p.px, p.py, p.pz), rotation, new Vector3(p.sx * s, p.sy * s, p.sz * s));
    model.tint = new Color(p.r, p.g, p.b, p.a * p.alpha);
    model.sceneObject.castShadows = r.castShadows;
    model.materialOverride = r.materialOverride;
  }
}

/**
 * A trail per particle (engine `Sandbox.ParticleTrailRenderer`, MIT). Serialized for round-trips; the web renderer
 * does not draw particle trails yet.
 */
@register("Sandbox.ParticleTrailRenderer", { title: "Particle Trail Renderer", icon: "category", category: "Effects" })
export class ParticleTrailRenderer extends ParticleController {
  /** Render layers. */
  @property({ kind: "value", codec: RenderOptions.codec, group: "Advanced Rendering", optional: true }) renderOptions = defaultRenderOptions();

  /** Points per trail. */
  @property({ kind: "int", group: "Trail" }) maxPoints = 64;

  /** Distance between points. */
  @property({ group: "Trail" }) pointDistance = 8;

  /** Seconds a point lives. */
  @property({ group: "Trail" }) lifeTime = 2;

  /** Texture settings (engine `TrailTextureConfig`). */
  @property({ kind: "json", group: "Appearance" }) texturing: Record<string, unknown> = { Material: null, WorldSpace: true, UnitsPerTexture: 10, Scale: 1, Offset: 0, Scroll: 0, FilterMode: "Anisotropic", TextureAddressMode: "Wrap", Clamp: false };

  /** Color along the trail. */
  @property({ kind: "value", codec: GradientCodec, group: "Appearance" }) color = Gradient.fromColor(Color.cyan);

  /** Width along the trail. */
  @property({ kind: "value", codec: CurveCodec, group: "Appearance" }) width = Curve.from(5);

  /** Tint with the particle color. */
  @property({ group: "Particles" }) tintFromParticle = true;

  /** Scale with the particle size. */
  @property({ group: "Particles" }) scaleFromParticle = true;

  /** Wireframe. */
  @property({ group: "Rendering" }) wireframe = false;

  /** Opaque. */
  @property({ group: "Rendering" }) opaque = true;

  /** Cast shadows. */
  @property({ group: "Rendering" }) castShadows = false;

  /** Blend mode when not opaque. */
  @property({ enum: BlendMode, group: "Rendering" }) blendMode = BlendMode.Normal;
}

/**
 * Renders particles as text (engine `Sandbox.ParticleTextRenderer`, MIT). Serialized for round-trips; the web
 * renderer does not draw particle text yet.
 */
@register("Sandbox.ParticleTextRenderer", { title: "Particle Text Renderer", icon: "text_fields", category: "Effects" })
export class ParticleTextRenderer extends ParticleRenderer {
  /** Text and style (engine `TextRendering.Scope`). */
  @property({ kind: "json" }) text: unknown = null;

  /** Pivot. */
  @property pivot = new Vector2(0.5, 0.5);

  /** Scale. */
  @property({ range: { min: 0, max: 2 } }) scale = 1;

  /** Depth feathering. */
  @property({ range: { min: 0, max: 50 } }) depthFeather = 0;

  /** Camera fade start. */
  @property({ range: { min: 0, max: 64 } }) cameraFadeNear = 0;

  /** Camera fade end. */
  @property({ range: { min: 0, max: 256 } }) cameraFadeFar = 0;

  /** Fog strength. */
  @property({ range: { min: 0, max: 1 } }) fogStrength = 1;

  /** Additive. */
  @property additive = false;

  /** Cast shadows. */
  @property shadows = false;

  /** Lit. */
  @property lighting = false;

  /** Opaque. */
  @property opaque = false;

  /** Filtering. */
  @property({ enum: FilterMode }) textureFilter = FilterMode.Bilinear;

  /** Face velocity. */
  @property faceVelocity = false;

  /** Rotation offset when facing velocity. */
  @property({ range: { min: 0, max: 360 } }) rotationOffset = 0;

  /** Motion blur. */
  @property motionBlur = false;

  /** Leading trail. */
  @property leadingTrail = true;

  /** Blur amount. */
  @property({ range: { min: 0, max: 1 } }) blurAmount = 0.5;

  /** Blur spacing. */
  @property({ range: { min: 0, max: 1 } }) blurSpacing = 0.5;

  /** Blur opacity. */
  @property({ range: { min: 0, max: 1 } }) blurOpacity = 0.5;

  /** Alignment. */
  @property({ enum: BillboardAlignment }) alignment = BillboardAlignment.LookAtCamera;

  /** Sorting. */
  @property({ enum: ParticleSortMode }) sortMode = ParticleSortMode.Unsorted;
}
