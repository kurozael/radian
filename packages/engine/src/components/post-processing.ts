import { Log } from "../core/log.ts";
import { Component } from "../core/component.ts";
import { property, register } from "../core/type-library.ts";
import { Color } from "../math/color.ts";
import { Vector2 } from "../math/vector2.ts";
import { Vector3 } from "../math/vector3.ts";
import { BBox } from "../math/bbox.ts";
import type { CurveJson } from "../math/curve.ts";
import { Material, Texture } from "../resources/assets.ts";
import { Gizmo } from "../render/gizmo.ts";
import { VolumeComponent, drawSceneVolumeGizmo } from "./volumes.ts";
import { BlendMode } from "./blend-mode.ts";
import { RenderAttributes } from "./render-attributes.ts";
import type { CameraComponent } from "./rendering.ts";

/**
 * The post-processing components, ported from the engine `engine/Sandbox.Engine/Scene/Components/PostProcessing` (MIT).
 * They are data only: the client renderer's post pipeline (`render/post`) turns each type into GPU passes, gathering
 * the camera's own effects and those of every {@link PostProcessVolume} it is inside, weighted like the engine `GetWeighted`.
 */

/** Where a post process pass runs in the frame (engine `Sandbox.Rendering.Stage`). */
export enum RenderStage {
  AfterDepthPrepass = 1000,
  AfterOpaque = 2000,
  AfterSkybox = 3000,
  AfterTransparent = 4000,
  AfterViewmodel = 5000,
  EarlyUI = 5500,
  BeforePostProcess = 6000,
  Tonemapping = 6500,
  AfterPostProcess = 7000,
  UI = 7500,
  AfterUI = 8000,
}

/** How {@link BasePostProcess.blit} draws a material over the screen (engine `BasePostProcess.BlitMode`). */
export class BlitMode {
  /** The material to draw; its shader must be a post process shader. */
  material: Material | null = null;

  /** Used instead of the effect's own attributes when set. */
  attributes: RenderAttributes | null = null;

  /** Where to place the blit in the frame. */
  renderStage = RenderStage.AfterPostProcess;

  /** Order within the stage; lower draws first. */
  order = 0;

  /** Copy the frame to the "ColorBuffer" texture first, so the shader can read the scene. */
  wantsBackbuffer = false;

  /** Mip the backbuffer copy (engine `WantsBackbufferMips`). Not supported yet: the copy has one mip. */
  wantsBackbufferMips = false;

  /** A blit that draws the material over the frame. */
  static simple(material: Material | null, stage: RenderStage, order = 0): BlitMode {
    const mode = new BlitMode();
    mode.material = material;
    mode.renderStage = stage;
    mode.order = order;
    return mode;
  }

  /** A blit that copies the frame to "ColorBuffer" first. */
  static withBackbuffer(material: Material | null, stage: RenderStage, order = 0, mip = false): BlitMode {
    const mode = BlitMode.simple(material, stage, order);
    mode.wantsBackbuffer = true;
    mode.wantsBackbufferMips = mip;
    return mode;
  }
}

/** A blit scheduled by {@link BasePostProcess.blit}, with its attribute values as they were when it was scheduled. */
export interface PostProcessBlit {
  /** The blit. */
  mode: BlitMode;
  /** The attributes the material reads. */
  attributes: RenderAttributes;
  /** Name for GPU debugging. */
  debugName: string;
}

/** What {@link BasePostProcess.render} runs against for one camera (engine `PostProcessContext`). */
export interface PostProcessContext {
  /** The camera being post processed, when the view has one. */
  camera: CameraComponent | null;
  /** The camera's weighted instances of this effect type, the first of which is building. */
  components: ReadonlyArray<{ effect: BasePostProcess; weight: number }>;
  /** Blits scheduled so far; {@link BasePostProcess.blit} appends to it. */
  blits: PostProcessBlit[];
}

/**
 * Base class for every post process effect (engine `BasePostProcess`). The built-in effects are drawn by the client
 * renderer's post pipeline; any other effect overrides {@link render} and schedules material blits, as in the engine:
 *
 * ```ts
 * override render(): void {
 *   this.attributes.set("amount", this.amount);
 *   this.blit(BlitMode.withBackbuffer(material, RenderStage.AfterPostProcess, 50), "My Effect");
 * }
 * ```
 */
