import { Log } from "../../core/log.ts";
import { Scene } from "../../core/scene.ts";
import { ModelRenderer } from "../../components/rendering.ts";
import { RealTime, Time } from "../../core/time.ts";
import { SceneFile } from "../../resources/assets.ts";
import { loadSceneJson } from "../../serialization/serializer.ts";
import { detectMobileProfile } from "../../render/device-profile.ts";
import { Renderer } from "../../render/renderer.ts";
import { Panel, PanelLibrary } from "../panel.ts";
import { UISystem } from "../ui-system.ts";
import { RenderTexture } from "../render-texture.ts";

/** A canvas with the renderer drawing into it, reused across ScenePanels. */
interface RenderSurface {
  /** The canvas, moved into whichever panel uses it. */
  readonly canvas: HTMLCanvasElement;
  /** The secondary renderer bound to the canvas, once created. */
  renderer: Renderer | null;
  /** Whether the renderer is being created. */
  pending: boolean;
}

/** Surfaces released by deleted ScenePanels, ready for the next one (renderer creation compiles pipelines). */
const surfacePool: RenderSurface[] = [];

/** Panels waiting to render this frame (engine `ScenePanel._pendingRenders`). */
const pendingRenders: ScenePanel[] = [];

/** Unsubscribes the render pass from the UI frame once no ScenePanel exists. */
let stopRenderPass: (() => void) | null = null;

/** Live ScenePanels, to stop the render pass when the last goes. */
let liveCount = 0;

/**
 * A panel that renders a Scene (engine `ScenePanel`, `<scene>` in markup). The panel owns a private
 * {@link renderScene} (or renders one you assign) and draws it from that scene's main camera into a canvas filling
 * the panel, at the panel's on-screen resolution. The canvas uses a secondary renderer on the game renderer's GPU
 * device (shared textures and meshes, own targets and lighting), so the browser composites it with the rest of the
 * UI: clipping, opacity, transforms and stacking all behave like any panel. A camera background colour with alpha
 * below one (Vast's previews use `Color.Transparent`) leaves the canvas transparent where nothing drew, unless the
 * scene has a SkyBox2D, so the panel's own background shows through as in the engine. {@link snapshot} copies a frame into
 * a {@link RenderTexture} for use as a background image.
 *
 * Cost: each render is a full forward render of the panel's scene at its size (shadows, screen-space effects and
 * post-processing included). Renders happen every frame unless {@link renderOnce} is set, then only after
 * {@link renderNextFrame} or a size change, which is how Vast caps previews (RateLimitedScenePanel).
 */
export class ScenePanel extends Panel {
  /** Element name for scene panels created in code. */
  static readonly elementTag: string = "scene";

  /** Render only when asked ({@link renderNextFrame}) or resized, instead of every frame (engine `RenderOnce`). */
  renderOnce = false;

  /** The scene being rendered. */
  private sceneValue: Scene | null;

  /** Whether this panel created (and so destroys) the scene. */
  private ownsScene: boolean;

  /** A scene file is still loading into the private scene, which stays hidden until it has (see {@link renderScene}). */
  private sceneLoading = false;

  /** The canvas and renderer, once rendering started. */
  private surface: RenderSurface | null = null;

  /** A render was requested for the next frame. */
  private shouldRenderNextFrame = true;

  /** Whether this panel is in the pending list. */
  private queued = false;

  /** Render target size (device pixels) of the last render. */
  private renderedWidth = 0;

  /** Render target height of the last render. */
  private renderedHeight = 0;

  /** Target size wanted by the last tick. */
  private readonly wanted = { width: 0, height: 0 };

  /** Timestamp (ms) of the last size change, to debounce rapid window drag resizing. */
  private lastResizeAt = -Infinity;

  /**
   * A scene panel with an empty private scene, or one loaded from `sceneFile`. As in the engine, the private scene gets
   * every registered GameObjectSystem (a `new Scene()` always creates them) but is not a system scene
   * (`WantsSystemScene = false`), which is what gameplay systems check before driving the shared world.
   */
  constructor(sceneFile?: string) {
    super();
    this.element.classList.add("vast-scene-panel");
    this.sceneValue = new Scene({ activate: false, wantsSystemScene: false });
    this.ownsScene = true;
    liveCount++;
    stopRenderPass ??= UISystem.afterTick(renderPending);
    if (sceneFile)
      this.loadScene(sceneFile);
  }

  /**
   * The scene this panel renders (engine `RenderScene`). Assigning one you own means you destroy it. A panel created
   * from a scene file reports null until the file has loaded into it: engine loads it in the constructor, while the
   * browser fetches it, and code written for the engine (`RenderScene.IsValid()` before using it) then waits instead of
   * building into a scene the load is about to replace.
   */
  get renderScene(): Scene | null {
    return this.sceneLoading ? null : this.sceneValue;
  }

