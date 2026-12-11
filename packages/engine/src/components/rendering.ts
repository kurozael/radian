import { Scene } from "../core/scene.ts";
import { Component } from "../core/component.ts";
import { property, register } from "../core/type-library.ts";
import { Color } from "../math/color.ts";
import { Vector2 } from "../math/vector2.ts";
import { Vector3 } from "../math/vector3.ts";
import { Rotation } from "../math/rotation.ts";
import { Transform } from "../math/transform.ts";
import { BBox } from "../math/bbox.ts";
import { Ray } from "../math/ray.ts";
import { Matrix4 } from "../math/matrix4.ts";
import { Gizmo } from "../render/gizmo.ts";
import { BlendMode } from "./blend-mode.ts";
import { Curve } from "../math/curve.ts";
import { Gradient } from "../math/gradient.ts";
import { Time } from "../core/time.ts";
import type { GameObject } from "../core/gameobject.ts";
import { Material, Model, type Texture } from "../resources/assets.ts";
import { SceneObject } from "./render-attributes.ts";
import { RenderOptions } from "./render-options.ts";
import { SceneRegistry } from "./scene-registry.ts";
import { FilterMode, Sprite, SpriteAnimationState, type SpriteAnimation } from "./sprite.ts";
import { CurveCodec, GradientCodec } from "./particles/particle-values.ts";

/** Engine `ModelRenderer.ShadowRenderType`. */
export enum RenderType {
  Off,
  On,
  ShadowsOnly,
}

/** the engine's `ModelRenderer.Materials` JSON: material overrides keyed by the model's material slot index. */
export interface ModelMaterialOverrides {
  indexed?: Record<string, { Id?: string; Path?: string } | string | null>;
}

/** Draws a {@link Model} (engine `ModelRenderer`). Data only; the client renderer draws it. */
@register("Sandbox.ModelRenderer", { title: "Model Renderer", icon: "view_in_ar", category: "Rendering" })
export class ModelRenderer extends Component {
  static override executeInEditor = true;

  @property(Model) model: Model | null = null;
  @property(Material) materialOverride: Material | null = null;
  @property("string") materialGroup: string | null = null;
  @property tint: Color = Color.white;
  @property({ enum: RenderType }) renderType: RenderType = RenderType.On;

  /**
   * Per-slot material overrides (engine `ModelRenderer.Materials`, `SetOverride( index, material )`), kept in the engine's
   * JSON shape so scenes round-trip. A slot indexes the model's materials in order.
   */
  @property("json") materials: ModelMaterialOverrides | null = null;

  /** Render layers (engine `Renderer.RenderOptions`). */
  @property({ kind: "value", codec: RenderOptions.codec, group: "Advanced Rendering", optional: true }) renderOptions = new RenderOptions();

  /** Create child GameObjects for model attachments (engine `ModelRenderer.CreateAttachments`). */
  @property({ kind: "boolean", group: "Advanced Rendering", optional: true }) createAttachments = false;

  /** Optional forced LOD level (engine `ModelRenderer.LodOverride`). */
  @property({ kind: "json", hide: true, optional: true }) lodOverride: number | null = null;

  /** Legacy body-group bitmask preserved on save. */
  @property({ kind: "json", hide: true, optional: true }) bodyGroups: number | null = null;

  /** Per-object shader attributes and render flags (engine `SceneObject` / `SceneModel`). */
  readonly sceneObject = new SceneObject();

  /** The {@link materials} override for the model material named `gltfName`, or null. */
  slotMaterialOverride(gltfName: string): Material | null {
    const indexed = this.materials?.indexed;
    if (!indexed || !this.model)
      return null;

    const slot = this.model.materialSlot(gltfName);
    const entry = slot < 0 ? null : indexed[slot];
    const path = typeof entry === "string" ? entry : entry?.Path;
    return path ? Material.load(path) : null;
  }

  /** Engine alias. */
  get sceneModel(): SceneObject {
    return this.sceneObject;
  }

  /** The scene this renderer is listed in {@link modelRenderers} for while enabled. */
  private registeredIn: Scene | null = null;

  /** List the renderer for its scene's render-mesh traces. */
  protected override onEnabled(): void {
    const scene = this.scene;
    if (scene) {
      modelRenderers.add(scene, this);
      this.registeredIn = scene;
    }
  }

  /** Take the renderer out of its scene's render-mesh traces. */
  protected override onDisabled(): void {
    if (this.registeredIn) {
      modelRenderers.remove(this.registeredIn, this);
      this.registeredIn = null;
    }
  }

  /** Model-space bounds transformed to world space; zero-size at the origin when no model. */
  get bounds(): BBox {
    const model = this.model;
    if (!model?.isLoaded)
      return BBox.fromPositionAndSize(this.worldPosition, 0);

    return model.bounds.transform(this.worldTransform);
  }
}

/** Skinned variant (engine `SkinnedModelRenderer`). Animation is not implemented yet; renders in bind pose. */
@register("Sandbox.SkinnedModelRenderer", { title: "Skinned Model Renderer", icon: "accessibility", category: "Rendering" })
export class SkinnedModelRenderer extends ModelRenderer {
  @property("boolean") useAnimGraph = true;
}

/** Engine `CameraComponent.Axis` - which axis FieldOfView measures. */
export enum FovAxis {
  Horizontal,
  Vertical,
}

/** Which render buffers a camera clears before drawing (engine `ClearFlags`). */
export enum ClearFlags {
  None = 0,
  Color = 1,
  Depth = 2,
  Stencil = 4,
  All = 7,
}

/** A view into the scene (engine `CameraComponent`). */
@register("Sandbox.CameraComponent", { title: "Camera", icon: "videocam", category: "Rendering" })
export class CameraComponent extends Component {
  static override executeInEditor = true;

  @property backgroundColor: Color = new Color(0.33333, 0.46275, 0.52157, 1);
  @property({ range: { min: 1, max: 179 } }) fieldOfView = 60;
  @property({ enum: FovAxis }) fovAxis: FovAxis = FovAxis.Horizontal;
  @property zNear = 10;
  @property zFar = 100000;
  @property isMainCamera = true;
  @property("int") priority = 1;
  @property orthographic = false;
  @property orthographicHeight = 1204;
  @property enablePostProcessing = true;
  @property("string") renderTags = "";
  @property("string") renderExcludeTags = "";
  /** Buffers cleared before rendering this camera. */
  @property({ kind: "flags", enum: ClearFlags, group: "Rendering", optional: true }) clearFlags: ClearFlags = ClearFlags.All;
  /** Normalized viewport rectangle (`x,y,w,h`). */
  @property({ kind: "string", group: "Rendering", optional: true }) viewport = "0,0,1,1";
  /** Stereo eye target preserved on save. */
  @property({ kind: "string", hide: true, optional: true }) targetEye = "None";
  /** Optional render target texture preserved on save. */
  @property({ kind: "json", hide: true, optional: true }) renderTexture: unknown = null;
  /** Optional post-process anchor preserved on save. */
  @property({ kind: "json", hide: true, optional: true }) postProcessAnchor: unknown = null;

