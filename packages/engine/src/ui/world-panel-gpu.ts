import { Log } from "../core/log.ts";
import { Renderer, type CompositeFrame } from "../render/renderer.ts";
import type { OccludedPanel } from "./world-occlusion.ts";

/**
 * Draws each world panel's texture on its quad in the frame's own 3D space: trilinear, 16x anisotropic sampling of a
 * mipmapped texture, so lines and text far away or at a grazing angle average into faint continuous strokes the way
 * the engine's analytic edge antialiasing does. Scene pixels nearer than the panel keep the scene (the engine's depth test),
 * except for panels in the overlay layer, which draw over the scene. Panel colour is premultiplied, like the DOM's,
 * and the overlay canvas composites over the game canvas.
 */
const PANEL_WGSL = /* wgsl */ `
struct Uniforms {
  viewProjection: mat4x4f,
  bias: f32,
}

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var sceneDepth: texture_depth_2d;
@group(1) @binding(0) var panelTexture: texture_2d<f32>;
@group(1) @binding(1) var panelSampler: sampler;

struct Varyings {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) overlay: f32,
  @location(2) @interpolate(flat) alpha: f32,
}

@vertex
fn vs(@location(0) position: vec3f, @location(1) uv: vec2f, @location(2) overlay: f32, @location(3) alpha: f32) -> Varyings {
  var out: Varyings;
  out.position = uniforms.viewProjection * vec4f(position, 1.0);
  out.uv = uv;
  out.overlay = overlay;
  out.alpha = alpha;
  return out;
}

@fragment
fn fs(v: Varyings) -> @location(0) vec4f {
  let colour = textureSample(panelTexture, panelSampler, v.uv);
  let depth = textureLoad(sceneDepth, vec2i(v.position.xy), 0);
  if (v.overlay < 0.5 && depth > v.position.z * (1.0 + uniforms.bias)) {
    return vec4f(0.0);
  }
  return colour * v.alpha;
}
`;

/** Box-filters one mip level of a panel texture from the level above it. */
const MIP_WGSL = /* wgsl */ `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var sourceSampler: sampler;

struct Varyings {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
}

@vertex
fn vs(@builtin(vertex_index) index: u32) -> Varyings {
  let corner = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  var out: Varyings;
  out.position = vec4f(corner * 2.0 - 1.0, 0.0, 1.0);
  out.uv = vec2f(corner.x, 1.0 - corner.y);
  return out;
}

@fragment
fn fs(v: Varyings) -> @location(0) vec4f {
  return textureSample(source, sourceSampler, v.uv);
}
`;

/** Floats per vertex: camera-relative position, texture coordinate, the overlay flag and the panel's opacity. */
const FLOATS_PER_VERTEX = 7;

/** Floats per panel: two triangles. */
const FLOATS_PER_PANEL = FLOATS_PER_VERTEX * 6;

/** Corner order of a panel's two triangles over origin, right, down, right and down. */
const QUAD_ORDER = [0, 1, 2, 2, 1, 3] as const;

/** Texture coordinates of the corners in {@link QUAD_ORDER}'s numbering. */
const CORNER_UV = [0, 0, 1, 0, 0, 1, 1, 1] as const;

/** Panel textures are 8-bit premultiplied sRGB values, like the page the panels would otherwise be composited in. */
const TEXTURE_FORMAT: GPUTextureFormat = "rgba8unorm";

/** Most texels per layout pixel a panel texture is given, however close the panel is. */
const MAX_TEXEL_SCALE = 4;

/** Fewest texels along a panel texture's longer side. */
const MIN_TEXTURE_SIZE = 16;

/** Frames a panel must want a smaller texture before it is shrunk (it shrinks at once when it wants a quarter). */
const SHRINK_FRAMES = 90;

/** Milliseconds a panel can go undrawn (out of view, or drawing nothing like a faded-out grid) before its texture is freed. */
const FREE_AFTER_MS = 5000;

/** The HTML-in-Canvas members of a drawable canvas (not yet in TypeScript's DOM types). */
interface DrawableCanvas extends HTMLCanvasElement {
  /** Sets where `element`'s border box is drawn, in canvas CSS pixels, for hit testing. */
  updateElementGeometry(element: Element, options: { canvasTransform?: DOMMatrixInit; preserveHitTestOrder?: boolean }): void;
  /** Makes `element` not hit-testable again. */
  clearElementGeometry(element: Element): void;
}

/** The HTML-in-Canvas member of a WebGPU queue. */
interface DrawElementQueue extends GPUQueue {
  /** Rasterises the last snapshot of a drawable element into a texture, scaled to `size`. */
  drawElementImageToTexture(source: { source: Element }, destination: { texture: GPUTexture; size: [number, number]; premultipliedAlpha?: boolean }): void;
}

/** A world panel as the texture renderer needs it. */
export interface TexturedPanel extends OccludedPanel {
  /** The root element drawn into the panel's texture (a drawable child of the world canvas), or null. */
  readonly drawElement: HTMLElement | null;
  /** Width of the root's border box in CSS pixels: the texture covers exactly that box. */
  readonly layoutWidth: number;
  /** Height of the root's border box in CSS pixels. */
  readonly layoutHeight: number;
}