@register("Sandbox.BasePostProcess", { hidden: true })
export abstract class BasePostProcess extends Component {
  static override executeInEditor = true;

  /** The default attributes for this effect, used by {@link blit}. Cleared before every {@link render}. */
  protected readonly attributes = new RenderAttributes();

  /** The build in progress, only set during {@link render}. */
  private currentContext: PostProcessContext | null = null;

  /** The build in progress; throws outside {@link render}. */
  protected get context(): PostProcessContext {
    if (!this.currentContext)
      throw new Error("Should only be called during build");

    return this.currentContext;
  }

  /** The camera this effect is being applied to. Only valid during {@link render}. */
  protected get camera(): CameraComponent | null {
    return this.context.camera;
  }

  /** Effects whose {@link render} threw, so the error is logged once rather than every frame. */
  private static readonly failed = new WeakSet<Function>();

  /**
   * Run {@link render} for one camera, collecting its blits into `context` (engine `Build`). An effect that throws
   * is skipped for that frame (logged once per effect type) rather than taking the whole camera's frame down.
   */
  build(context: PostProcessContext): void {
    const previous = this.currentContext;
    this.currentContext = context;
    try {
      this.attributes.clear();
      this.render();
    } catch (error) {
      if (!BasePostProcess.failed.has(this.constructor)) {
        BasePostProcess.failed.add(this.constructor);
        Log.error(`${this.constructor.name}.render failed`, error);
      }
    } finally {
      this.currentContext = previous;
    }
  }

  /**
   * Schedule this frame's passes for the camera (engine `Render`). Called once per camera on the first instance of
   * each effect type. The built-in effects leave this empty: the renderer draws them.
   */
  render(): void {}

  /** Draw a material over the screen with the effect's attributes (engine `Blit`). */
  protected blit(mode: BlitMode, debugName: string): void {
    if (!mode.material)
      return;

    const attributes = new RenderAttributes();
    for (const [name, value] of (mode.attributes ?? this.attributes).entries())
      attributes.set(name, value);

    this.context.blits.push({ mode, attributes, debugName });
  }

  /** Draw a material over the screen without reading the frame (engine `BlitSimple`). */
  protected blitSimple(material: Material | null, stage: RenderStage, order: number, debugName: string): void {
    this.blit(BlitMode.simple(material, stage, order), debugName);
  }
}

/** How bloom composites over the scene (engine `SceneCamera.BloomAccessor.BloomMode`). */
export enum BloomMode {
  Additive,
  Screen,
  Blur,
}

/**
 * Glow around bright pixels (engine `Bloom`, shaders `postprocess_bloom_cs` / `postprocess_bloom`). The obsolete
 * `Gamma` and `Filter` keys older files carry are left to `extraJson`, so files with and without them round-trip.
 */
@register("Sandbox.Bloom", { title: "Bloom", icon: "exposure", category: "Post Processing" })
export class Bloom extends BasePostProcess {
  /** How the bloom is combined with the scene. */
  @property({ enum: BloomMode }) mode: BloomMode = BloomMode.Additive;

  /** Bloom brightness. */
  @property({ range: { min: 0, max: 10 } }) strength = 1;

  /** Exposed luminance above which pixels bloom (soft knee). */
  @property({ range: { min: 0, max: 2 } }) threshold = 1;

  /** Bloom color multiplier. */
  @property tint: Color = Color.white;

  /** Legacy filter mode preserved on save without cluttering the inspector. */
  @property({ kind: "string", hide: true, optional: true }) filter: string | null = null;

  /** Legacy gamma value preserved on save without cluttering the inspector. */
  @property({ kind: "number", hide: true, optional: true }) gamma: number | null = null;
}

/** Tonemapping curve (engine `Tonemapping.TonemappingMode`). */
export enum TonemappingMode {
  HableFilmic = 1,
  ACES,
  ReinhardJodie,
  Linear,
  AgX,
}

/** How Hable filmic treats exposure (engine `Tonemapping.ExposureColorSpaceEnum`). */
export enum ExposureColorSpace {
  RGB,
  Luminance,
}