  /** Viewport size in pixels, written by the renderer every frame. */
  screenSize = new Vector2(1280, 720);

  /** {@link Scene.updateCount} when this camera was first enabled, or -1 before that. */
  _enabledAtUpdate = -1;

  protected override onEnabled(): void {
    if (this._enabledAtUpdate < 0)
      this._enabledAtUpdate = this.scene?.updateCount ?? 0;
  }

  /**
   * Whether this camera's post process stack is built. engine builds it at the end of each scene update
   * (`PostProcessSystem`), so a camera created and rendered in between (`RenderToTexture` straight after setting up a
   * rig) renders with no post processing at all: no tonemapping, exposure 1, linear output.
   */
  get hasPostProcessStack(): boolean {
    const scene = this.scene;
    return this._enabledAtUpdate >= 0 && scene !== null && scene.updateCount > this._enabledAtUpdate;
  }

  /** Vertical field of view in degrees for the current aspect ratio. */
  get verticalFov(): number {
    if (this.fovAxis === FovAxis.Vertical)
      return this.fieldOfView;

    const aspect = this.screenSize.x / Math.max(1, this.screenSize.y);
    return (2 * Math.atan(Math.tan((this.fieldOfView * Math.PI) / 360) / aspect) * 180) / Math.PI;
  }

  /** Camera-relative view-projection (origin at the camera), as the renderer uses it. */
  viewProjection(target = new Matrix4()): Matrix4 {
    const view = new Matrix4().viewFromRotation(this.worldRotation);
    const projection = new Matrix4().perspectiveReverseZ(this.verticalFov, this.screenSize.x / Math.max(1, this.screenSize.y), this.zNear);
    return target.multiply(projection, view);
  }

  /** Ray from the camera through a pixel (engine `ScreenPixelToRay`). */
  screenPixelToRay(pixel: Vector2): Ray {
    return this.screenNormalToRay(new Vector2(pixel.x / this.screenSize.x, pixel.y / this.screenSize.y));
  }

  /** Ray through a 0-1 screen position (engine `ScreenNormalToRay`). */
  screenNormalToRay(normal: Vector2): Ray {
    const rot = this.worldRotation;
    const aspect = this.screenSize.x / Math.max(1, this.screenSize.y);
    const tanY = Math.tan((this.verticalFov * Math.PI) / 360);
    const x = (normal.x * 2 - 1) * tanY * aspect;
    const y = (1 - normal.y * 2) * tanY;
    const dir = rot.forward.add(rot.left.mul(-x)).add(rot.up.mul(y));
    return new Ray(this.worldPosition, dir);
  }

  /**
   * Project a world point to screen pixels (engine `PointToScreenPixels`). `isBehind`, when given, receives whether the
   * point is behind the camera (the engine's `out bool isBehind`; the porter's `{ value }` holder for `out` parameters).
   */
  pointToScreenPixels(world: Vector3, isBehind?: { value: boolean }): Vector2 {
    const local = this.worldRotation.inverse.rotate(world.sub(this.worldPosition));
    if (isBehind)
      isBehind.value = local.x <= 0;
    const depth = Math.max(Math.abs(local.x), 1e-6);
    const aspect = this.screenSize.x / Math.max(1, this.screenSize.y);
    const tanY = Math.tan((this.verticalFov * Math.PI) / 360);
    const nx = -local.y / (depth * tanY * aspect);
    const ny = local.z / (depth * tanY);
    return new Vector2((nx * 0.5 + 0.5) * this.screenSize.x, (0.5 - ny * 0.5) * this.screenSize.y);
  }

  /** Project a world point to 0-1 screen space (engine `PointToScreenNormal`). */
  pointToScreenNormal(world: Vector3, isBehind?: { value: boolean }): Vector2 {
    const position = this.pointToScreenPixels(world, isBehind);
    return new Vector2(position.x / this.screenSize.x, position.y / this.screenSize.y);
  }

  get forward(): Vector3 {
    return this.worldRotation.forward;
  }

  get rotation(): Rotation {
    return this.worldRotation;
  }

  /** Draw a wireframe cinema camera body, and the viewing frustum when selected. */
  protected override drawGizmos(): void {
    const selected = Gizmo.isSelected;
    Gizmo.scope(new Transform(this.worldPosition, this.worldRotation), () => {
      Gizmo.draw.color = selected ? new Color(0.45, 0.9, 1, 0.95) : new Color(0.76, 0.83, 0.9, 0.45);

      // Compact cinema camera body behind the origin.
      Gizmo.draw.lineBBox(new BBox(new Vector3(-16, -5, -5), new Vector3(-2, 5, 5)));

      // Truncated pyramid lens hood facing +X.
      const hoodBack = [
        new Vector3(-2, 3.5, 3.5),
        new Vector3(-2, -3.5, 3.5),
        new Vector3(-2, -3.5, -3.5),
        new Vector3(-2, 3.5, -3.5),
      ];
      const hoodFront = [
        new Vector3(6, 6, 4.5),
        new Vector3(6, -6, 4.5),
        new Vector3(6, -6, -4.5),
        new Vector3(6, 6, -4.5),
      ];
      Gizmo.draw.lineStrip(hoodBack, true);
      Gizmo.draw.lineStrip(hoodFront, true);
      for (let i = 0; i < 4; i++)
        Gizmo.draw.line(hoodBack[i], hoodFront[i]);

      // Twin film reels mounted on top of the camera body.
      Gizmo.draw.lineCircle(new Vector3(-12.5, 0, 9), Vector3.left, 3.8, 16);
      Gizmo.draw.lineCircle(new Vector3(-5.5, 0, 9), Vector3.left, 3.8, 16);

      // Up-indicator triangle on +Z above the lens hood.
      if (selected)
        Gizmo.draw.color = new Color(1, 0.88, 0.55, 0.95);
      Gizmo.draw.lineStrip([
        new Vector3(6, 3.5, 6),
        new Vector3(6, -3.5, 6),
        new Vector3(6, 0, 10),
      ], true);

      if (!selected)
        return;

      const aspect = Number.isFinite(this.screenSize.x) && Number.isFinite(this.screenSize.y) && this.screenSize.x > 0 && this.screenSize.y > 0
        ? this.screenSize.x / this.screenSize.y
        : 16 / 9;
      const nearDist = Math.max(1, Number.isFinite(this.zNear) ? this.zNear : 10);
      const rawFar = Number.isFinite(this.zFar) ? this.zFar : 600;
      const farDist = Math.max(nearDist + 32, Math.min(Math.max(nearDist + 64, rawFar), 600));

      let halfNearW: number;
      let halfNearH: number;
      let halfFarW: number;
      let halfFarH: number;

      if (this.orthographic) {
        const height = Number.isFinite(this.orthographicHeight) ? Math.abs(this.orthographicHeight) : 1204;
        halfNearH = Math.max(1, height * 0.5);
        halfNearW = halfNearH * aspect;
        halfFarH = halfNearH;
        halfFarW = halfNearW;
      } else {
        const vFov = Math.min(178, Math.max(1, Number.isFinite(this.verticalFov) ? this.verticalFov : 60));
        const tanHalfV = Math.tan((vFov * Math.PI) / 360);
        halfNearH = nearDist * tanHalfV;
        halfNearW = halfNearH * aspect;
        halfFarH = farDist * tanHalfV;
        halfFarW = halfFarH * aspect;
      }

      Gizmo.draw.color = new Color(0.45, 0.9, 1, 0.85);
      Gizmo.draw.lineFrustum(nearDist, farDist, halfNearW, halfNearH, halfFarW, halfFarH);

      // Soft indicator connecting the origin to the near clipping plane.
      Gizmo.draw.color = new Color(1, 0.92, 0.72, 0.4);
      const crossW = halfNearW * 0.35;
      const crossH = halfNearH * 0.35;
      Gizmo.draw.line(new Vector3(nearDist, -crossW, 0), new Vector3(nearDist, crossW, 0));
      Gizmo.draw.line(new Vector3(nearDist, 0, -crossH), new Vector3(nearDist, 0, crossH));
      if (this.orthographic) {
        Gizmo.draw.line(Vector3.zero, new Vector3(nearDist, 0, 0));
      } else {
        Gizmo.draw.line(Vector3.zero, new Vector3(nearDist, halfNearW, halfNearH));
        Gizmo.draw.line(Vector3.zero, new Vector3(nearDist, -halfNearW, halfNearH));
        Gizmo.draw.line(Vector3.zero, new Vector3(nearDist, -halfNearW, -halfNearH));
        Gizmo.draw.line(Vector3.zero, new Vector3(nearDist, halfNearW, -halfNearH));
      }
    });
  }
}