  set renderScene(value: Scene | null) {
    if (value === this.sceneValue)
      return;

    if (this.ownsScene && this.sceneValue)
      this.sceneValue.destroyImmediate();

    this.sceneValue = value;
    this.ownsScene = false;
    this.sceneLoading = false;
  }

  /** The canvas the scene draws into (the engine's `RenderTexture` equivalent), once rendering started. */
  get canvas(): HTMLCanvasElement | null {
    return this.surface?.canvas ?? null;
  }

  /** Render again next frame; with {@link renderOnce} this is how a new frame is requested (engine `RenderNextFrame`). */
  renderNextFrame(): void {
    this.shouldRenderNextFrame = true;
  }

  /**
   * Render the scene now and copy the frame into `target` (a new texture the size of the panel's render when
   * omitted), for showing it elsewhere as an image. Null while the panel has no size or its renderer is still being
   * created.
   */
  snapshot(target?: RenderTexture): RenderTexture | null {
    if (this.wanted.width <= 0 || this.wanted.height <= 0)
      return null;

    this._renderNow();
    const surface = this.surface;
    if (!surface?.renderer || this.renderedWidth <= 0)
      return null;

    const texture = target ?? new RenderTexture("scene-panel-snapshot", this.renderedWidth, this.renderedHeight);
    texture.copyFrom(surface.canvas);
    return texture;
  }

  /** Load a scene file into the private scene: at once when the file is already cached, else once it arrives. */
  private loadScene(path: string): void {
    const resource = SceneFile.load(path);
    if (resource.isLoaded) {
      this.applySceneFile(resource, path);
      return;
    }

    this.sceneLoading = true;
    void resource.ready.then((file) => this.applySceneFile(file, path));
  }

  /**
   * Put a loaded scene file into the private scene and show the scene. When its models still have to stream in, the
   * scene stays hidden until they have, so their bounds are known the moment code first sees the scene, as after
   * the engine's synchronous load.
   */
  private applySceneFile(file: SceneFile, path: string): void {
    const scene = this.sceneValue;
    if (!scene || !this.isValid || !this.ownsScene) {
      this.sceneLoading = false;
      return;
    }

    if (!file.isLoaded || !file.json) {
      this.sceneLoading = false;
      Log.warning(`ScenePanel: scene ${path} could not be loaded`);
      return;
    }

    loadSceneJson(scene, file.json);
    const finished = scene.finishLoading().catch((error) => Log.error(`ScenePanel: scene ${path} failed to finish loading`, error));
    const models: Promise<unknown>[] = [];
    for (const renderer of scene.getAllComponents(ModelRenderer)) {
      const model = renderer.model;
      if (model && !model.isLoaded && model.isValid)
        models.push(model.ready);
    }

    if (models.length === 0) {
      this.sceneLoading = false;
      return;
    }

    this.sceneLoading = true;
    void Promise.all([finished, ...models]).finally(() => {
      if (this.sceneValue === scene)
        this.sceneLoading = false;
    });
  }

  /** Simulate the scene and queue a render when one is due (engine `ScenePanel.Tick`). */
  override tick(): void {
    super.tick();
    const scene = this.renderScene;
    if (!scene)
      return;

    // Wait for the GPU queue to catch up before ticking and queuing another frame so uncapped desktop loops
    // (`--disable-frame-rate-limit`) cannot flood Dawn's IPC buffer while initial pipelines compile.
    if (this.surface?.renderer?.isGpuBusy) {
      if (this.renderOnce)
        this.shouldRenderNextFrame = true;
      return;
    }

    // A panel scene's tick must not leave its clock in the globals the game scene uses.
    const now = Time.now;
    const delta = Time.delta;
    const fixedDelta = Time.fixedDelta;
    scene.tick(RealTime.delta);
    Time.now = now;
    Time.delta = delta;
    Time.fixedDelta = fixedDelta;

    const inner = this.box.rectInner;
    if (inner.width <= 0 || inner.height <= 0)
      return;

    const maxRatio = Renderer.main?.maxPixelRatio ?? 2;
    const renderScale = Renderer.main?.renderScale ?? 1;
    const ratio = Math.min(globalThis.devicePixelRatio || 1, maxRatio) * renderScale;
    const limit = Renderer.main?.maxTextureDimension ?? 8192;
    const width = Math.min(limit, Math.max(1, Math.round(inner.width * ratio)));
    const height = Math.min(limit, Math.max(1, Math.round(inner.height * ratio)));

    const resized = width !== this.renderedWidth || height !== this.renderedHeight;
    const tickNow = performance.now();
    if (resized && this.renderedWidth > 0 && tickNow - this.lastResizeAt < 120) {
      // Keep rendering at the previous size while dragging the window edge; snap once the resize pauses.
      this.wanted.width = this.renderedWidth;
      this.wanted.height = this.renderedHeight;
    } else {
      if (resized)
        this.lastResizeAt = tickNow;
      this.wanted.width = width;
      this.wanted.height = height;
    }

    if (!this.renderOnce || this.shouldRenderNextFrame || (this.wanted.width !== this.renderedWidth || this.wanted.height !== this.renderedHeight) || !this.surface?.renderer) {
      this.shouldRenderNextFrame = false;
      if (!this.queued) {
        this.queued = true;
        pendingRenders.push(this);
      }
    }
  }

