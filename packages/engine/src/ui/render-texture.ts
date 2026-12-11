import { Log } from "../core/log.ts";
import type { Scene } from "../core/scene.ts";
import type { CameraComponent } from "../components/rendering.ts";
import { Renderer } from "../render/renderer.ts";

/** The offscreen renderer every {@link RenderTexture.render} shares. */
interface SnapshotSurface {
  /** The WebGPU canvas it draws into, never in the document. */
  readonly canvas: HTMLCanvasElement;
  /** The secondary renderer, once created. */
  renderer: Renderer | null;
  /** Resolves when the renderer is ready (or failed). */
  readonly ready: Promise<boolean>;
}

/** The shared snapshot surface, created on first use. */
let snapshotSurface: SnapshotSurface | null = null;

/**
 * A texture the UI can show that is filled by rendering (engine `Texture.CreateRenderTarget` with
 * `CameraComponent.RenderToTexture`, and `ScenePanel` snapshots). It keeps its pixels in a 2D canvas, so
 * {@link getPixels} reads back synchronously, and it is an image source anywhere a texture is: `style.backgroundImage`
 * and `Image.texture` take it directly through its {@link path}, a data URL of the last render.
 *
 * ```ts
 * const texture = RenderTexture.create("ship-thumb", 512, 256);
 * await RenderTexture.prepare();
 * texture.render(scene, camera);
 * panel.style.backgroundImage = texture;
 * ```
 */
export class RenderTexture {
  /** Debug name. */
  readonly name: string;

  /** Width in pixels. */
  readonly width: number;

  /** Height in pixels. */
  readonly height: number;

  /** Incremented by every render or copy into the texture. */
  version = 0;

  /** The pixels. */
  private readonly canvas: HTMLCanvasElement;

  /** The 2D context over {@link canvas}. */
  private readonly context: CanvasRenderingContext2D;

  /** The data URL for the current version, built when first asked for. */
  private url: string | null = null;

  /** A texture of `width` by `height` pixels, transparent until rendered into. */
  constructor(name: string, width: number, height: number) {
    this.name = name;
    this.width = Math.max(1, Math.round(width));
    this.height = Math.max(1, Math.round(height));
    this.canvas = document.createElement("canvas");
    this.canvas.width = this.width;
    this.canvas.height = this.height;
    const context = this.canvas.getContext("2d", { willReadFrequently: true });
    if (!context)
      throw new Error("RenderTexture: no 2D canvas context");

    this.context = context;
  }

  /** A render target texture (engine `Texture.CreateRenderTarget`). */
  static create(name: string, width: number, height: number): RenderTexture {
    return new RenderTexture(name, width, height);
  }

  /** Whether the shared snapshot renderer exists, so {@link render} draws synchronously. */
  static get isReady(): boolean {
    return snapshotSurface?.renderer != null;
  }

  /**
   * Create the shared snapshot renderer (pipelines compile once). Resolves false when there is no main renderer to
   * share a device with, or creation failed.
   */
  static prepare(): Promise<boolean> {
    if (snapshotSurface)
      return snapshotSurface.ready;

    const main = Renderer.main;
    if (!main)
      return Promise.resolve(false);

    const canvas = document.createElement("canvas");
    const surface: { canvas: HTMLCanvasElement; renderer: Renderer | null; ready: Promise<boolean> } = { canvas, renderer: null, ready: Promise.resolve(false) };
    surface.ready = Renderer.createSecondary(main, canvas)
      .then((renderer) => {
        surface.renderer = renderer;
        return true;
      })
      .catch((error) => {
        Log.error("RenderTexture: snapshot renderer failed", error);
        snapshotSurface = null;
        return false;
      });
    snapshotSurface = surface;
    return surface.ready;
  }

  /**
   * Render `scene` from `camera` (its main camera when omitted) into this texture now (engine
   * `CameraComponent.RenderToTexture`). A camera background with alpha below one leaves the empty parts transparent.
   * Returns false, and starts {@link prepare}, when the snapshot renderer is not ready yet.
   */
  render(scene: Scene, camera?: CameraComponent): boolean {
    const surface = snapshotSurface;
    const renderer = surface?.renderer;
    if (!surface || !renderer) {
      void RenderTexture.prepare();
      return false;
    }

    renderer.targetSize = { width: this.width, height: this.height };
    try {
      renderer.render(scene, camera);
    } catch (error) {
      Log.error(`RenderTexture ${this.name}: render failed`, error);
      return false;
    }

    this.copyFrom(surface.canvas);
    return true;
  }

  /** Replace the pixels with `source` scaled to fill the texture (a WebGPU canvas reads its latest frame). */
  copyFrom(source: CanvasImageSource): void {
    this.context.clearRect(0, 0, this.width, this.height);
    this.context.drawImage(source, 0, 0, this.width, this.height);
    this.version++;
    this.url = null;
  }

  /** Clear to transparent. */
  clear(): void {
    this.context.clearRect(0, 0, this.width, this.height);
    this.version++;
    this.url = null;
  }

  /** RGBA bytes, rows top to bottom (engine `Texture.GetPixels`). */
  getPixels(): Uint8ClampedArray {
    return this.context.getImageData(0, 0, this.width, this.height).data;
  }

  /** A PNG data URL of the current pixels, so the texture works as a UI image source. */
  get path(): string {
    return this.url ??= this.canvas.toDataURL("image/png");
  }

  /** The 2D canvas holding the pixels, for drawing it elsewhere. */
  get source(): HTMLCanvasElement {
    return this.canvas;
  }
}