/** Clamp a light tint into a readable gizmo line color so dark or HDR lights remain visible. */
function visibleLightColor(color: Color, alpha: number): Color {
  const maxChannel = Math.max(color.r, color.g, color.b);
  if (!Number.isFinite(maxChannel) || maxChannel < 0.05)
    return new Color(0.88, 0.86, 0.76, alpha);

  const scale = maxChannel > 1 ? 1 / maxChannel : maxChannel < 0.45 ? 0.45 / maxChannel : 1;
  return new Color(
    Math.min(1, Math.max(0, color.r * scale)),
    Math.min(1, Math.max(0, color.g * scale)),
    Math.min(1, Math.max(0, color.b * scale)),
    alpha,
  );
}

/** Engine `Light.FogInfluence`: whether a light lights fog, and whether that lighting is shadowed. */
export enum FogInfluence {
  /** The light does not light fog. */
  Disabled,
  /** The light lights fog, shadowed. */
  Enabled,
  /** The light lights fog without sampling its shadows. */
  WithoutShadows,
}

/** Which shading components a light contributes to (engine `LightContribution`). */
export enum LightContribution {
  None = 0,
  Diffuse = 1,
  Specular = 2,
  Transmissive = 4,
}

/**
 * What every light shares (engine `Light`): the abstract base of {@link DirectionalLight}, {@link PointLight} and
 * {@link SpotLight}, so code holding any light can set its color and shadows.
 */
export abstract class Light extends Component {
  /** Tint (engine `LightColor`). */
  declare lightColor: Color;
  /** Brightness multiplier on the tint. */
  declare intensity: number;
  /** Color temperature in Kelvin; 6500 leaves the tint unchanged. */
  declare temperature: number;
  /** Whether it casts shadows. */
  declare shadows: boolean;
  /** Bias applied to shadow depth comparisons. */
  declare shadowBias: number;
  /** Shadow edge hardness, 0 softest. */
  declare shadowHardness: number;
}

Scene.cameraType = CameraComponent;

/** Sun light (engine `DirectionalLight`). Shines along the GameObject's forward. */
@register("Sandbox.DirectionalLight", { title: "Directional Light", icon: "light_mode", category: "Light" })
export class DirectionalLight extends Light {
  static override executeInEditor = true;

  /** Tint (engine `LightColor`), multiplied by {@link intensity} and {@link temperature}. */
  @property override lightColor: Color = new Color(0.93, 0.9, 0.77, 1);
  /** Brightness multiplier on the tint (engine `Light.Intensity`). */
  @property({ range: { min: 0, max: 10 } }) override intensity = 1;
  /** Color temperature in Kelvin; 6500 leaves the tint unchanged (engine `Light.Temperature`). */
  @property({ range: { min: 1000, max: 12000 } }) override temperature = 6500;
  /** Legacy ambient color added to the scene's AmbientLight (engine defaults it to transparent). */
  @property skyColor: Color = Color.transparent;
  /** Whether this light lights fog, and whether that lighting includes shadows (engine `Light.FogMode`). */
  @property({ enum: FogInfluence }) fogMode: FogInfluence = FogInfluence.Enabled;
  /** Strength of this light's contribution to fog lighting (engine `Light.FogStrength`). */
  @property({ range: { min: 0, max: 1 } }) fogStrength = 1;
  /** Cast cascaded shadows. */
  @property override shadows = true;
  /** Depth bias added to shadow comparisons, scaled per cascade (engine `Light.ShadowBias`). */
  @property({ range: { min: 0, max: 1 } }) override shadowBias = 0;
  /** Shadow edge hardness, 0 softest (engine `Light.ShadowHardness`). */
  @property({ range: { min: 0, max: 1 } }) override shadowHardness = 0;
  /** Cascades the view frustum is split into, capped by the renderer's quality settings. */
  @property({ kind: "int", range: { min: 1, max: 4 } }) shadowCascadeCount = 4;
  /** How cascades 2+ are distributed: 0 uniform, 1 fully logarithmic. */
  @property({ range: { min: 0, max: 1 } }) shadowCascadeSplitRatio = 0.91;
  /**
   * Add small-scale screen-space contact shadows on top of the cascaded shadow maps (engine `ContactShadows`):
   * fine contact detail the shadow maps miss, at some GPU cost.
   */
  @property({ group: "Shadows" }) contactShadows = true;
  /** Which shading lobes this light contributes to (Diffuse, Specular, Transmissive). */
  @property({ kind: "flags", enum: LightContribution, group: "Lighting", optional: true }) contribution: LightContribution = LightContribution.Diffuse | LightContribution.Specular;
  /** Mix baked and realtime shadows (engine `Light.MixedShadows`). */
  @property({ group: "Shadows", optional: true }) mixedShadows = false;
  /** Include static casters in realtime shadow maps (engine `Light.IncludeStaticShadowCasters`). */
  @property({ group: "Shadows", optional: true }) includeStaticShadowCasters = false;
  /** Legacy editor visualizer metadata preserved on save. */
  @property({ kind: "json", hide: true, optional: true }) visualizer: unknown = null;
  /** Legacy baked light slot preserved on save. */
  @property({ kind: "int", hide: true, optional: true }) bakeLightIndex = -1;
  /** Legacy light animation fields preserved on save. */
  @property({ kind: "boolean", hide: true, optional: true }) animationEnabled = false;
  @property({ kind: "string", hide: true, optional: true }) animationPattern = "Flicker";
  @property({ kind: "number", hide: true, optional: true }) animationDuration = 2;
  @property({ kind: "number", hide: true, optional: true }) animationSpeed = 1;
  @property({ kind: "number", hide: true, optional: true }) animationTimeOffset = 0;
  @property({ kind: "json", hide: true, optional: true }) animationCurve: unknown = null;
  @property({ kind: "json", hide: true, optional: true }) animationGradient: unknown = null;
  /**
   * Multiplies the renderer's cascade distance for this sun (engine `SceneDirectionalLight.SetCascadeDistanceScale`):
   * the shadowed range and each cascade's caster window grow together. Runtime only, not saved.
   */
  cascadeDistanceScale = 1;