  /** @internal Draw the scene now. */
  _renderNow(): void {
    this.queued = false;
    const scene = this.renderScene;
    if (!scene || !this.isValid)
      return;

    const surface = this.ensureSurface();
    const renderer = surface?.renderer;
    if (!surface || !renderer || renderer.isGpuBusy) {
      // Not ready yet or GPU still finishing prior frames: try again next frame.
      this.shouldRenderNextFrame = true;
      return;
    }

    renderer.targetSize = this.wanted;
    try {
      renderer.render(scene);
      this.renderedWidth = this.wanted.width;
      this.renderedHeight = this.wanted.height;
    } catch (error) {
      Log.error("ScenePanel render failed", error);
    }
  }

  /** The canvas and renderer, creating or reusing them; null while the renderer is still being created. */
  private ensureSurface(): RenderSurface | null {
    if (!this.surface) {
      const pooled = surfacePool.pop();
      this.surface = pooled ?? { canvas: createCanvas(), renderer: null, pending: false };
      this.element.insertBefore(this.surface.canvas, this.element.firstChild);
    }

    const surface = this.surface;
    if (!surface.renderer && !surface.pending) {
      const main = Renderer.main;
      if (!main)
        return null;

      surface.pending = true;
      Renderer.createSecondary(main, surface.canvas)
        .then((renderer) => {
          surface.renderer = renderer;
        })
        .catch((error) => Log.error("ScenePanel renderer failed", error))
        .finally(() => {
          surface.pending = false;
        });
    }

    return surface;
  }

  /** Release the canvas to the pool and destroy an owned scene (engine `ReleaseRenderResources`). */
  private release(): void {
    const mobile = detectMobileProfile();
    if (this.surface) {
      this.surface.renderer?.releaseTransientCaches();
      this.surface.canvas.remove();
      // Keep at most 1 idle pooled surface on mobile/iOS so secondary canvases and pipelines never accumulate.
      const maxPool = mobile.isMobile ? 1 : 4;
      if (surfacePool.length < maxPool) {
        surfacePool.push(this.surface);
      } else {
        this.surface.renderer?.lighting.dispose();
        this.surface.renderer = null;
      }
      this.surface = null;
    }

    if (this.ownsScene && this.sceneValue)
      this.sceneValue.destroyImmediate();

    this.sceneValue = null;

    // Immediately reclaim textures that were only resident for the torn-down ScenePanel (e.g. BattleScenePanel)
    // before the next scene (e.g. StationHangarScenePanel / Haven) streams in on memory-constrained mobile/iOS.
    if (mobile.isMobile) {
      const main = Renderer.main;
      if (main) {
        const capMb = main.settings.textureVramBudgetMb;
        main.textures.evictIdle(capMb > 0 ? capMb * 1024 * 1024 : 96 * 1024 * 1024, 0);
      }
    }
  }

  /** Release before deleting. */
  override delete(immediate = false): void {
    if (immediate || !this.isDeleting)
      this.release();

    super.delete(immediate);
  }

  /** A deleted ancestor only calls this, so release here too. */
  override onDeleted(): void {
    super.onDeleted();
    this.release();
    liveCount--;
    if (liveCount <= 0 && stopRenderPass) {
      stopRenderPass();
      stopRenderPass = null;
    }
  }
}

/** A canvas that fills its ScenePanel. */
function createCanvas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.className = "vast-scene-canvas";
  return canvas;
}

/** Render every ScenePanel that queued a render this frame (engine `ScenePanel.RenderPending`). */
function renderPending(): void {
  if (pendingRenders.length === 0)
    return;

  for (let i = 0; i < pendingRenders.length; i++)
    pendingRenders[i]._renderNow();

  pendingRenders.length = 0;
}

PanelLibrary.register(ScenePanel, "scene");