/** Exposure and the HDR to display curve (engine `Tonemapping`, shader `tonemapping/tonemapping.shader`). */
@register("Sandbox.Tonemapping", { title: "Tone Mapping", icon: "exposure", category: "Post Processing" })
export class Tonemapping extends BasePostProcess {
  /** Which tonemapping algorithm to use. */
  @property({ enum: TonemappingMode }) mode: TonemappingMode = TonemappingMode.HableFilmic;

  /** Hable filmic only: tonemap RGB directly, or remap through luminance. */
  @property({ enum: ExposureColorSpace }) exposureMethod: ExposureColorSpace = ExposureColorSpace.RGB;

  /** Adapt exposure to scene brightness. Off means a fixed exposure of 1. */
  @property({ group: "Auto Exposure" }) autoExposureEnabled = true;

  /** Lowest exposure scale auto exposure may pick. */
  @property({ group: "Auto Exposure", range: { min: 0, max: 3 } }) minimumExposure = 1;

  /** Highest exposure scale auto exposure may pick. */
  @property({ group: "Auto Exposure", range: { min: 0, max: 5 } }) maximumExposure = 3;

  /** Stops added to the auto exposure result. */
  @property({ group: "Auto Exposure", range: { min: -5, max: 5 } }) exposureCompensation = 0;

  /** Adaptation speed. */
  @property({ group: "Auto Exposure", range: { min: 1, max: 10 } }) rate = 1;
}

/** Edge-aware sharpening after tonemapping (engine `Sharpen`, shader `pp_sharpen`). */
@register("Sandbox.Sharpen", { title: "Sharpen", icon: "deblur", category: "Post Processing" })
export class Sharpen extends BasePostProcess {
  /** Sharpening strength. */
  @property({ range: { min: 0, max: 5 } }) scale = 2;

  /** Sample distance in pixels. */
  @property({ range: { min: 0, max: 5 } }) texelSize = 1;
}

/** Which grading ColorGrading applies (engine `ColorGrading.GradingType`). */
export enum GradingType {
  None,
  TemperatureControl,
  LUT,
}

/** Which per-channel curves ColorGrading applies (engine `ColorGrading.ColorSpaceEnum`). */
export enum ColorGradingColorSpace {
  None,
  RGB,
  HSV,
}

/** the engine's default per-channel grading curve: (0, 0.5) to (1, 1). A fresh array per call. */
function defaultGradingCurve(): CurveJson {
  return [
    { x: 0, y: 0.5, in: 0, out: 0, mode: "Mirrored" },
    { x: 1, y: 1, in: 0, out: 0, mode: "Mirrored" },
  ];
}

/** Temperature, lookup table and per-channel curve grading (engine `ColorGrading`, shader `ColorGrading.shader`). */
@register("Sandbox.ColorGrading", { title: "Color Grading", icon: "center_focus_strong", category: "Post Processing" })
export class ColorGrading extends BasePostProcess {
  /** Grading method. */
  @property({ enum: GradingType, group: "Grading" }) gradingMethod: GradingType = GradingType.None;

  /** White balance temperature in Kelvin. */
  @property({ group: "Grading", range: { min: 1000, max: 40000 } }) colorTempK = 6500;

  /** How much of the graded color to use. */
  @property({ group: "Grading", range: { min: 0, max: 1 } }) blendFactor = 1;

  /** A 256x16 lookup texture (16 slices of blue). */
  @property({ kind: "resource", resource: "texture", group: "Grading" }) lookupTexture: Texture | null = null;

  /** Per-channel curve space. */
  @property({ enum: ColorGradingColorSpace, group: "Per Channel" }) colorSpace: ColorGradingColorSpace = ColorGradingColorSpace.None;

  /** Red channel curve (first 4 frames are used). */
  @property({ kind: "json", group: "Per Channel" }) redCurve: CurveJson = defaultGradingCurve();

  /** Green channel curve. */
  @property({ kind: "json", group: "Per Channel" }) greenCurve: CurveJson = defaultGradingCurve();

  /** Blue channel curve. */
  @property({ kind: "json", group: "Per Channel" }) blueCurve: CurveJson = defaultGradingCurve();

  /** Hue curve. */
  @property({ kind: "json", group: "Per Channel" }) hueCurve: CurveJson = defaultGradingCurve();