  /** @internal This light's slot in its scene's directional light list while enabled, else -1 (see {@link sceneSun}). */
  _slot = -1;

  /** Engine creates the light's SceneDirectionalLight here, which appends it to the scene world's light list. */
  protected override onEnabled(): void {
    const scene = this.scene;
    if (!scene)
      return;

    const list = sceneLightList(scene);
    processLightRemovals(scene, list);
    this._slot = list.length++;
  }

  /**
   * Engine deletes the SceneDirectionalLight here, but the scene world only drops it after the next frame has rendered:
   * until then it keeps its slot and still lights the scene.
   */
  protected override onDisabled(): void {
    const scene = this.scene;
    if (!scene || this._slot < 0)
      return;

    sceneLightList(scene).pending.push({ slot: this._slot, light: this, removeAfter: scene.updateCount + 1 });
    this._slot = -1;
  }

  /**
   * The one DirectionalLight a scene renders with, or null. engine lights a view with a single directional light:
   * every `ShadowMapper.DoDirectionalLight` call replaces the view's `DirectionalLightCB`, one per light in the scene
   * world's light list, so the light in the last slot wins; the others light nothing and cast no shadows, though their
   * {@link skyColor} still adds to the ambient. The list is unordered: enabling a light appends it, so the most
   * recently enabled light wins until one is removed, and a removed light (disabled or destroyed) keeps its slot and
   * keeps lighting until the next frame has rendered, then the light in the last slot moves into its place. So after a
   * removal another light can take over, as in the engine (measured with ShipThumbnails' rigs: disabling the last of Key,
   * Fill, Rim hands the scene to Fill a frame later; of Fill, Key, Rim, to Key). `lights` defaults to the scene's
   * active DirectionalLights.
   */
  static sceneSun(scene: Scene, lights: readonly DirectionalLight[] = scene.getAllComponents(DirectionalLight, false)): DirectionalLight | null {
    const list = sceneLightList(scene);
    processLightRemovals(scene, list, lights);
    const last = list.length - 1;
    if (last < 0)
      return null;

    for (const light of lights)
      if (light._slot === last)
        return light;

    for (const removed of list.pending)
      if (removed.slot === last)
        return removed.light;

    return null;
  }

  /** Draw a compact sun disc and rays along `+X`, expanding to five parallel directional arrows when selected. */
  protected override drawGizmos(): void {
    const selected = Gizmo.isSelected;
    Gizmo.scope(new Transform(this.worldPosition, this.worldRotation), () => {
      if (!selected) {
        Gizmo.draw.color = visibleLightColor(this.lightColor, 0.6);
        Gizmo.draw.lineCircle(Vector3.zero, Vector3.forward, 8, 16);
        Gizmo.draw.lineCircle(Vector3.zero, Vector3.forward, 3, 12);
        const offsets = [
          new Vector3(0, 6, 0),
          new Vector3(0, -6, 0),
          new Vector3(0, 0, 6),
          new Vector3(0, 0, -6),
        ];
        for (const offset of offsets)
          Gizmo.draw.line(offset, offset.add(new Vector3(24, 0, 0)));
        return;
      }

      Gizmo.draw.color = visibleLightColor(this.lightColor, 0.95);
      Gizmo.draw.lineCircle(Vector3.zero, Vector3.forward, 10, 24);
      Gizmo.draw.lineCircle(Vector3.zero, Vector3.forward, 18, 24);

      // Eight short sunburst ticks around the outer sun ring.
      for (let i = 0; i < 8; i++) {
        const angle = (i / 8) * Math.PI * 2;
        const dy = Math.cos(angle);
        const dz = Math.sin(angle);
        Gizmo.draw.line(new Vector3(0, dy * 18, dz * 18), new Vector3(0, dy * 23, dz * 23));
      }

      // Five parallel directional arrows along +X (center plus four ring offsets).
      Gizmo.draw.arrow(Vector3.zero, new Vector3(80, 0, 0), 10, 4.5);
      const ringOffsets = [
        new Vector3(0, 14, 0),
        new Vector3(0, -14, 0),
        new Vector3(0, 0, 14),
        new Vector3(0, 0, -14),
      ];
      for (const offset of ringOffsets)
        Gizmo.draw.arrow(offset, offset.add(new Vector3(64, 0, 0)), 8, 3.5);
    });
  }
}

/** A removed DirectionalLight still holding its slot until the scene world drops it. */
interface PendingLightRemoval {
  /** The slot it holds. */
  slot: number;
  /** The light, which keeps lighting the scene meanwhile. */
  light: DirectionalLight;
  /** The {@link Scene.updateCount} after which it is dropped: the frame it was removed in has rendered. */
  removeAfter: number;
}

/** A scene's directional light list: its length, and removed lights still holding slots, oldest first. */
interface SceneLightList {
  /** Slots in use, enabled lights and pending removals together. */
  length: number;
  /** Removed lights still in the list. */
  pending: PendingLightRemoval[];
}

/** Each scene's directional light list (engine keeps one per scene world). */
const sceneLightLists = new WeakMap<Scene, SceneLightList>();

/** The directional light list of `scene`, created empty. */
function sceneLightList(scene: Scene): SceneLightList {
  let list = sceneLightLists.get(scene);
  if (!list) {
    list = { length: 0, pending: [] };
    sceneLightLists.set(scene, list);
  }

  return list;
}

/** Drop the removed lights whose frame has rendered, oldest first: the light in the last slot moves into each gap. */
function processLightRemovals(scene: Scene, list: SceneLightList, lights?: readonly DirectionalLight[]): void {
  if (list.pending.length === 0 || scene.updateCount <= list.pending[0].removeAfter)
    return;

  const active = lights ?? scene.getAllComponents(DirectionalLight, false);
  while (list.pending.length > 0 && scene.updateCount > list.pending[0].removeAfter) {
    const removed = list.pending.shift()!;
    const last = list.length - 1;
    if (removed.slot !== last) {
      let moved = false;
      for (const light of active) {
        if (light._slot === last) {
          light._slot = removed.slot;
          moved = true;
          break;
        }
      }

      if (!moved) {
        for (const other of list.pending) {
          if (other.slot === last) {
            other.slot = removed.slot;
            break;
          }
        }
      }
    }

    list.length = last;
  }
}