/** Texture and GPU state of one panel. */
interface PanelTexture {
  /** The panel. */
  readonly panel: TexturedPanel;
  /** The texture, once the panel has been drawn on a device. */
  texture: GPUTexture | null;
  /** Texture width in texels. */
  width: number;
  /** Texture height in texels. */
  height: number;
  /** Texels per layout pixel the texture was made for. */
  scale: number;
  /** GPU bytes of the texture and its mips. */
  bytes: number;
  /** The texture and sampler, for the panel draw. */
  group: GPUBindGroup | null;
  /** Per mip level from 1: the level above it as a mip source. */
  mipSources: GPUBindGroup[];
  /** Per mip level from 1: the level as a render target. */
  mipTargets: GPUTextureView[];
  /** The element's snapshot changed since the texture was filled. */
  dirty: boolean;
  /** Mip 0 was refilled outside a frame; the mip chain is rebuilt in the next frame's encoder. */
  mipsPending: boolean;
  /** The texture holds the element's pixels. */
  ready: boolean;
  /** The element draws nothing (every child hidden), so the panel is skipped. */
  empty: boolean;
  /** Consecutive frames the panel wanted a smaller texture. */
  shrinkFrames: number;
  /** When the panel stopped being drawn (out of view or drawing nothing), or -1 while it is drawn. */
  unusedSince: number;
  /** Squared distance from the camera this frame, for back-to-front order. */
  distance: number;
  /** Opacity applied when drawing: the inline opacity of the root and of its only child (see `composite`). */
  alpha: number;
  /** Layout pixels right the root's only child is translated by, applied to the quad when drawing. */
  offsetX: number;
  /** Layout pixels down the root's only child is translated by. */
  offsetY: number;
  /** The root's only child whose compositing properties are taken over, or null. */
  layer: HTMLElement | null;
  /** The layer's inline transform as last classified. */
  transform: string;
  /** Whether the root draws no box of its own, so translating its only child can move the whole quad. */
  rootPlain: boolean;
}

/** GPU state for one device. */
interface PanelGpu {
  /** The device. */
  readonly device: GPUDevice;
  /** The canvas context. */
  readonly context: GPUCanvasContext;
  /** The canvas format the panel pipeline targets. */
  readonly format: GPUTextureFormat;
  /** Draws panel quads. */
  readonly pipeline: GPURenderPipeline;
  /** Uniforms and scene depth. */
  readonly frameLayout: GPUBindGroupLayout;
  /** Panel texture and sampler. */
  readonly textureLayout: GPUBindGroupLayout;
  /** Downsamples one mip level. */
  readonly mipPipeline: GPURenderPipeline;
  /** Mip source texture and sampler. */
  readonly mipLayout: GPUBindGroupLayout;
  /** Trilinear, anisotropic panel sampler. */
  readonly sampler: GPUSampler;
  /** Bilinear sampler the mip chain is built with. */
  readonly mipSampler: GPUSampler;
  /** View-projection and depth bias. */
  readonly uniform: GPUBuffer;
  /** Panel vertices, grown as panels are added. */
  vertices: GPUBuffer;
  /** Capacity of {@link vertices} in panels. */
  capacity: number;
  /** Largest texture side the device allows. */
  readonly maxTextureSize: number;
}

/** Whether the browser has the HTML-in-Canvas API this path needs (drawable canvas children drawn into WebGPU textures). */
function drawableCanvasSupported(): boolean {
  if (typeof HTMLCanvasElement === "undefined" || typeof GPUQueue === "undefined")
    return false;

  const canvas = HTMLCanvasElement.prototype as unknown as Record<string, unknown>;
  const queue = GPUQueue.prototype as unknown as Record<string, unknown>;
  return typeof canvas.updateElementGeometry === "function" && typeof canvas.clearElementGeometry === "function" && typeof queue.drawElementImageToTexture === "function";
}

/** Whether `?worldpanels=css` asked for the CSS 3D path. */
function textureRenderingDisabledByUrl(): boolean {
  const search = (globalThis as { location?: { search?: string } }).location?.search;
  return typeof search === "string" && /[?&]worldpanels=css(?:&|$)/.test(search);
}

/** Scratch polygons for {@link panelTexelDensity}: (u, v) pairs, ping-ponged between clip planes. */
const clipA = new Float64Array(32);
const clipB = new Float64Array(32);

/**
 * The most texels per layout pixel any visible part of a panel needs on screen: the larger of the screen-space
 * lengths of one layout pixel along the panel's two axes, at the nearest visible point. With mipmaps and anisotropic
 * filtering the more foreshortened axis is handled by the sampler, so the texture only has to resolve the other.
 *
 * `clip` holds the panel's origin, +right and +down corners in clip space (x, y, z, w each); the panel is the
 * parallelogram they span. The panel is clipped to the view frustum first, and the density peaks at a vertex of
 * what is left (the projection's scale grows monotonically toward the camera). Returns 0 when nothing is visible.
 * `width` and `height` are the target size in pixels; `layoutWidth` and `layoutHeight` the panel's border box.
 */