  /** Saturation curve. */
  @property({ kind: "json", group: "Per Channel" }) saturationCurve: CurveJson = defaultGradingCurve();

  /** Value curve. */
  @property({ kind: "json", group: "Per Channel" }) valueCurve: CurveJson = defaultGradingCurve();
}

/** Darkened or colored screen edges (engine `Vignette`, shader `pp_vignette`). */
@register("Sandbox.Vignette", { title: "Vignette", icon: "vignette", category: "Post Processing" })
export class Vignette extends BasePostProcess {
  /** Border color; alpha scales the effect. */
  @property color: Color = Color.black;

  /** Strength, 0-1. */
  @property({ range: { min: 0, max: 1 } }) intensity = 1;

  /** Falloff softness. */
  @property({ range: { min: 0, max: 1 } }) smoothness = 1;

  /** How circular the vignette is. */
  @property({ range: { min: 0, max: 1 } }) roundness = 1;

  /** Center in UV space. */
  @property center: Vector2 = new Vector2(0.5, 0.5);
}

/** Per-channel radial color fringing (engine `ChromaticAberration`, shader `pp_chromaticaberration`). */
@register("Sandbox.ChromaticAberration", { title: "Chromatic Aberration", icon: "zoom_out_map", category: "Post Processing" })
export class ChromaticAberration extends BasePostProcess {
  /** Effect strength. */
  @property({ range: { min: 0, max: 1 } }) scale = 0.33;

  /** Offset per channel (x red, y green, z blue), in thousandths of the screen. */
  @property offset: Vector3 = new Vector3(6, 2, 4);
}

/** Animated grain (engine `FilmGrain`, shader `pp_filmgrain`). */
@register("Sandbox.FilmGrain", { title: "Film Grain", icon: "grain", category: "Post Processing" })
export class FilmGrain extends BasePostProcess {
  /** Grain strength. */
  @property({ range: { min: 0, max: 1 } }) intensity = 0.1;

  /** How much brighter areas suppress grain. */
  @property({ range: { min: 0, max: 1 } }) response = 0.5;
}

/** Full screen blur (engine `Blur`, shader `pp_blur`). */
@register("Sandbox.Blur", { title: "Blur", icon: "lens_blur", category: "Post Processing" })
export class Blur extends BasePostProcess {
  /** Blur amount. */
  @property({ range: { min: 0, max: 1 } }) size = 1;
}

/** Blocky low resolution look (engine `Pixelate`, shader `pp_pixelate`). */
@register("Sandbox.Pixelate", { title: "Pixelate", icon: "apps", category: "Post Processing" })
export class Pixelate extends BasePostProcess {
  /** Pixel size; higher is blockier. */
  @property({ range: { min: 0, max: 1 } }) scale = 0.25;
}

/** Saturation, hue, brightness and contrast (engine `ColorAdjustments`, shader `pp_color`). */
@register("Sandbox.ColorAdjustments", { title: "Color Adjustments", icon: "palette", category: "Post Processing" })
export class ColorAdjustments extends BasePostProcess {
  /** Mix between the original and adjusted image. */
  @property({ range: { min: 0, max: 1 } }) blend = 1;

  /** Saturation multiplier. */
  @property({ range: { min: 0, max: 2 } }) saturation = 1;

  /** Hue rotation in degrees. */
  @property({ range: { min: 0, max: 360 } }) hueRotate = 0;

  /** Brightness multiplier. */
  @property({ range: { min: 0, max: 2 } }) brightness = 1;

  /** Contrast multiplier. */
  @property({ range: { min: 0, max: 2 } }) contrast = 1;
}

/** Hexagonal bokeh depth of field (engine `DepthOfField`, shaders `postprocess_standard_dof_cs` / `postprocess_standard_dof`). */
@register("Sandbox.DepthOfField", { title: "Depth Of Field", icon: "center_focus_strong", category: "Post Processing" })
export class DepthOfField extends BasePostProcess {
  /** Out-of-focus blur radius, relative to a 1080p screen height. */
  @property({ group: "Focus", range: { min: 0, max: 100 } }) blurSize = 30;

  /** Distance from the camera that is in focus. */
  @property({ group: "Focus", range: { min: 1, max: 16000 } }) focalDistance = 200;

  /** Distance from the focal plane to full blur. */
  @property({ group: "Focus", range: { min: 1, max: 15000 } }) focusRange = 15000;