/** Flat ambient term (engine `AmbientLight`). Alpha blends envmap diffuse (0) with this color (1). */
@register("Sandbox.AmbientLight", { title: "Ambient Light", icon: "wb_twilight", category: "Light" })
export class AmbientLight extends Component {
  static override executeInEditor = true;

  /** Ambient light color outside of all light probes (engine defaults to `Color.Gray`). */
  @property color: Color = Color.gray;

  /** Draw a subtle double-ring sphere tinted with the ambient color. */
  protected override drawGizmos(): void {
    const selected = Gizmo.isSelected;
    Gizmo.scope(new Transform(this.worldPosition, this.worldRotation), () => {
      Gizmo.draw.color = visibleLightColor(this.color, selected ? 0.9 : 0.42);
      Gizmo.draw.lineSphere(Vector3.zero, 14, 20);
      Gizmo.draw.color = visibleLightColor(this.color, selected ? 0.55 : 0.24);
      Gizmo.draw.lineSphere(Vector3.zero, 8, 16);
    });
  }
}

/** Omni light (engine `PointLight`). */
@register("Sandbox.PointLight", { title: "Point Light", icon: "lightbulb", category: "Light" })
export class PointLight extends Light {
  static override executeInEditor = true;

  /** Tint (engine `LightColor`). */
  @property override lightColor: Color = Color.white;
  /** Brightness multiplier on the tint (engine `Light.Intensity`). */
  @property({ range: { min: 0, max: 10 } }) override intensity = 1;
  /** Color temperature in Kelvin; 6500 leaves the tint unchanged. */
  @property({ range: { min: 1000, max: 12000 } }) override temperature = 6500;
  /** Maximum distance reached by this light. */
  @property radius = 400;
  /** Quadratic falloff term (engine stores it divided by 10000). */
  @property attenuation = 1;
  /** Constant term in the attenuation denominator (engine `PointLight.ConstantAttenuation`; the engine's falloff shader has no slot for it). */
  @property({ group: "Influence" }) constantAttenuation = 0;
  /** Linear term in the attenuation denominator, raw (engine `PointLight.LinearAttenuation`). */
  @property({ group: "Influence" }) linearAttenuation = 0;
  /** Cast shadows: a shadow cube (engine `Light.Shadows`). */
  @property override shadows = true;
  /** Bias applied to shadow depth comparisons (engine `Light.ShadowBias`; projected shadows don't use it). */
  @property({ range: { min: 0, max: 1 } }) override shadowBias = 0;
  /** Shadow edge hardness, 0 softest (engine `Light.ShadowHardness`). */
  @property({ range: { min: 0, max: 1 } }) override shadowHardness = 0;

  /** Draw a compact 3-axis starburst core, plus the full attenuation radius sphere when selected. */
  protected override drawGizmos(): void {
    const selected = Gizmo.isSelected;
    Gizmo.scope(new Transform(this.worldPosition, this.worldRotation), () => {
      Gizmo.draw.color = visibleLightColor(this.lightColor, selected ? 0.95 : 0.65);
      Gizmo.draw.lineSphere(Vector3.zero, 5, 16);
      Gizmo.draw.line(new Vector3(-11, 0, 0), new Vector3(11, 0, 0));
      Gizmo.draw.line(new Vector3(0, -11, 0), new Vector3(0, 11, 0));
      Gizmo.draw.line(new Vector3(0, 0, -11), new Vector3(0, 0, 11));

      if (!selected)
        return;

      const r = Number.isFinite(this.radius) ? this.radius : 0;
      if (r <= 0)
        return;

      const coreRadius = Math.min(Math.max(8, r * 0.2), 18);
      if (coreRadius < r) {
        Gizmo.draw.color = visibleLightColor(this.lightColor, 0.72);
        Gizmo.draw.lineSphere(Vector3.zero, coreRadius, 20);
      }

      Gizmo.draw.color = visibleLightColor(this.lightColor, 0.55);
      Gizmo.draw.lineSphere(Vector3.zero, r, 36);
    });
  }
}

/** Cone light (engine `SpotLight`). Points along forward. */
@register("Sandbox.SpotLight", { title: "Spot Light", icon: "flashlight_on", category: "Light" })
export class SpotLight extends Light {
  static override executeInEditor = true;

  /** Tint (engine `LightColor`). */
  @property override lightColor: Color = Color.white;
  /** Brightness multiplier on the tint (engine `Light.Intensity`). */
  @property({ range: { min: 0, max: 10 } }) override intensity = 1;
  /** Color temperature in Kelvin; 6500 leaves the tint unchanged. */
  @property({ range: { min: 1000, max: 12000 } }) override temperature = 6500;
  /** Maximum distance reached by this light. */
  @property radius = 500;
  /** Quadratic falloff term (engine stores it divided by 10000). */
  @property attenuation = 1;
  /** Outer cone half-angle in degrees. */
  @property coneOuter = 45;
  /** Inner cone half-angle in degrees. */
  @property coneInner = 15;
  /** Cast shadows: a projected shadow map (engine `Light.Shadows`). */
  @property override shadows = true;
  /** Bias applied to shadow depth comparisons (engine `Light.ShadowBias`; projected shadows don't use it). */
  @property({ range: { min: 0, max: 1 } }) override shadowBias = 0;
  /** Shadow edge hardness, 0 softest (engine `Light.ShadowHardness`). */
  @property({ range: { min: 0, max: 1 } }) override shadowHardness = 0;

  /** Draw a compact lamp hood and forward arrow, plus inner and outer light cones when selected. */
  protected override drawGizmos(): void {
    const selected = Gizmo.isSelected;
    Gizmo.scope(new Transform(this.worldPosition, this.worldRotation), () => {
      Gizmo.draw.color = visibleLightColor(this.lightColor, selected ? 0.95 : 0.65);
      Gizmo.draw.lineCone(new Vector3(-8, 0, 0), Vector3.forward, 10, 32, 12);
      Gizmo.draw.lineCircle(new Vector3(-8, 0, 0), Vector3.forward, 2.5, 12);
      Gizmo.draw.arrow(new Vector3(2, 0, 0), new Vector3(24, 0, 0), 6, 3);

      if (!selected)
        return;

      const r = Number.isFinite(this.radius) ? this.radius : 0;
      if (r <= 0)
        return;

      const outer = Math.min(89, Math.max(0, Number.isFinite(this.coneOuter) ? this.coneOuter : 45));
      if (outer > 0) {
        Gizmo.draw.color = visibleLightColor(this.lightColor, 0.52);
        Gizmo.draw.lineCone(Vector3.zero, Vector3.forward, r, outer, 32);
      }

      const rawInner = Math.max(0, Number.isFinite(this.coneInner) ? this.coneInner : 15);
      const inner = outer > 0 ? Math.min(outer, rawInner) : Math.min(89, rawInner);
      if (inner > 0) {
        Gizmo.draw.color = visibleLightColor(this.lightColor, 0.95);
        Gizmo.draw.lineCone(Vector3.zero, Vector3.forward, r, inner, 24);
      }
    });
  }
}