export function panelTexelDensity(clip: ArrayLike<number>, width: number, height: number, layoutWidth: number, layoutHeight: number): number {
  const x0 = clip[0], y0 = clip[1], z0 = clip[2], w0 = clip[3];
  const xu = clip[4] - x0, yu = clip[5] - y0, zu = clip[6] - z0, wu = clip[7] - w0;
  const xv = clip[8] - x0, yv = clip[9] - y0, zv = clip[10] - z0, wv = clip[11] - w0;

  let poly = clipA;
  let next = clipB;
  poly[0] = 0; poly[1] = 0;
  poly[2] = 1; poly[3] = 0;
  poly[4] = 1; poly[5] = 1;
  poly[6] = 0; poly[7] = 1;
  let count = 4;

  // Planes as a + b u + c v >= 0: left, right, bottom, top, near (reverse-Z: z <= w) and in front of the eye.
  for (let plane = 0; plane < 6 && count > 0; plane++) {
    let a: number, b: number, c: number;
    switch (plane) {
      case 0: a = w0 + x0; b = wu + xu; c = wv + xv; break;
      case 1: a = w0 - x0; b = wu - xu; c = wv - xv; break;
      case 2: a = w0 + y0; b = wu + yu; c = wv + yv; break;
      case 3: a = w0 - y0; b = wu - yu; c = wv - yv; break;
      case 4: a = w0 - z0; b = wu - zu; c = wv - zv; break;
      default: a = w0 - 1e-4; b = wu; c = wv; break;
    }

    let out = 0;
    for (let i = 0; i < count; i++) {
      const j = (i + 1) % count;
      const ui = poly[i * 2], vi = poly[i * 2 + 1];
      const uj = poly[j * 2], vj = poly[j * 2 + 1];
      const di = a + b * ui + c * vi;
      const dj = a + b * uj + c * vj;
      if (di >= 0 && out < 15) {
        next[out * 2] = ui; next[out * 2 + 1] = vi;
        out++;
      }

      if ((di >= 0) !== (dj >= 0) && out < 15) {
        const t = di / (di - dj);
        next[out * 2] = ui + (uj - ui) * t;
        next[out * 2 + 1] = vi + (vj - vi) * t;
        out++;
      }
    }

    const swap = poly;
    poly = next;
    next = swap;
    count = out;
  }

  let density = 0;
  const halfWidth = width * 0.5;
  const halfHeight = height * 0.5;
  const perU = 1 / Math.max(layoutWidth, 1e-6);
  const perV = 1 / Math.max(layoutHeight, 1e-6);
  for (let i = 0; i < count; i++) {
    const u = poly[i * 2], v = poly[i * 2 + 1];
    const x = x0 + xu * u + xv * v;
    const y = y0 + yu * u + yv * v;
    const w = Math.max(w0 + wu * u + wv * v, 1e-6);
    const inv = 1 / (w * w);
    // Pixels moved per layout pixel along each panel axis: d(x / w) and d(y / w) in NDC, scaled to the target.
    const su = Math.hypot((xu * w - x * wu) * inv * halfWidth, (yu * w - y * wu) * inv * halfHeight) * perU;
    const sv = Math.hypot((xv * w - x * wv) * inv * halfWidth, (yv * w - y * wv) * inv * halfHeight) * perV;
    density = Math.max(density, su, sv);
  }

  return density;
}

/**
 * Texels per layout pixel for a panel texture: `density` rounded up to a power of two, so small camera moves do not
 * re-rasterise the panel, and capped so the longer side stays within `maxSize` (and at most {@link MAX_TEXEL_SCALE}).
 */
export function panelTextureScale(density: number, layoutWidth: number, layoutHeight: number, maxSize: number): number {
  const longest = Math.max(layoutWidth, layoutHeight, 1);
  const wanted = 2 ** Math.ceil(Math.log2(Math.max(density, 1e-6)));
  return Math.max(Math.min(wanted, maxSize / longest, MAX_TEXEL_SCALE), MIN_TEXTURE_SIZE / longest);
}

/**
 * World panels drawn by WebGPU (the path engine takes: the panel is geometry in the 3D pass, with filtering instead of
 * the browser's single-resolution 3D layer). Uses the HTML-in-Canvas API: the panel roots are `drawable` children of
 * a `<canvas content="drawable">` over the game view, so the browser lays them out and hit-tests them (through the
 * projective transform {@link setGeometry} gives it) but never paints them; their pixels are drawn with
 * `GPUQueue.drawElementImageToTexture` into a mipmapped texture per panel, sized from how large the panel is on
 * screen, re-rasterised only when the browser reports the element's snapshot changed or the size step changes. Each
 * frame the textures are drawn on their quads with the scene's camera, game layer then overlay layer, back to front,
 * game layer panels hidden where scene geometry is nearer. Browsers without the API (and `?worldpanels=css`) keep the
 * CSS 3D layer of `world-panel.ts`.
 */