  /** Blur what is in front of the focal plane. */
  @property({ group: "Properties" }) frontBlur = false;

  /** Blur what is behind the focal plane. */
  @property({ group: "Properties" }) backBlur = true;

  /** Show the circle of confusion instead of the composite. */
  @property({ group: "Properties" }) debugView = false;
}

/** Camera motion blur from depth reprojection (engine `MotionBlur`, shader `postprocess_standard_p1`). */
@register("Sandbox.MotionBlur", { title: "Motion Blur", icon: "animation", category: "Post Processing" })
export class MotionBlur extends BasePostProcess {
  /** Effect scale; any value above zero enables it. */
  @property({ range: { min: 0, max: 1 } }) scale = 0.05;
}

export { BlendMode } from "./blend-mode.ts";

/** Draws a material's color texture over the screen (engine `BlitOverlay`, shader `pp_blitoverlay`). */
@register("Sandbox.BlitOverlay", { title: "Blit Overlay", icon: "grain", category: "Post Processing" })
export class BlitOverlay extends BasePostProcess {
  /** Overlay opacity. */
  @property({ range: { min: 0, max: 1 } }) blend = 0.1;

  /** Blend mode. */
  @property({ enum: BlendMode }) blendMode: BlendMode = BlendMode.Normal;

  /** Material whose color texture is drawn. */
  @property(Material) material: Material | null = null;

  /** Order within the after-post-process stage. */
  @property("int") order = 0;
}

/**
 * A region that applies the post process effects on its GameObject (and children) to cameras inside it
 * (engine `PostProcessVolume`). Volumes blend over the camera's own effects in ascending {@link priority}.
 */
/**
 * Screen-space reflections are part of the renderer: every camera renders them, and the renderer's settings choose
 * their quality or turn them off (`Renderer.settings.screenSpaceReflectionQuality`). This component does nothing; it
 * remains so scenes that have it still load (engine `ScreenSpaceReflections`, obsolete since SSR moved into
 * `ScreenSpaceReflectionsPass`).
 */
@register("Sandbox.ScreenSpaceReflections", { title: "Screen-Space Reflections", icon: "local_mall", category: "Post Processing", hidden: true })
export class ScreenSpaceReflections extends Component {
  static override executeInEditor = true;

  /** The roughness the renderer stops tracing reflections at. */
  get roughnessCutoff(): number {
    return 0.5;
  }
}

@register("Sandbox.PostProcessVolume", { title: "Post Process Volume", icon: "contrast", category: "Post Processing" })
export class PostProcessVolume extends VolumeComponent {
  static override executeInEditor = true;

  /** Higher priority volumes blend over lower ones. */
  @property("int") priority = 0;

  /** Overall weight, for fading in and out. */
  @property({ range: { min: 0, max: 1 } }) blendWeight = 1;

  /** Distance inside the edge over which the weight ramps up. 0 is a hard edge. */
  @property({ range: { min: 0, max: 500 } }) blendDistance = 50;

  /** Preview the effects in the editor when selected or when the editor camera is inside. */
  @property editorPreview = true;

  /** Weight at a position inside the volume (engine `PostProcessVolume.GetWeight`). */
  getWeight(position: Vector3): number {
    if (this.isInfinite || this.blendDistance <= 0)
      return this.blendWeight;

    const distance = this.getEdgeDistance(position);
    return (distance / this.blendDistance) * this.blendWeight;
  }

  /** Draw the post-process volume bounds when finite (crisp lavender-violet when selected). */
  protected override drawGizmos(): void {
    const vol = this.volume;
    if (vol.isInfinite)
      return;

    const color = Gizmo.isSelected ? new Color(0.82, 0.52, 1, 0.92) : new Color(0.82, 0.52, 1, 0.24);
    drawSceneVolumeGizmo(vol, color);
  }
}

/** Engine JSON form of a BBox. */
interface BBoxJson {
  /** Minimum corner. */
  Mins?: string;
  /** Maximum corner. */
  Maxs?: string;
}