/** Background sky drawn behind everything (engine `SkyBox2D`). */
@register("Sandbox.SkyBox2D", { title: "2D Skybox", icon: "wallpaper", category: "Rendering" })
export class SkyBox2D extends Component {
  static override executeInEditor = true;

  @property(Material) skyMaterial: Material | null = null;
  @property tint: Color = Color.white;
  @property skyIndirectLighting = true;

  /**
   * The sky's render-side handle (engine `SceneSkyBox`): a sky shader reads its `attributes` per sky, falling back to
   * material parameters, so one shared procedural material can wear a different look on each sky.
   */
  readonly sceneObject = new SceneObject();
}

/** Scene metadata (engine `SceneInformation`, engine/Sandbox.Engine/Scene/Components/Utility/SceneInformation.cs). */
@register("Sandbox.SceneInformation", { title: "Scene Information", icon: "info", category: "Scene" })
export class SceneInformation extends Component {
  /** The scene's title. */
  @property("string") title = "";
  /** Tags describing the scene, space-separated as the engine's TagSet serializes them. */
  @property({ kind: "string", serializedName: "SceneTags" }) sceneTags = "";
  /** The group the scene belongs to (null when unset, as the engine saves it). */
  @property("string") group: string | null = null;
  /** The scene's version (null when unset). */
  @property("string") version: string | null = null;
  /** Who made the scene (null when unset). */
  @property("string") author: string | null = null;
  /** What the scene is. */
  @property({ kind: "string", textArea: true }) description = "";
  /** What changed in this version. */
  @property({ kind: "string", textArea: true }) changes = "";
}

/** How a {@link SpriteRenderer} faces (engine `SpriteRenderer.BillboardMode`). */
export enum SpriteBillboardMode {
  /** Always face the camera. */
  Always,
  /** Face the camera around the up axis only. */
  YOnly,
  /** Same as {@link SpriteBillboardMode.None} for sprite renderers (particles use their own rotation). */
  Particle,
  /** Use the GameObject's rotation. */
  None,
}

/** Enabled model renderers per scene, for render-mesh traces (`scene.sceneWorld.trace`). */
export const modelRenderers = new SceneRegistry<ModelRenderer>();

/** Active sprite renderers per scene, for the client renderer. */
export const spriteRenderers = new SceneRegistry<SpriteRenderer>();

/** Active line renderers per scene, for the client renderer. */
export const lineRenderers = new SceneRegistry<LineRenderer>();

/**
 * Draws a 2D sprite, static or animated (engine `SpriteRenderer`, MIT): billboarding, flips, additive, alpha cutout,
 * depth feathering, camera fade, fog and lighting. Data only; the client renderer's particle pass draws it with
 * the particle sprites.
 */
@register("Sandbox.SpriteRenderer", { title: "Sprite Renderer", icon: "favorite", category: "Rendering" })
export class SpriteRenderer extends Component {
  static override executeInEditor = true;

  /** The sprite to draw. */
  @property({ kind: "value", codec: Sprite.codec }) sprite: Sprite | null = null;

  /** The animation that starts playing. */
  @property({ kind: "string", title: "Current Animation" })
  get startingAnimationName(): string {
    return this.currentAnimation?.name ?? this.sprite?.animations[0]?.name ?? "";
  }

  set startingAnimationName(value: string) {
    const index = this.sprite?.getAnimationIndex(value) ?? -1;
    if (index >= 0) {
      this.currentAnimationIndex = index;
      this.animationState.resetState();
    }
  }

  /** Animation speed; 0 pauses. */
  @property({})
  get playbackSpeed(): number {
    return this.animationState.playbackSpeed;
  }

  set playbackSpeed(value: number) {
    this.animationState.playbackSpeed = value;
  }

  /** Size in world units. */
  @property({ group: "Visuals" }) size: Vector2 = new Vector2(10, 10);

  /** Tint (HDR allowed). */
  @property({ group: "Visuals" }) color: Color = Color.white;

  /** Blended over the texture by its alpha. */
  @property({ group: "Visuals" }) overlayColor: Color = Color.white.withAlpha(0);

  /** Additive blending. */
  @property({ group: "Visuals" }) additive = false;

  /** Cast shadows. */
  @property({ group: "Visuals", title: "Cast Shadows" }) shadows = false;

  /** Drawn without blending. */
  @property({ group: "Visuals" }) opaque = false;

  /** Pixels with less alpha are discarded. */
  @property({ group: "Visuals", range: { min: 0, max: 1 } }) alphaCutoff = 0.5;

  /** Lit by the scene. */
  @property({ group: "Visuals" }) lighting = false;

  /** Softens intersections with geometry over this distance. */
  @property({ group: "Visuals" }) depthFeather = 0;

  /** Closer than this the sprite is invisible. */
  @property({ group: "Visuals", optional: true }) cameraFadeNear = 0;

  /** Further than this the sprite is opaque; zero disables the fade. */
  @property({ group: "Visuals", optional: true }) cameraFadeFar = 0;

  /** How much fog applies. */
  @property({ group: "Visuals" }) fogStrength = 1;

  /** Refract the background (not supported by the web renderer yet). */
  @property({ group: "Refraction", optional: true }) refraction = false;

  /** Normal map for refraction. */
  @property({ kind: "resource", resource: "texture", group: "Refraction", optional: true }) normalTexture: Texture | null = null;

  /** Refraction offset in pixels. */
  @property({ group: "Refraction", range: { min: 0, max: 64 }, optional: true }) refractionStrength = 8;

  /** Mirror horizontally. */
  @property({ group: "Visuals" }) flipHorizontal = false;

  /** Mirror vertically. */
  @property({ group: "Visuals" }) flipVertical = false;

  /** Texture filtering. */
  @property({ enum: FilterMode, group: "Visuals" }) textureFilter = FilterMode.Bilinear;

  /** Billboarding. */
  @property({ enum: SpriteBillboardMode, group: "Visuals" }) billboard = SpriteBillboardMode.Always;

  /** Depth sort with other sorted sprites. */
  @property({ group: "Visuals" }) isSorted = false;

  /** Render layers. */
  @property({ kind: "value", codec: RenderOptions.codec, group: "Advanced Rendering", optional: true }) renderOptions = new RenderOptions();

  /** Playback of the current animation. */
  readonly animationState = new SpriteAnimationState();