export const WorldPanelTextures = {
  /** Master switch: false keeps every world panel on the CSS 3D path. */
  enabled: !textureRenderingDisabledByUrl(),

  /** Largest panel texture side in texels (the device limit applies too). 2048 square is 21 MB with its mips. */
  maxTextureSize: 2048,

  /** Panels and their textures. */
  states: new Map<TexturedPanel, PanelTexture>(),

  /** Panel state by drawn element, for the canvas's paint events. */
  byElement: new WeakMap<Element, PanelTexture>(),

  /** Panel state by the root's only child whose compositing properties are taken over. */
  byLayer: new WeakMap<Element, PanelTexture>(),

  /**
   * Watches the inline styles of the roots and their only children (and the roots' children), so compositing
   * properties set anywhere, not only in the UI tick, are taken out of the raster before the browser paints: mutation
   * callbacks run before the rendering update.
   */
  styleObserver: null as MutationObserver | null,

  /** The drawable canvas, once created. */
  canvas: null as DrawableCanvas | null,

  /** The renderer whose frames the panels are drawn with. */
  renderer: null as Renderer | null,

  /** GPU state, created on the first frame. */
  gpu: null as PanelGpu | null,

  /** Bound composite listener. */
  listener: null as ((frame: CompositeFrame) => void) | null,

  /** Set after an unexpected failure; the world layer then falls back to CSS. */
  failed: false,

  /** Running counters, for checks and debug overlays. */
  stats: {
    /** Times a panel was rasterised into its texture, since load. */
    rasters: 0,
    /** Panel textures alive. */
    textures: 0,
    /** GPU bytes of the live panel textures, mips included. */
    textureBytes: 0,
  },

  /** Scratch vertex data (camera-relative). */
  vertexData: new Float32Array(FLOATS_PER_PANEL * 8),

  /** Uniform staging: view-projection then bias. */
  uniformData: new Float32Array(20),

  /** Scratch clip-space corners for the density estimate. */
  clip: new Float64Array(12),

  /** Panels drawn this frame, back to front (reused). */
  drawList: [] as PanelTexture[],

  /** Whether this browser and the current state allow the texture path. */
  get available(): boolean {
    return this.enabled && !this.failed && drawableCanvasSupported() && Renderer.main !== null;
  },

  /** The drawable canvas in `host`, created on first use. */
  ensureCanvas(host: HTMLElement): DrawableCanvas {
    let canvas = this.canvas;
    if (!canvas) {
      canvas = document.createElement("canvas") as DrawableCanvas;
      canvas.className = "vast-world-canvas";
      canvas.setAttribute("content", "drawable");
      canvas.addEventListener("paint", (event) => this.painted(event));
      canvas.addEventListener("wheel", (event) => this.wheel(event), { passive: false });
      this.canvas = canvas;
    }

    if (canvas.parentElement !== host)
      host.insertBefore(canvas, host.firstChild);

    return canvas;
  },

  /** Track `panel`; its element is drawn once it is a child of the canvas. */
  add(panel: TexturedPanel): void {
    if (this.states.has(panel))
      return;

    const state: PanelTexture = { panel, texture: null, width: 0, height: 0, scale: 0, bytes: 0, group: null, mipSources: [], mipTargets: [], dirty: true, mipsPending: false, ready: false, empty: false, shrinkFrames: 0, unusedSince: -1, distance: 0, alpha: 1, offsetX: 0, offsetY: 0, layer: null, transform: "", rootPlain: false };
    this.states.set(panel, state);
  },

  /** Forget `panel` and free its texture. */
  remove(panel: TexturedPanel): void {
    const state = this.states.get(panel);
    if (!state)
      return;

    this.release(panel);
    this.freeTexture(state);
    this.states.delete(panel);
    if (state.panel.drawElement)
      this.byElement.delete(state.panel.drawElement);
  },

  /**
   * Hand a panel's compositing properties back to its DOM (it is moving to the CSS path or going away): the opacity and
   * translation the renderer took over apply to the elements again.
   */
  release(panel: TexturedPanel): void {
    const root = panel.drawElement;
    if (root)
      releaseCompositing(root);

    const state = this.states.get(panel);
    if (!state)
      return;

    if (state.layer) {
      releaseCompositing(state.layer);
      this.byLayer.delete(state.layer);
    }

    state.layer = null;
    state.transform = "";
    state.offsetX = 0;
    state.offsetY = 0;
    state.alpha = 1;
  },

  /**
   * Take a panel's compositing-only properties over from its DOM for this frame, as the engine applies them when it draws:
   * the inline opacity of the root and of its only child (where a PanelComponent sets a fade) becomes the alpha the
   * quad is drawn with, and a pure translation of the only child moves the quad when the root draws no box of its own.
   * Those properties are kept out of the raster (base.css neutralises them on elements marked `data-sb-opacity` /
   * `data-sb-translate`), so changing them never re-rasterises the panel and a fade stays smooth at no raster cost.
   * Anything else, opacity from a stylesheet or a transition included, stays in the raster. Returns the panel's state,
   * or null when it has none.
   */
  composite(panel: TexturedPanel): PanelTexture | null {
    const state = this.states.get(panel);
    const root = panel.drawElement;
    if (!state || !root)
      return null;

    let alpha = takeOpacity(root);
    const only = root.childElementCount === 1 ? root.firstElementChild as HTMLElement : null;
    if (state.layer !== only) {
      if (state.layer) {
        releaseCompositing(state.layer);
        this.byLayer.delete(state.layer);
      }

      state.layer = only;
      state.transform = "";
      state.offsetX = 0;
      state.offsetY = 0;
      if (only) {
        this.byLayer.set(only, state);
        this.observer().observe(only, { attributes: true, attributeFilter: ["style"] });
      }
    }

    if (only) {
      alpha *= takeOpacity(only);
      const text = state.rootPlain ? only.style.transform : "";
      if (text !== state.transform) {
        state.transform = text;
        const translation = pureTranslation(only, text);
        only.toggleAttribute("data-sb-translate", translation !== null);
        state.offsetX = translation ? translation[0] : 0;
        state.offsetY = translation ? translation[1] : 0;
      }
    }

    state.alpha = alpha;
    return state;
  },

  /** Mount `element` (a panel root without CSS transform) as a drawable child of the canvas. */
  mount(panel: TexturedPanel, element: HTMLElement, canvas: DrawableCanvas): void {
    element.setAttribute("drawable", "");
    if (element.parentElement !== canvas)
      canvas.appendChild(element);

    const state = this.states.get(panel);
    if (state) {
      this.byElement.set(element, state);
      state.dirty = true;
    }

    this.observer().observe(element, { attributes: true, attributeFilter: ["style"], childList: true });
    this.composite(panel);
  },

  /** The style observer, created on first use. */
  observer(): MutationObserver {
    return this.styleObserver ??= new MutationObserver((records) => {
      for (const record of records) {
        const state = this.byElement.get(record.target as Element) ?? this.byLayer.get(record.target as Element);
        if (state && state.panel.drawElement?.parentElement === this.canvas)
          this.composite(state.panel);
      }
    });
  },

  /** Hit-test `element` where the panel is drawn: `transform` maps its border box to canvas CSS pixels. */
  setGeometry(element: Element, transform: DOMMatrixInit, keepOrder: boolean): void {
    const options = this.geometryOptions;
    options.canvasTransform = transform;
    options.preserveHitTestOrder = keepOrder;
    this.canvas?.updateElementGeometry(element, options);
  },

  /** Reused options for {@link setGeometry}. */
  geometryOptions: { canvasTransform: undefined as DOMMatrixInit | undefined, preserveHitTestOrder: false },

  /** Make `element` not hit-testable (behind the camera, or another scene's panel). */
  clearGeometry(element: Element): void {
    this.canvas?.clearElementGeometry(element);
  },

  /** The browser repainted drawable children: re-rasterise the panels whose snapshots changed. */
  painted(event: Event): void {
    const changed = (event as Event & { changedElements?: Iterable<Element> }).changedElements;
    if (!changed) {
      for (const state of this.states.values())
        state.dirty = true;

      return;
    }

    for (const element of changed) {
      const state = this.byElement.get(element);
      if (state)
        state.dirty = true;
    }

    // Rasterise here, after this frame was submitted, so the copy has finished by the time the next frame samples
    // it: a frame that uses a texture rasterised during it waits for the raster. Panels with no texture yet (or
    // a texture being resized) are filled inside a frame instead.
    const gpu = this.gpu;
    if (!gpu || this.failed)
      return;

    try {
      for (const element of changed) {
        const state = this.byElement.get(element);
        // Panels not drawn last frame (out of view, hidden) stay dirty and are filled when they are drawn again.
        if (!state || !state.texture || !state.dirty || state.unusedSince >= 0 || element.parentElement !== this.canvas)
          continue;

        state.empty = this.examine(state, element as HTMLElement);
        if (state.empty || this.rasterise(state, element as HTMLElement, gpu)) {
          state.dirty = false;
          state.mipsPending = !state.empty;
        }
      }
    } catch (error) {
      this.failed = true;
      Log.error("World panel textures disabled; world panels fall back to CSS", error);
    }
  },

  /**
   * Scroll inside a panel. The browser routes the wheel event to the drawable element under the pointer but does not
   * scroll for it (its scrolling hit-tests painted layers), so the nearest scroll container that can still move that
   * way scrolls here, unless the UI system already gave the wheel to a panel (it cancels the event then).
   */
  wheel(event: WheelEvent): void {
    if (event.defaultPrevented || !(event.target instanceof Element))
      return;

    const line = event.deltaMode === 1 ? 40 : 1;
    for (let element: Element | null = event.target; element && element !== this.canvas; element = element.parentElement) {
      const page = event.deltaMode === 2 ? element.clientHeight : line;
      const dx = event.deltaX * (event.deltaMode === 2 ? element.clientWidth : line);
      const dy = event.deltaY * page;
      if (scrollsBy(element, dx, dy)) {
        element.scrollBy({ left: dx, top: dy, behavior: "instant" });
        event.preventDefault();
        return;
      }
    }
  },

  /** Follow the main renderer's frames, and show the canvas while a camera draws the panels. */
  update(visible: boolean): void {
    const main = Renderer.main;
    if (main !== this.renderer) {
      if (this.renderer && this.listener)
        this.renderer.compositeListeners.delete(this.listener);

      this.renderer = main;
      this.releaseGpu();
      if (main) {
        this.listener ??= (frame) => this.draw(frame);
        main.compositeListeners.add(this.listener);
      }
    }

    const canvas = this.canvas;
    const opacity = visible ? "" : "0";
    if (canvas && canvas.style.opacity !== opacity)
      canvas.style.opacity = opacity;
  },

  /** Stop drawing: free every texture and remove the canvas (no world panels left, or the CSS path took over). */
  detach(): void {
    if (this.renderer && this.listener)
      this.renderer.compositeListeners.delete(this.listener);

    this.renderer = null;
    this.releaseGpu();
    this.canvas?.remove();
  },

  /** Free textures and pipelines (the device changed or the canvas went away); textures are rebuilt on demand. */
  releaseGpu(): void {
    for (const state of this.states.values())
      this.dropTexture(state);

    this.gpu?.vertices.destroy();
    this.gpu?.uniform.destroy();
    this.gpu = null;
  },

  /**
   * Whether the root draws nothing (the panel is skipped), noting on the way whether its own box draws anything, which
   * decides whether its only child's translation can move the quad. Runs when the snapshot changed, so the computed
   * style reads are rare.
   */
  examine(state: PanelTexture, root: HTMLElement): boolean {
    const plain = !ownBoxDraws(root);
    if (plain !== state.rootPlain) {
      state.rootPlain = plain;
      // A value no inline transform can have, so the translation is classified again next frame.
      state.transform = "-";
    }

    return drawsNothing(root, plain);
  },

  /** Free a panel's texture and everything made for it; it is recreated and refilled when next drawn. */
  dropTexture(state: PanelTexture): void {
    this.freeTexture(state);
    state.group = null;
    state.mipSources = [];
    state.mipTargets = [];
    state.ready = false;
    state.dirty = true;
    state.mipsPending = false;
    state.scale = 0;
    state.unusedSince = -1;
  },

  /** Destroy a panel's texture, if it has one. */
  freeTexture(state: PanelTexture): void {
    if (!state.texture)
      return;

    state.texture.destroy();
    state.texture = null;
    this.stats.textures--;
    this.stats.textureBytes -= state.bytes;
    state.bytes = 0;
  },

  /** Draw this frame's panels into the canvas. */
  draw(frame: CompositeFrame): void {
    const canvas = this.canvas;
    if (!canvas || !canvas.isConnected || this.failed)
      return;

    try {
      if (canvas.width !== frame.width || canvas.height !== frame.height) {
        canvas.width = frame.width;
        canvas.height = frame.height;
      }

      const gpu = this.ensureGpu(frame, canvas);
      const list = this.collect(frame, gpu);
      this.uniformData.set(frame.viewProjection, 0);
      this.uniformData[16] = 1e-4;
      gpu.device.queue.writeBuffer(gpu.uniform, 0, this.uniformData);

      // The depth view belongs to the frame, so the bind group does too.
      const frameGroup = gpu.device.createBindGroup({
        label: "world panels",
        layout: gpu.frameLayout,
        entries: [
          { binding: 0, resource: { buffer: gpu.uniform } },
          { binding: 1, resource: frame.depth },
        ],
      });

      const pass = frame.encoder.beginRenderPass({
        label: "world panels",
        colorAttachments: [{ view: gpu.context.getCurrentTexture().createView(), clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: "clear", storeOp: "store" }],
      });
      if (list.length > 0) {
        pass.setPipeline(gpu.pipeline);
        pass.setBindGroup(0, frameGroup);
        pass.setVertexBuffer(0, gpu.vertices);
        for (let i = 0; i < list.length; i++) {
          pass.setBindGroup(1, list[i].group!);
          pass.draw(6, 1, i * 6);
        }
      }

      pass.end();
    } catch (error) {
      this.failed = true;
      Log.error("World panel textures disabled; world panels fall back to CSS", error);
    }
  },

  /**
   * Bring this frame's visible panels up to date (texture size, pixels and mips, recorded into the frame's encoder)
   * and write their quads; returns them back to front.
   */
  collect(frame: CompositeFrame, gpu: PanelGpu): PanelTexture[] {
    const list = this.drawList;
    list.length = 0;
    const camera = frame.cameraPosition;
    for (const state of this.states.values()) {
      const panel = state.panel;
      const element = panel.drawElement;
      if (panel.occlusionVisible && state.alpha > 0 && panel.scene === frame.scene && element && element.parentElement === this.canvas) {
        const c = panel.occlusionCorners;
        const cx = (c[0] + c[9]) * 0.5 - camera.x;
        const cy = (c[1] + c[10]) * 0.5 - camera.y;
        const cz = (c[2] + c[11]) * 0.5 - camera.z;
        state.distance = cx * cx + cy * cy + cz * cz;
        if (this.prepare(state, element, frame, gpu)) {
          state.unusedSince = -1;
          list.push(state);
          continue;
        }
      }

      // Out of view, behind the camera or drawing nothing for a while: give the memory back until it is needed.
      if (state.texture) {
        const now = performance.now();
        if (state.unusedSince < 0)
          state.unusedSince = now;
        else if (now - state.unusedSince >= FREE_AFTER_MS)
          this.dropTexture(state);
      }
    }

    list.sort(fartherFirst);
    if (list.length > gpu.capacity) {
      gpu.vertices.destroy();
      gpu.capacity = Math.max(list.length, gpu.capacity * 2);
      gpu.vertices = createVertexBuffer(gpu.device, gpu.capacity);
    }

    if (this.vertexData.length < list.length * FLOATS_PER_PANEL)
      this.vertexData = new Float32Array(gpu.capacity * FLOATS_PER_PANEL);

    const data = this.vertexData;
    let offset = 0;
    for (const state of list) {
      const c = state.panel.occlusionCorners;
      // The only child's translation along the panel's right and down edges, made camera-relative.
      const u = state.offsetX / state.panel.layoutWidth;
      const v = state.offsetY / state.panel.layoutHeight;
      const ox = (c[3] - c[0]) * u + (c[6] - c[0]) * v - camera.x;
      const oy = (c[4] - c[1]) * u + (c[7] - c[1]) * v - camera.y;
      const oz = (c[5] - c[2]) * u + (c[8] - c[2]) * v - camera.z;
      for (const corner of QUAD_ORDER) {
        data[offset++] = c[corner * 3] + ox;
        data[offset++] = c[corner * 3 + 1] + oy;
        data[offset++] = c[corner * 3 + 2] + oz;
        data[offset++] = CORNER_UV[corner * 2];
        data[offset++] = CORNER_UV[corner * 2 + 1];
        data[offset++] = state.panel.occlusionOverlay ? 1 : 0;
        data[offset++] = state.alpha;
      }
    }

    if (list.length > 0)
      gpu.device.queue.writeBuffer(gpu.vertices, 0, data, 0, list.length * FLOATS_PER_PANEL);

    return list;
  },

  /** Size, fill and mip the panel's texture as needed; false when there is nothing to draw yet. */
  prepare(state: PanelTexture, element: HTMLElement, frame: CompositeFrame, gpu: PanelGpu): boolean {
    const panel = state.panel;
    const layoutWidth = panel.layoutWidth;
    const layoutHeight = panel.layoutHeight;
    if (!(layoutWidth > 0) || !(layoutHeight > 0))
      return false;

    // A panel drawing nothing needs no texture (and keeps none once it has been freed).
    if (state.dirty) {
      state.empty = this.examine(state, element);
      if (state.empty) {
        state.dirty = false;
        state.mipsPending = false;
      }
    }

    if (state.empty)
      return false;

    const density = this.density(panel, frame);
    if (density <= 0)
      return false;

    const scale = panelTextureScale(density, layoutWidth, layoutHeight, Math.min(this.maxTextureSize, gpu.maxTextureSize));
    let resize = !state.texture || scale > state.scale;
    if (!resize && scale < state.scale) {
      state.shrinkFrames++;
      resize = state.shrinkFrames >= SHRINK_FRAMES || scale <= state.scale / 4;
    } else {
      state.shrinkFrames = 0;
    }

    if (resize)
      this.resize(state, scale, gpu);

    if (state.dirty) {
      if (!this.rasterise(state, element, gpu))
        return false;

      state.mipsPending = true;
      state.dirty = false;
    }

    if (state.mipsPending) {
      this.buildMips(state, frame.encoder, gpu);
      state.mipsPending = false;
    }

    return state.ready;
  },

  /** Texels per layout pixel the panel needs this frame (0 when none of it is in view). */
  density(panel: TexturedPanel, frame: CompositeFrame): number {
    const c = panel.occlusionCorners;
    const m = frame.viewProjection;
    const camera = frame.cameraPosition;
    const clip = this.clip;
    // Origin, +right and +down corners (indices 0, 1, 2) into clip space.
    for (let corner = 0; corner < 3; corner++) {
      const x = c[corner * 3] - camera.x;
      const y = c[corner * 3 + 1] - camera.y;
      const z = c[corner * 3 + 2] - camera.z;
      clip[corner * 4] = m[0] * x + m[4] * y + m[8] * z + m[12];
      clip[corner * 4 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
      clip[corner * 4 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
      clip[corner * 4 + 3] = m[3] * x + m[7] * y + m[11] * z + m[15];
    }

    return panelTexelDensity(clip, frame.width, frame.height, panel.layoutWidth, panel.layoutHeight);
  },

  /** Recreate the panel's texture at `scale` texels per layout pixel, with a full mip chain. */
  resize(state: PanelTexture, scale: number, gpu: PanelGpu): void {
    const width = Math.max(1, Math.round(state.panel.layoutWidth * scale));
    const height = Math.max(1, Math.round(state.panel.layoutHeight * scale));
    state.scale = scale;
    state.shrinkFrames = 0;
    if (state.texture && state.width === width && state.height === height)
      return;

    this.freeTexture(state);
    const levels = Math.floor(Math.log2(Math.max(width, height))) + 1;
    const texture = gpu.device.createTexture({
      label: "world panel",
      size: [width, height],
      mipLevelCount: levels,
      format: TEXTURE_FORMAT,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
    });
    state.texture = texture;
    state.width = width;
    state.height = height;
    state.bytes = 0;
    for (let level = 0; level < levels; level++)
      state.bytes += Math.max(1, width >> level) * Math.max(1, height >> level) * 4;

    this.stats.textures++;
    this.stats.textureBytes += state.bytes;
    state.group = gpu.device.createBindGroup({
      label: "world panel",
      layout: gpu.textureLayout,
      entries: [
        { binding: 0, resource: texture.createView() },
        { binding: 1, resource: gpu.sampler },
      ],
    });
    state.mipSources = [];
    state.mipTargets = [];
    for (let level = 1; level < levels; level++) {
      state.mipSources.push(gpu.device.createBindGroup({
        label: "world panel mip",
        layout: gpu.mipLayout,
        entries: [
          { binding: 0, resource: texture.createView({ baseMipLevel: level - 1, mipLevelCount: 1 }) },
          { binding: 1, resource: gpu.mipSampler },
        ],
      }));
      state.mipTargets.push(texture.createView({ baseMipLevel: level, mipLevelCount: 1 }));
    }

    state.ready = false;
    state.dirty = true;
  },

  /**
   * Rasterise the element's last snapshot into mip 0, a queue operation that lands before any later submit. False
   * while the element has no snapshot yet (before its first rendering update).
   */
  rasterise(state: PanelTexture, element: HTMLElement, gpu: PanelGpu): boolean {
    const texture = state.texture;
    if (!texture)
      return false;

    try {
      (gpu.device.queue as DrawElementQueue).drawElementImageToTexture({ source: element }, { texture, size: [state.width, state.height], premultipliedAlpha: true });
    } catch (error) {
      if (error instanceof DOMException && error.name === "InvalidStateError")
        return false;

      throw error;
    }

    this.stats.rasters++;
    state.ready = true;
    return true;
  },

  /** Record the panel texture's mip chain, each level box-filtered from the one above, into `encoder`. */
  buildMips(state: PanelTexture, encoder: GPUCommandEncoder, gpu: PanelGpu): void {
    for (let level = 0; level < state.mipTargets.length; level++) {
      const pass = encoder.beginRenderPass({
        label: "world panel mip",
        colorAttachments: [{ view: state.mipTargets[level], clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: "clear", storeOp: "store" }],
      });
      pass.setPipeline(gpu.mipPipeline);
      pass.setBindGroup(0, state.mipSources[level]);
      pass.draw(3);
      pass.end();
    }
  },

  /** Configure the canvas for the frame's device and build the pipelines. */
  ensureGpu(frame: CompositeFrame, canvas: DrawableCanvas): PanelGpu {
    const current = this.gpu;
    if (current && current.device === frame.device && current.format === frame.format)
      return current;

    this.releaseGpu();
    const device = frame.device;
    const context = canvas.getContext("webgpu");
    if (!context)
      throw new Error("No WebGPU context for the world panel canvas");

    context.configure({ device, format: frame.format, alphaMode: "premultiplied" });
    const frameLayout = device.createBindGroupLayout({
      label: "world panels",
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth" } },
      ],
    });
    const textureLayout = device.createBindGroupLayout({
      label: "world panel",
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
      ],
    });
    const module = device.createShaderModule({ label: "world panels", code: PANEL_WGSL });
    const premultiplied: GPUBlendComponent = { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" };
    const pipeline = device.createRenderPipeline({
      label: "world panels",
      layout: device.createPipelineLayout({ bindGroupLayouts: [frameLayout, textureLayout] }),
      vertex: {
        module,
        entryPoint: "vs",
        buffers: [{
          arrayStride: FLOATS_PER_VERTEX * 4,
          attributes: [
            { shaderLocation: 0, offset: 0, format: "float32x3" },
            { shaderLocation: 1, offset: 12, format: "float32x2" },
            { shaderLocation: 2, offset: 20, format: "float32" },
            { shaderLocation: 3, offset: 24, format: "float32" },
          ],
        }],
      },
      fragment: { module, entryPoint: "fs", targets: [{ format: frame.format, blend: { color: premultiplied, alpha: premultiplied } }] },
      primitive: { topology: "triangle-list" },
    });
    const mipLayout = device.createBindGroupLayout({
      label: "world panel mip",
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
      ],
    });
    const mipModule = device.createShaderModule({ label: "world panel mip", code: MIP_WGSL });
    const mipPipeline = device.createRenderPipeline({
      label: "world panel mip",
      layout: device.createPipelineLayout({ bindGroupLayouts: [mipLayout] }),
      vertex: { module: mipModule, entryPoint: "vs" },
      fragment: { module: mipModule, entryPoint: "fs", targets: [{ format: TEXTURE_FORMAT }] },
      primitive: { topology: "triangle-list" },
    });

    const capacity = 8;
    this.gpu = {
      device,
      context,
      format: frame.format,
      pipeline,
      frameLayout,
      textureLayout,
      mipPipeline,
      mipLayout,
      sampler: device.createSampler({ label: "world panel", minFilter: "linear", magFilter: "linear", mipmapFilter: "linear", maxAnisotropy: 16, addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" }),
      mipSampler: device.createSampler({ label: "world panel mip", minFilter: "linear", magFilter: "linear" }),
      uniform: device.createBuffer({ label: "world panels", size: this.uniformData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      vertices: createVertexBuffer(device, capacity),
      capacity,
      maxTextureSize: device.limits.maxTextureDimension2D,
    };
    return this.gpu;
  },
};

/** Draw order for {@link WorldPanelTextures.drawList}: the game layer, then the overlay layer, each back to front. */
function fartherFirst(a: PanelTexture, b: PanelTexture): number {
  return (a.panel.occlusionOverlay ? 1 : 0) - (b.panel.occlusionOverlay ? 1 : 0) || b.distance - a.distance;
}

/** A vertex buffer for `panels` quads. */
function createVertexBuffer(device: GPUDevice, panels: number): GPUBuffer {
  return device.createBuffer({ label: "world panel quads", size: panels * FLOATS_PER_PANEL * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
}

/** Whether an element's own box draws anything: a background, a border or a shadow. */
function ownBoxDraws(element: HTMLElement): boolean {
  const own = getComputedStyle(element);
  const bordered = own.borderTopWidth !== "0px" || own.borderRightWidth !== "0px" || own.borderBottomWidth !== "0px" || own.borderLeftWidth !== "0px";
  return own.backgroundImage !== "none" || !transparentColour(own.backgroundColor) || own.boxShadow !== "none" || bordered;
}

/**
 * Whether a panel root would draw nothing: no box of its own (`plain`) and every child hidden (`display: none` or
 * opacity 0), as Vast's faded-out grids leave it.
 */
function drawsNothing(root: HTMLElement, plain: boolean): boolean {
  if (!plain)
    return false;

  for (let child = root.firstElementChild; child; child = child.nextElementSibling) {
    const style = getComputedStyle(child);
    if (style.display !== "none" && style.opacity !== "0")
      return false;
  }

  return true;
}

/** Whether `element` is a scroll container that can still move by (`dx`, `dy`). */
function scrollsBy(element: Element, dx: number, dy: number): boolean {
  const canY = dy !== 0 && element.scrollHeight > element.clientHeight && (dy > 0 ? element.scrollTop < element.scrollHeight - element.clientHeight - 0.5 : element.scrollTop > 0);
  const canX = dx !== 0 && element.scrollWidth > element.clientWidth && (dx > 0 ? element.scrollLeft < element.scrollWidth - element.clientWidth - 0.5 : element.scrollLeft > 0);
  if (!canY && !canX)
    return false;

  const style = getComputedStyle(element);
  const scrollable = (overflow: string) => overflow === "auto" || overflow === "scroll";
  return (canY && scrollable(style.overflowY)) || (canX && scrollable(style.overflowX));
}

/**
 * The element's inline opacity, taken over by the renderer: marks the element `data-sb-opacity` (base.css then keeps
 * the opacity out of the raster) and returns it, or unmarks it and returns 1 when it has none (or an `!important`
 * one, which stays in the raster).
 */
function takeOpacity(element: HTMLElement): number {
  const text = element.style.opacity;
  const take = text !== "" && element.style.getPropertyPriority("opacity") !== "important";
  if (take !== element.hasAttribute("data-sb-opacity"))
    element.toggleAttribute("data-sb-opacity", take);

  if (!take)
    return 1;

  const value = text.endsWith("%") ? Number.parseFloat(text) / 100 : Number.parseFloat(text);
  return Number.isFinite(value) ? Math.min(Math.max(value, 0), 1) : 1;
}

/** The (x, y) of an inline transform that is a pure 2D translation in pixels, or null for anything else. */
function pureTranslation(element: HTMLElement, text: string): [number, number] | null {
  if (text === "" || element.style.getPropertyPriority("transform") === "important" || typeof DOMMatrixReadOnly === "undefined")
    return null;

  try {
    const m = new DOMMatrixReadOnly(text);
    return m.is2D && m.a === 1 && m.b === 0 && m.c === 0 && m.d === 1 ? [m.e, m.f] : null;
  } catch {
    // Relative lengths (percentages) do not parse: the transform stays in the raster.
    return null;
  }
}

/** Give an element's opacity and transform back to the DOM. */
function releaseCompositing(element: Element): void {
  element.removeAttribute("data-sb-opacity");
  element.removeAttribute("data-sb-translate");
}

/** Whether a computed colour is fully transparent. */
function transparentColour(colour: string): boolean {
  return colour === "transparent" || /^rgba\(.*,\s*0\)$/.test(colour);
}