/** Parse a local fog {@link BBox} from either a {@link BBox} instance or `{ Mins, Maxs }` JSON, returning null if invalid or empty. */
function resolveFogBounds(raw: BBox | BBoxJson | null | undefined): BBox | null {
  if (!raw)
    return null;

  let box: BBox;
  if (raw instanceof BBox) {
    box = raw;
  } else if (typeof raw === "object") {
    const mins = typeof raw.Mins === "string" ? Vector3.parse(raw.Mins) : Vector3.zero;
    const maxs = typeof raw.Maxs === "string" ? Vector3.parse(raw.Maxs) : Vector3.zero;
    box = new BBox(mins, maxs);
  } else {
    return null;
  }

  const a = box.mins;
  const b = box.maxs;
  if (
    !Number.isFinite(a.x) || !Number.isFinite(a.y) || !Number.isFinite(a.z)
    || !Number.isFinite(b.x) || !Number.isFinite(b.y) || !Number.isFinite(b.z)
  ) {
    return null;
  }

  const size = box.size;
  if (Math.abs(size.x) <= 1e-4 && Math.abs(size.y) <= 1e-4 && Math.abs(size.z) <= 1e-4)
    return null;

  return box;
}

/**
 * A box of volumetric fog (engine `VolumetricFogVolume`). Scenes with one get froxel volumetric fog, lit by the sun
 * and ambient light; see `render/post/volumetric-fog.ts` for how the compiled-only engine shader is approximated.
 */
@register("Sandbox.VolumetricFogVolume", { title: "Volumetric Fog Volume", icon: "visibility", category: "Rendering" })
export class VolumetricFogVolume extends Component {
  static override executeInEditor = true;

  /** Fog box in local space. */
  bounds: BBox = BBox.fromPositionAndSize(Vector3.zero, 300);

  /** {@link bounds} in the engine's serialized `{ Mins, Maxs }` form. */
  @property({ kind: "json", serializedName: "Bounds", title: "Bounds" })
  get boundsJson(): BBoxJson {
    return { Mins: this.bounds.mins.toString(), Maxs: this.bounds.maxs.toString() };
  }

  /** Set {@link bounds} from the engine JSON. */
  set boundsJson(json: BBoxJson | null) {
    this.bounds = new BBox(Vector3.parse(json?.Mins ?? "-150,-150,-150"), Vector3.parse(json?.Maxs ?? "150,150,150"));
  }

  /** Fog density. */
  @property({ range: { min: 0, max: 1 } }) strength = 1;

  /** Density falloff towards the box edges: 0 is a hard edge, 1 a linear ramp from the center. */
  @property({ range: { min: 0, max: 1 } }) falloffExponent = 1;

  /** Fog albedo. */
  @property color: Color = Color.white;

  /** Draw the fog bounding box in local space (subtle unselected, crisp fog-cyan with center crosshair when selected). */
  protected override drawGizmos(): void {
    const box = resolveFogBounds(this.bounds as BBox | BBoxJson | null | undefined);
    if (!box)
      return;

    const selected = Gizmo.isSelected;
    const base = new Color(
      Math.min(1, Math.max(0, Number.isFinite(this.color.r) ? this.color.r : 1)),
      Math.min(1, Math.max(0, Number.isFinite(this.color.g) ? this.color.g : 1)),
      Math.min(1, Math.max(0, Number.isFinite(this.color.b) ? this.color.b : 1)),
      1,
    );
    const accent = new Color(0.42, 0.88, 0.98, 1);
    Gizmo.draw.color = Color.lerp(base, accent, selected ? 0.35 : 0.45).withAlpha(selected ? 0.92 : 0.28);
    Gizmo.draw.lineBBox(box);

    if (selected) {
      const size = box.size;
      const minAxis = Math.min(Math.abs(size.x), Math.abs(size.y), Math.abs(size.z));
      const arm = Math.min(18, Math.max(4, minAxis * 0.1));
      const c = box.center;
      Gizmo.draw.color = new Color(1, 0.82, 0.38, 0.9);
      Gizmo.draw.line(c.add(new Vector3(-arm, 0, 0)), c.add(new Vector3(arm, 0, 0)));
      Gizmo.draw.line(c.add(new Vector3(0, -arm, 0)), c.add(new Vector3(0, arm, 0)));
      Gizmo.draw.line(c.add(new Vector3(0, 0, -arm)), c.add(new Vector3(0, 0, arm)));
    }
  }
}