  private currentAnimationIndex = 0;
  private registeredIn: Scene | null = null;

  /** The animation playing, or null. */
  get currentAnimation(): SpriteAnimation | null {
    return this.sprite?.getAnimation(this.currentAnimationIndex) ?? null;
  }

  /** The texture of the current frame (engine `Texture`), or null. */
  get texture(): string | null {
    const animation = this.currentAnimation;
    return animation?.frames[this.animationState.currentFrameIndex]?.texture ?? null;
  }

  /** Pivot, 0-1 (the animation's origin). */
  get pivot(): Vector2 {
    return this.currentAnimation?.origin ?? new Vector2(0.5, 0.5);
  }

  /** Play the animation called `name`. */
  playAnimation(name: string): void {
    this.startingAnimationName = name;
  }

  protected override onEnabled(): void {
    const scene = this.scene;
    if (scene) {
      spriteRenderers.add(scene, this);
      this.registeredIn = scene;
    }
  }

  protected override onDisabled(): void {
    if (this.registeredIn) {
      spriteRenderers.remove(this.registeredIn, this);
      this.registeredIn = null;
    }
  }

  protected override onUpdate(): void {
    this.animationState.tryAdvanceFrame(this.currentAnimation, Time.delta);
  }

  /** Draw a wireframe rectangle matching the sprite's size and pivot when selected. */
  protected override drawGizmos(): void {
    if (!Gizmo.isSelected)
      return;

    const w = Math.abs(this.size.x);
    const h = Math.abs(this.size.y);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0)
      return;

    const p = this.pivot;
    const px = Number.isFinite(p.x) ? p.x : 0.5;
    const py = Number.isFinite(p.y) ? p.y : 0.5;
    const yMin = -(1 - px) * w;
    const yMax = px * w;
    const zMin = -(1 - py) * h;
    const zMax = py * h;

    Gizmo.draw.color = visibleLightColor(this.color, 0.9);
    Gizmo.draw.lineStrip([
      new Vector3(0, yMin, zMin),
      new Vector3(0, yMax, zMin),
      new Vector3(0, yMax, zMax),
      new Vector3(0, yMin, zMax),
    ], true);

    const cross = Math.min(w, h) * 0.12;
    if (cross > 0) {
      Gizmo.draw.line(new Vector3(0, -cross, 0), new Vector3(0, cross, 0));
      Gizmo.draw.line(new Vector3(0, 0, -cross), new Vector3(0, 0, cross));
    }
  }
}

/** Which way a line's ribbon faces (engine `SceneLineObject.FaceMode`). */
export enum LineFaceMode {
  /** Toward the camera. */
  Camera,
  /** Along the point normals. */
  Normal,
  /** A tube (drawn camera-facing by the web renderer). */
  Cylinder,
}

/** Line end caps (engine `SceneLineObject.CapStyle`). */
export enum LineCapStyle {
  /** Flat end. */
  None,
  /** A point. */
  Triangle,
  /** An arrow head. */
  Arrow,
  /** A half circle. */
  Rounded,
}

/**
 * A line through points (engine `LineRenderer`, MIT): a camera-facing or normal-aligned ribbon with a color
 * gradient and width curve along it, end caps and Kochanek-Bartels spline smoothing. Data only; the client
 * renderer's particle pass draws it. `color` and `width` also accept a Color and a number, like the engine's implicit
 * conversions.
 */
@register("Sandbox.LineRenderer", { title: "Line Renderer", icon: "show_chart", category: "Rendering" })
export class LineRenderer extends Component {
  static override executeInEditor = true;

  /** Use {@link vectorPoints} instead of {@link points}. */
  @property({ group: "Points" }) useVectorPoints = false;

  /** GameObjects the line passes through. */
  @property({ kind: "array", of: "gameobject", group: "Points" }) points: GameObject[] | null = null;

  /** World positions the line passes through. */
  @property({ kind: "array", of: "vector3", group: "Points" }) vectorPoints: Vector3[] | null = null;

  /** Ribbon orientation. */
  @property({ enum: LineFaceMode, group: "Points" }) face = LineFaceMode.Camera;

  private _color = Gradient.fromColor(Color.cyan);
  private _width = Curve.from(5);

  /** Color along the line. */
  @property({ kind: "value", codec: GradientCodec, group: "Appearance" })
  get color(): Gradient {
    return this._color;
  }

  set color(value: Gradient | Color) {
    this._color = value instanceof Color ? Gradient.fromColor(value) : value;
  }

  /** Width along the line. */
  @property({ kind: "value", codec: CurveCodec, group: "Appearance" })
  get width(): Curve {
    return this._width;
  }

  set width(value: Curve | number) {
    this._width = typeof value === "number" ? Curve.from(value) : value;
  }

  /** Texture settings (engine `TrailTextureConfig`: Material, WorldSpace, UnitsPerTexture, Scale, Offset, Scroll...). */
  @property({ kind: "json", group: "Appearance" }) texturing: Record<string, unknown> = { Material: null, WorldSpace: true, UnitsPerTexture: 10, Scale: 1, Offset: 0, Scroll: 0, FilterMode: "Anisotropic", TextureAddressMode: "Wrap", Clamp: false };

  /** Spline subdivisions per segment; 0 or 1 draws straight segments. */
  @property({ kind: "int", group: "Spline", range: { min: 1, max: 32 } }) splineInterpolation = 0;

  /** Spline tension. */
  @property({ group: "Spline", range: { min: -1, max: 1 } }) splineTension = 0;

  /** Spline continuity. */
  @property({ group: "Spline", range: { min: -1, max: 1 } }) splineContinuity = 0;

  /** Spline bias. */
  @property({ group: "Spline", range: { min: -1, max: 1 } }) splineBias = 0;

  /** Rotation-minimizing normals for normal-facing ribbons. */
  @property({ group: "Spline" }) autoCalculateNormals = true;

  /** Cap at the first point. */
  @property({ enum: LineCapStyle, group: "End Caps" }) startCap = LineCapStyle.None;

  /** Cap at the last point. */
  @property({ enum: LineCapStyle, group: "End Caps" }) endCap = LineCapStyle.None;

  /** Wireframe. */
  @property({ group: "Rendering" }) wireframe = false;

  /** Drawn without blending. */
  @property({ group: "Rendering" }) opaque = true;

  /** Additive blending. */
  @property({ group: "Rendering" }) additive = false;

  /** Cast shadows. */
  @property({ group: "Rendering" }) castShadows = true;

  /** Softens intersections with geometry over this distance. */
  @property({ group: "Rendering" }) depthFeather = 0;

  /** How much fog applies. */
  @property({ group: "Rendering", range: { min: 0, max: 1 } }) fogStrength = 1;

  /** Lit by the scene. */
  @property({ group: "Rendering" }) lighting = false;

  /** Tube segments for {@link LineFaceMode.Cylinder}. */
  @property({ kind: "int", group: "Rendering", range: { min: 3, max: 32 } }) cylinderSegments = 12;

  /** Render layers. */
  @property({ kind: "value", codec: RenderOptions.codec, group: "Advanced Rendering", optional: true }) renderOptions = new RenderOptions();

  /** Seconds of texture scroll. */
  scrollTime = 0;

  /**
   * @internal Where each point samples {@link color} and {@link width} (0 head, 1 tail), in place of its distance
   * along the line; a trail sets it from its points' ages. Null uses the distance.
   */
  _pointDeltas: number[] | null = null;

  /** @internal Multiplies {@link width}: a trail draws half its curve on each side, a line all of it. */
  _widthScale = 1;

  /**
   * @internal Blend additively without {@link additive}'s fog treatment: a trail's Lighten blend mode (engine
   * `D_BLENDMODE` 2) adds like `D_BLEND` but still fogs its colour rather than its alpha.
   */
  _additiveBlend = false;

  private registeredIn: Scene | null = null;

  protected override onEnabled(): void {
    this.scrollTime = 0;
    const scene = this.scene;
    if (scene) {
      lineRenderers.add(scene, this);
      this.registeredIn = scene;
    }
  }

  protected override onDisabled(): void {
    if (this.registeredIn) {
      lineRenderers.remove(this.registeredIn, this);
      this.registeredIn = null;
    }
  }

  protected override onUpdate(): void {
    const scroll = Number(this.texturing?.Scroll ?? 0);
    if (scroll)
      this.scrollTime += Time.delta * scroll;
  }
}

/** How a trail blends over what is behind it: the engine's `Sandbox.Rendering.BlendMode`, shared with `BlitOverlay`. */
export const TrailBlendMode = BlendMode;
/** See {@link TrailBlendMode}. */
export type TrailBlendMode = BlendMode;

/**
 * A ribbon that follows its GameObject (engine `TrailRenderer`, MIT): while {@link emitting} it drops a point every
 * {@link pointDistance} the object moves, keeps at most {@link maxPoints}, and ages each out over {@link lifeTime}
 * seconds. Drawn by the line pass as a world-space line through the points, newest first, with {@link color} and
 * {@link width} evaluated from head (0) to tail (1). Ported from the engine's TrailRenderer and SceneTrailObject.
 */
@register("Sandbox.TrailRenderer", { title: "Trail Renderer", icon: "show_chart", category: "Rendering" })
export class TrailRenderer extends LineRenderer {
  /** Most points the trail keeps. */
  @property({ kind: "int", group: "Trail" }) maxPoints = 64;

  /** Distance the object must move before a new point is added. */
  @property({ group: "Trail" }) pointDistance = 8;

  /** Seconds a point lives; 0 keeps points until pushed out by {@link maxPoints}. */
  @property({ group: "Trail" }) lifeTime = 2;

  /** Whether new points are added. */
  @property({ group: "Trail" }) emitting = true;

  /** Blending (engine `TrailRenderer.BlendMode`); Lighten draws additively. */
  @property({ enum: TrailBlendMode, group: "Rendering" }) blendMode = TrailBlendMode.Normal;

  /** Point positions, oldest first. */
  private readonly trailPositions: Vector3[] = [];

  /** Point ages, 1 when added down to 0 when gone (engine `TrailPoint.Delta`). */
  private readonly trailLife: number[] = [];

  /** The drawn points, newest first (reused, so a steady trail allocates nothing). */
  private readonly drawn: Vector3[] = [];

  /** Where each drawn point samples the colour and width, newest first (see {@link LineRenderer._pointDeltas}). */
  private readonly drawnDeltas: number[] = [];

  /** A trail is drawn without shadows unless asked (engine default), half its width curve on each side. */
  constructor() {
    super();
    this.useVectorPoints = true;
    this.castShadows = false;
    this._widthScale = 0.5;
  }

  /** Drop every point. */
  clearPoints(): void {
    this.trailPositions.length = 0;
    this.trailLife.length = 0;
    this.drawn.length = 0;
    this.drawnDeltas.length = 0;
    this.vectorPoints = this.drawn;
  }

  protected override onEnabled(): void {
    this.clearPoints();
    super.onEnabled();
  }

  protected override onUpdate(): void {
    super.onUpdate();
    this._additiveBlend = this.blendMode === TrailBlendMode.Lighten;

    const positions = this.trailPositions;
    const life = this.trailLife;
    const position = this.emitting ? this.worldPosition : null;
    if (position) {
      const last = positions.length > 0 ? positions[positions.length - 1] : null;
      if (!last || last.distance(position) >= this.pointDistance) {
        positions.push(position);
        life.push(1);
        while (positions.length > Math.max(1, this.maxPoints)) {
          positions.shift();
          life.shift();
        }
      }
    }

    if (this.lifeTime > 0) {
      const step = Time.delta / this.lifeTime;
      let write = 0;
      for (let read = 0; read < positions.length; read++) {
        const left = life[read] - step;
        if (left <= 0)
          continue;

        positions[write] = positions[read];
        life[write] = left;
        write++;
      }

      positions.length = write;
      life.length = write;
    }

    this.rebuildDrawn(position);
  }

  /**
   * Re-pin the live ribbon head after all `onUpdate` pose interpolation finishes so the trail tracks moving and
   * rotating emitters every rendered frame with zero stepping or one-frame lag.
   */
  protected override onPreRender(): void {
    this._additiveBlend = this.blendMode === TrailBlendMode.Lighten;
    if (!this.emitting)
      return;

    const position = this.worldPosition;
    if (this.trailPositions.length === 0) {
      this.trailPositions.push(position);
      this.trailLife.push(1);
    }

    this.rebuildDrawn(position);
  }

  /**
   * Populate {@link drawn} and {@link drawnDeltas} newest first from committed trail samples, optionally pinning a
   * live head vertex at `liveHead` when the emitter has moved since the last committed point.
   */
  private rebuildDrawn(liveHead: Vector3 | null): void {
    // Engine SceneTrailObject.Build: a point's place in the list, pushed toward the tail as it ages, picks its colour
    // and width, so the head stays hot and an older trail fades sooner than its length alone would.
    const positions = this.trailPositions;
    const life = this.trailLife;
    const drawn = this.drawn;
    const deltas = this.drawnDeltas;
    const count = positions.length;
    const hasLive = liveHead !== null && count > 0 && positions[count - 1].distance(liveHead) > 1e-4;
    const total = count + (hasLive ? 1 : 0);

    drawn.length = total;
    deltas.length = total;

    let offset = 0;
    if (hasLive && liveHead) {
      drawn[0] = liveHead;
      deltas[0] = 0;
      offset = 1;
    }

    for (let i = 0; i < count; i++) {
      const j = count - 1 - i;
      drawn[i + offset] = positions[j];
      deltas[i + offset] = 1 - life[j] * (j / count);
    }

    this.vectorPoints = total > 1 ? drawn : null;
    this._pointDeltas = deltas;
  }
}
