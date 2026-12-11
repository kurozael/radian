import { Component } from "../core/component.ts";
import { property, register } from "../core/type-library.ts";
import { Vector2 } from "../math/vector2.ts";
import { Vector3 } from "../math/vector3.ts";
import { Rotation } from "../math/rotation.ts";
import { Rect } from "../math/rect.ts";
import { CameraComponent, FovAxis } from "../components/rendering.ts";
import { RenderOptions } from "../components/render-options.ts";
import type { Scene } from "../core/scene.ts";
import { RootPanel } from "./root-panel.ts";
import { UISystem } from "./ui-system.ts";
import { ensureParentPanels } from "./panel-component.ts";
import { ScreenPanel } from "./screen-panel.ts";
import { WorldOcclusion } from "./world-occlusion.ts";
import { WorldPanelTextures, type TexturedPanel } from "./world-panel-gpu.ts";
import type { Panel } from "./panel.ts";
import type { RootPanelComponent } from "./root-component.ts";
import { RenderTagFilter } from "../render/render-tags.ts";
import { ElementSize } from "../render/element-size.ts";

/** Horizontal anchor of a world panel's rect around its GameObject (engine `WorldPanel.HAlignment`). */
export enum HAlignment {
  /** The GameObject is at the panel's left edge. */
  Left = 1,
  /** The GameObject is at the panel's horizontal centre. */
  Center = 2,
  /** The GameObject is at the panel's right edge. */
  Right = 3,
}

/** Vertical anchor of a world panel's rect around its GameObject (engine `WorldPanel.VAlignment`). */
export enum VAlignment {
  /** The GameObject is at the panel's top edge. */
  Top = 1,
  /** The GameObject is at the panel's vertical centre. */
  Center = 2,
  /** The GameObject is at the panel's bottom edge. */
  Bottom = 3,
}

/** World units per panel pixel at scale 1 (engine `ScenePanelObject.ScreenToWorldScale`). */
export const SCREEN_TO_WORLD_SCALE = 0.05;

/**
 * Panel-to-object axes: panel space is rotated into the GameObject's space and scaled by
 * {@link SCREEN_TO_WORLD_SCALE}. the engine's matrix uses `Rotation.From( 0, 90, 90 )` with its UI's y-down vertices
 * flipped on the GPU; the net mapping (the one its WorldPanel gizmo draws with, and the one captures show) is
 * `Rotation.From( 0, 90, -90 )`: panel right is the object's left (+Y) and panel down is the object's down (-Z),
 * so an unrotated panel reads correctly from in front (+X).
 */
const PANEL_AXES = (() => {
  const r = Rotation.from(0, 90, -90);
  return {
    x: r.rotate(new Vector3(1, 0, 0)).mul(SCREEN_TO_WORLD_SCALE),
    y: r.rotate(new Vector3(0, 1, 0)).mul(SCREEN_TO_WORLD_SCALE),
    z: r.rotate(new Vector3(0, 0, 1)).mul(SCREEN_TO_WORLD_SCALE),
  };
})();

/**
 * The root panel of a WorldPanel (engine `Sandbox.UI.WorldPanel`), drawn in 3D. like the engine it has a UI scale of 2:
 * it lays out at its bounds divided by {@link scale} and every length draws {@link scale} times larger, so text and
 * borders in a world panel are twice their stylesheet size in panel pixels.
 */
export class WorldRootPanel extends RootPanel {
  /** The panel's rect in panel pixels, relative to its GameObject (engine `PanelBounds`). */
  panelBounds = new Rect(-500, -500, 1000, 1000);

  /** World panels draw at twice their layout size (the engine's default for `WorldPanel.Scale`). */
  override scale = 2;

  /** Last bounds size written to the element. */
  private writtenSize = new Vector2(-1, -1);

  /** This root draws in the world. */
  override get isWorldPanel(): boolean {
    return true;
  }

  /** A world root, styled as a world panel. */
  constructor() {
    super();
    this.element.classList.add("vast-world-panel");
  }

  /** Lay out at the bounds divided by the scale (engine `PreLayout`); the screen size never rescales a world panel. */
  protected override updateScale(): void {
    const bounds = this.panelBounds;
    const scale = this.scale || 1;
    if (this.writtenSize.x === bounds.width / scale && this.writtenSize.y === bounds.height / scale)
      return;

    this.writtenSize = new Vector2(bounds.width / scale, bounds.height / scale);
    this.element.style.width = `${bounds.width / scale}px`;
    this.element.style.height = `${bounds.height / scale}px`;
  }
}

/**
 * Renders the PanelComponents on its GameObject flat in the 3D world (engine `WorldPanel`), exactly where engine draws
 * it: panel pixels are {@link SCREEN_TO_WORLD_SCALE} world units, oriented by the GameObject. Where the browser has
 * the HTML-in-Canvas API the panel's DOM is drawn into a mipmapped texture and the renderer draws that on the panel's
 * quad in 3D, so it stays smooth seen small or at a grazing angle (see {@link WorldPanelTextures}); otherwise the DOM
 * element sits in a CSS 3D layer over the game canvas, transformed every frame by the camera's view and projection.
 * Either way the browser hit-tests the panel where it is drawn, panels sort by depth among themselves, and scene
 * geometry nearer than a panel hides it like the engine's depth test.
 */
@register("Sandbox.WorldPanel", { title: "World Panel", icon: "panorama_horizontal", category: "UI" })
export class WorldPanel extends Component implements RootPanelComponent, TexturedPanel {
  /** Resolution multiplier: the panel lays out at `panelSize / renderScale` and is scaled up to match. */
  @property renderScale = 1;

  /** Face the camera every frame. */
  @property lookAtCamera = false;

  /** The panel's size in panel pixels. */
  @property panelSize = new Vector2(512, 512);

  /** Whether scene lighting affects the panel (not supported in the browser; kept for data). */
  @property lighting = false;

  /** Horizontal anchor around the GameObject. */
  @property({ enum: HAlignment }) horizontalAlign: HAlignment = HAlignment.Center;

  /** Vertical anchor around the GameObject. */
  @property({ enum: VAlignment }) verticalAlign: VAlignment = VAlignment.Center;

  /** How far away the panel takes input (kept for data; the DOM takes input at any distance). */
  @property interactionRange = 1000;

  /**
   * Render layers (engine `Renderer.RenderOptions`; a WorldPanel is a Renderer there). The overlay layer draws over
   * the scene instead of being hidden by nearer geometry; with neither the game nor the overlay layer it is not drawn.
   */
  @property({ kind: "value", codec: RenderOptions.codec, group: "Advanced Rendering", optional: true }) renderOptions = new RenderOptions();

  /** World units per panel pixel at scale 1 (engine `WorldPanel.ScreenToWorldScale`). */
  static readonly screenToWorldScale = SCREEN_TO_WORLD_SCALE;

  /** Marks this as a root panel component. */
  readonly _isRootPanelComponent = true as const;

  /** The root panel while enabled. */
  private root: WorldRootPanel | null = null;

  /** The matrix last written to the root element, to skip unchanged frames. */
  private readonly written = new Float64Array(16);

  /** World-space corners of the placed panel (origin, right, down, right and down), for occlusion. */
  readonly occlusionCorners = new Float64Array(12);

  /** Whether the panel was placed in front of the camera on its last update. */
  occlusionVisible = false;

  /** Width of the root's border box in CSS pixels, as of the last placement. */
  layoutWidth = 0;

  /** Height of the root's border box in CSS pixels, as of the last placement. */
  layoutHeight = 0;

  /** @internal Root border box to canvas CSS pixels as last given to the browser's hit testing (textured path). */
  readonly _hitMatrix = new Float64Array(16).fill(Number.NaN);

  /** @internal Whether {@link _hitMatrix} changed since it was last given to the browser. */
  _hitChanged = false;

  /** @internal Whether the browser currently hit-tests the root (textured path). */
  _hitTested = false;

  /** @internal Squared distance from the camera this frame, for hit-test order. */
  _distance = 0;

  /** The root's element, drawn into the panel's texture on the textured path. */
  get drawElement(): HTMLElement | null {
    return this.root?.element ?? null;
  }

  /** Whether the panel is in the overlay layer, drawn over scene geometry rather than hidden by it. */
  get occlusionOverlay(): boolean {
    return this.renderOptions.overlay;
  }

  /** The root panel PanelComponents attach to. */
  getPanel(): Panel | null {
    if (typeof document === "undefined" || !this.active)
      return null;

    if (!this.root || !this.root.isValid) {
      this.root = new WorldRootPanel();
      this.root.gameObject = this.gameObject;
      WorldLayer.add(this);
    }

    return this.root;
  }

  /** Create the root and re-attach PanelComponents. */
  protected override onEnabled(): void {
    this.getPanel();
    ensureParentPanels(this.gameObject);
  }

  /** Delete the root. */
  protected override onDisabled(): void {
    WorldLayer.remove(this);
    this.root?.delete(true);
    this.root = null;
  }

  /** The rect of the panel around its GameObject, in panel pixels (engine `CalculateRect`). */
  calculateRect(): Rect {
    const size = this.panelSize;
    let x = 0;
    let y = 0;
    if (this.horizontalAlign === HAlignment.Center)
      x -= size.x * 0.5;
    else if (this.horizontalAlign === HAlignment.Right)
      x -= size.x;

    if (this.verticalAlign === VAlignment.Center)
      y -= size.y * 0.5;
    else if (this.verticalAlign === VAlignment.Bottom)
      y -= size.y;

    const scale = this.renderScale || 1;
    return new Rect(x / scale, y / scale, size.x / scale, size.y / scale);
  }

  /**
   * @internal Place the root for this frame's camera. `m` receives the camera-relative panel matrix (column-major:
   * panel right, panel down, normal, origin). Scalar math, so a static camera and panel cost no allocations. With
   * `writeCss` false (the textured path) only the matrix, corners and visibility flag are updated, not the element.
   */
  _place(camera: CameraComponent, forward: Vector3, m: Float64Array, writeCss = true): void {
    const root = this.root;
    if (!root || !root.isValid)
      return;

    const bounds = this.boundsFor(root);
    const cameraPosition = camera.worldPosition;
    const position = this.worldPosition;
    const rotation = this.lookAtCamera ? Rotation.lookAt(cameraPosition.sub(position), camera.worldRotation.up) : this.worldRotation;
    const scale = this.worldScale;
    const renderScale = this.renderScale || 1;
    // The element's own pixels are layout pixels: one is `root.scale` panel pixels.
    const uiScale = root.scale || 1;
    const sx = scale.x * renderScale * uiScale;
    const sy = scale.y * renderScale * uiScale;
    const sz = scale.z * renderScale * uiScale;

    rotateInto(rotation, PANEL_AXES.x.x * sx, PANEL_AXES.x.y * sy, PANEL_AXES.x.z * sz, m, 0);
    rotateInto(rotation, PANEL_AXES.y.x * sx, PANEL_AXES.y.y * sy, PANEL_AXES.y.z * sz, m, 4);
    rotateInto(rotation, PANEL_AXES.z.x * sx, PANEL_AXES.z.y * sy, PANEL_AXES.z.z * sz, m, 8);
    m[3] = 0; m[7] = 0; m[11] = 0; m[15] = 1;
    const left = bounds.left / uiScale;
    const top = bounds.top / uiScale;
    m[12] = position.x - cameraPosition.x + m[0] * left + m[4] * top;
    m[13] = position.y - cameraPosition.y + m[1] * left + m[5] * top;
    m[14] = position.z - cameraPosition.z + m[2] * left + m[6] * top;

    // Hide panels entirely behind the camera (CSS perspective would mirror them) or whose children are all display:none.
    const near = Math.max(1, camera.zNear);
    const w = bounds.width / uiScale;
    const h = bounds.height / uiScale;
    const d0 = m[12] * forward.x + m[13] * forward.y + m[14] * forward.z;
    const dx = (m[0] * forward.x + m[1] * forward.y + m[2] * forward.z) * w;
    const dy = (m[4] * forward.x + m[5] * forward.y + m[6] * forward.z) * h;
    const behind = d0 < near && d0 + dx < near && d0 + dy < near && d0 + dx + dy < near;
    let allChildrenHidden = root.children.length > 0;
    for (let i = 0; i < root.children.length; i++) {
      if (root.children[i].element.style.display !== "none") {
        allChildrenHidden = false;
        break;
      }
    }
    const hidden = behind || allChildrenHidden;
    this.occlusionVisible = !hidden;
    this.layoutWidth = w;
    this.layoutHeight = h;
    if (!hidden)
      this.writeCorners(cameraPosition, m, w, h);

    if (!writeCss)
      return;

    const visibility = hidden ? "hidden" : "";
    if (root.element.style.visibility !== visibility)
      root.element.style.visibility = visibility;

    if (hidden)
      return;

    let changed = false;
    for (let i = 0; i < 16; i++) {
      if (this.written[i] !== m[i]) {
        changed = true;
        break;
      }
    }

    if (!changed)
      return;

    this.written.set(m);
    root.element.style.transform = cssMatrix(m);
  }

  /** Store the placed panel's world-space corners from the camera-relative matrix and its size in layout pixels. */
  private writeCorners(camera: Vector3, m: Float64Array, w: number, h: number): void {
    const c = this.occlusionCorners;
    const ox = m[12] + camera.x;
    const oy = m[13] + camera.y;
    const oz = m[14] + camera.z;
    const rx = m[0] * w, ry = m[1] * w, rz = m[2] * w;
    const dx = m[4] * h, dy = m[5] * h, dz = m[6] * h;
    c[0] = ox; c[1] = oy; c[2] = oz;
    c[3] = ox + rx; c[4] = oy + ry; c[5] = oz + rz;
    c[6] = ox + dx; c[7] = oy + dy; c[8] = oz + dz;
    c[9] = ox + rx + dx; c[10] = oy + ry + dy; c[11] = oz + rz + dz;
  }

  /** The root's bounds for the current settings, updating the root only when they change. */
  private boundsFor(root: WorldRootPanel): Rect {
    const size = this.panelSize;
    const key = this.boundsKey;
    if (key.size !== size || key.h !== this.horizontalAlign || key.v !== this.verticalAlign || key.scale !== this.renderScale) {
      key.size = size;
      key.h = this.horizontalAlign;
      key.v = this.verticalAlign;
      key.scale = this.renderScale;
      root.panelBounds = this.calculateRect();
    }

    return root.panelBounds;
  }

  /** The settings {@link boundsFor} last computed bounds for. */
  private readonly boundsKey = { size: null as Vector2 | null, h: 0, v: 0, scale: 0 };

  /** @internal The root, when it exists. */
  get _root(): WorldRootPanel | null {
    return this.root;
  }

  /** @internal Forget what was written to the root, after it moved between the CSS layer and the textured canvas. */
  _resetPlacement(): void {
    this.written.fill(Number.NaN);
    this._hitMatrix.fill(Number.NaN);
    this._hitTested = false;
  }
}

/** `out = a * b` for column-major 4x4 matrices (`b` applied first). */
function multiply4(a: Float64Array, b: Float64Array, out: Float64Array): void {
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4], b1 = b[col * 4 + 1], b2 = b[col * 4 + 2], b3 = b[col * 4 + 3];
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
}

/**
 * The CSS `perspective` of a `width` by `height` container with its origin at the centre, times `camera` (the camera
 * element's matrix), into `out`: what the world layer's container and camera element apply to a panel. A point
 * (x, y, z) maps to (x - z w / 2d, y - z h / 2d, z, 1 - z / d) before the camera.
 */
export function perspectiveTimesCamera(width: number, height: number, perspective: number, camera: Float64Array, out: Float64Array): void {
  const scratch = perspectiveScratch;
  scratch.fill(0);
  scratch[0] = 1;
  scratch[5] = 1;
  scratch[8] = -width / (2 * perspective);
  scratch[9] = -height / (2 * perspective);
  scratch[10] = 1;
  scratch[11] = -1 / perspective;
  scratch[15] = 1;
  multiply4(scratch, camera, out);
}

/** Scratch for {@link perspectiveTimesCamera}. */
const perspectiveScratch = new Float64Array(16);

/** `m = m * translate(x, y)` for a column-major 4x4, in place. */
function translateColumns(m: Float64Array, x: number, y: number): void {
  m[12] += m[0] * x + m[4] * y;
  m[13] += m[1] * x + m[5] * y;
  m[14] += m[2] * x + m[6] * y;
  m[15] += m[3] * x + m[7] * y;
}

/**
 * `out = projection * panel`: the panel root's border box (CSS pixels) to the container's CSS pixels, the transform
 * the browser hit-tests a textured panel's element with.
 */
export function panelToScreen(projection: Float64Array, panel: Float64Array, out: Float64Array): void {
  multiply4(projection, panel, out);
}

/** Rotate (x, y, z) by `q` into `out[offset..offset+2]` (Rotation.rotate without allocating). */
function rotateInto(q: Rotation, x: number, y: number, z: number, out: Float64Array, offset: number): void {
  const tx = 2 * (q.y * z - q.z * y);
  const ty = 2 * (q.z * x - q.x * z);
  const tz = 2 * (q.x * y - q.y * x);
  out[offset] = x + q.w * tx + (q.y * tz - q.z * ty);
  out[offset + 1] = y + q.w * ty + (q.z * tx - q.x * tz);
  out[offset + 2] = z + q.w * tz + (q.x * ty - q.y * tx);
}

/** `matrix3d(...)` for a column-major 4x4. */
function cssMatrix(m: Float64Array): string {
  let text = "matrix3d(";
  for (let i = 0; i < 16; i++)
    text += (i ? "," : "") + (Math.abs(m[i]) < 1e-10 ? 0 : m[i]);

  return text + ")";
}

/**
 * Where world panels live in the DOM, and their per-frame placement. Textured (where the browser has the
 * HTML-in-Canvas API, see {@link WorldPanelTextures}): the roots are drawable children of a canvas over the game view,
 * laid out and hit-tested by the browser at the projective transform each frame gives them, and drawn by the renderer.
 * Otherwise (CSS): a perspective container covering the game view and a camera element whose transform is the scene
 * camera's view, so each panel only needs its own world matrix and the browser projects, depth-sorts and hit-tests
 * them. The path is chosen every frame, so panels move to CSS if the textured path is unavailable or fails.
 */
const WorldLayer = {
  /** Enabled world panels. */
  panels: new Set<WorldPanel>(),

  /** The perspective container (CSS path). */
  container: null as HTMLDivElement | null,

  /** The camera element panels are children of (CSS path). */
  camera: null as HTMLDivElement | null,

  /** Whether panels are on the textured path. */
  textured: false,

  /** Unsubscribes the per-frame update. */
  stop: null as (() => void) | null,

  /** The camera used last frame per scene, revalidated each frame. */
  cameras: new WeakMap<Scene, CameraComponent>(),

  /** Scratch camera matrix. */
  matrix: new Float64Array(16),

  /** Scratch panel matrix. */
  panelMatrix: new Float64Array(16),

  /** Perspective times camera, CSS pixels (textured path). */
  projection: new Float64Array(16),

  /** Scratch panel-to-screen matrix (textured path). */
  screenMatrix: new Float64Array(16),

  /** Hit-test transform handed to the browser (copied by it, so reused). */
  hitTransform: { is2D: false, m11: 1, m12: 0, m13: 0, m14: 0, m21: 0, m22: 1, m23: 0, m24: 0, m31: 0, m32: 0, m33: 1, m34: 0, m41: 0, m42: 0, m43: 0, m44: 1 } as DOMMatrixInit,

  /** Hit-tested panels this frame, back to front (reused). */
  order: [] as WorldPanel[],

  /** Last frame's {@link order}. */
  lastOrder: [] as WorldPanel[],

  /** Camera matrix written last. */
  cameraWritten: "",

  /** Perspective written last. */
  perspectiveWritten: "",

  /** The textured path's canvas size, read again only after a resize (reading it forces a style and layout pass). */
  canvasSize: new ElementSize(),

  /** The CSS path's container size, likewise. */
  containerSize: new ElementSize(),

  /** Register a world panel and mount its root. */
  add(panel: WorldPanel): void {
    this.panels.add(panel);
    WorldOcclusion.panels.add(panel);
    WorldPanelTextures.add(panel);
    this.mount(panel);
    this.stop ??= UISystem.afterTick(() => this.update());
  },

  /** Forget a world panel. */
  remove(panel: WorldPanel): void {
    this.panels.delete(panel);
    WorldOcclusion.panels.delete(panel);
    WorldPanelTextures.remove(panel);
    panel.occlusionVisible = false;
    if (this.panels.size === 0) {
      WorldOcclusion.detach();
      WorldPanelTextures.detach();
      this.stop?.();
      this.stop = null;
    }
  },

  /** Put a panel's root under the current path's parent element. */
  mount(panel: WorldPanel): void {
    const root = panel._root;
    if (!root)
      return;

    const element = root.element;
    if (this.textured) {
      const canvas = WorldPanelTextures.ensureCanvas(ScreenPanel.host());
      if (element.parentElement === canvas)
        return;

      // A drawable element is drawn with its own transform; the projection goes to hit testing instead.
      element.style.transform = "";
      element.style.visibility = "";
      panel._resetPlacement();
      WorldPanelTextures.mount(panel, element, canvas);
      return;
    }

    this.ensureElements();
    if (element.parentElement === this.camera)
      return;

    element.removeAttribute("drawable");
    WorldPanelTextures.release(panel);
    panel._resetPlacement();
    root.mount(this.camera!);
  },

  /** Switch every panel to the textured or the CSS path. */
  setTextured(textured: boolean): void {
    this.textured = textured;
    if (textured) {
      WorldOcclusion.detach();
      this.container?.remove();
      this.container = null;
      this.camera = null;
      this.cameraWritten = "";
      this.perspectiveWritten = "";
    } else {
      WorldPanelTextures.detach();
    }

    this.lastOrder.length = 0;
    for (const panel of this.panels)
      this.mount(panel);
  },

  /** Create the CSS layer elements in the UI host, under the screen panels. */
  ensureElements(): void {
    if (this.container && this.container.isConnected)
      return;

    const host = ScreenPanel.host();
    const container = document.createElement("div");
    container.className = "vast-world-layer";
    const camera = document.createElement("div");
    camera.className = "vast-world-camera";
    container.appendChild(camera);
    host.insertBefore(container, host.firstChild);
    this.container = container;
    this.camera = camera;
    this.cameraWritten = "";
    this.perspectiveWritten = "";
  },

  /** The main camera of `scene` (highest priority), cached while it stays valid. */
  mainCamera(scene: Scene): CameraComponent | null {
    const cached = this.cameras.get(scene);
    if (cached && cached.isValid && cached.active && cached.isMainCamera)
      return cached;

    let best: CameraComponent | null = null;
    for (const camera of scene.getAllComponents(CameraComponent, false)) {
      if (camera.isMainCamera && (!best || camera.priority > best.priority))
        best = camera;
    }

    if (best)
      this.cameras.set(scene, best);

    return best;
  },

  /** The camera world panels are drawn with this frame: the main camera of the first panel's scene that has one. */
  activeCamera(): CameraComponent | null {
    for (const panel of this.panels) {
      const scene = panel.scene;
      if (scene) {
        const camera = this.mainCamera(scene);
        if (camera)
          return camera;
      }
    }

    return null;
  },

  /** Vertical field of view in degrees for a `width` by `height` view. */
  verticalFov(camera: CameraComponent, width: number, height: number): number {
    const aspect = width / Math.max(1, height);
    return camera.fovAxis === FovAxis.Vertical ? camera.fieldOfView : (2 * Math.atan(Math.tan((camera.fieldOfView * Math.PI) / 360) / aspect) * 180) / Math.PI;
  },

  /**
   * The camera element's matrix into {@link matrix}: world (camera-relative) to CSS, right = -left, down = -up, toward
   * the viewer = -forward; then the eye at the perspective distance in front of the screen centre.
   */
  writeCameraMatrix(camera: CameraComponent, width: number, height: number, perspective: number): void {
    const rotation = camera.worldRotation;
    const f = rotation.forward;
    const l = rotation.left;
    const u = rotation.up;
    const c = this.matrix;
    c[0] = -l.x; c[1] = -u.x; c[2] = -f.x; c[3] = 0;
    c[4] = -l.y; c[5] = -u.y; c[6] = -f.y; c[7] = 0;
    c[8] = -l.z; c[9] = -u.z; c[10] = -f.z; c[11] = 0;
    c[12] = width / 2; c[13] = height / 2; c[14] = perspective; c[15] = 1;
  },

  /** Whether `camera` draws a panel: it is the panel's scene's main camera and its render tags pass the panel. */
  drawnBy(panel: WorldPanel, camera: CameraComponent, tags: RenderTagFilter | null): boolean {
    // Engine draws a world panel as a scene object tagged like its GameObject, so the camera's render tags filter it;
    // its render options can take it out of both the game and the overlay layer.
    if (panel.renderOptions.excludesGameLayer)
      return false;

    return !(panel.scene && this.mainCamera(panel.scene) !== camera) && !(tags && !tags.passes(panel.gameObject));
  },

  /** Place every panel for this frame's camera, on the current path. */
  update(): void {
    const textured = WorldPanelTextures.available;
    if (textured !== this.textured)
      this.setTextured(textured);

    if (this.textured)
      this.updateTextured();
    else
      this.updateCss();
  },

  /** Textured path: hand each root's projective transform to the browser's hit testing; the renderer draws them. */
  updateTextured(): void {
    const canvas = WorldPanelTextures.ensureCanvas(ScreenPanel.host());
    const camera = this.activeCamera();
    WorldPanelTextures.update(camera !== null);
    if (!camera) {
      for (const panel of this.panels) {
        panel.occlusionVisible = false;
        this.clearHitTest(panel);
      }

      return;
    }

    const canvasSize = this.canvasSize.read(canvas);
    const width = canvasSize.width || window.innerWidth;
    const height = canvasSize.height || window.innerHeight;
    const perspective = height / 2 / Math.tan((this.verticalFov(camera, width, height) * Math.PI) / 360);
    this.writeCameraMatrix(camera, width, height, perspective);
    perspectiveTimesCamera(width, height, perspective, this.matrix, this.projection);

    const forward = camera.worldRotation.forward;
    const cameraPosition = camera.worldPosition;
    const tags = RenderTagFilter.forCamera(camera);
    const order = this.order;
    order.length = 0;
    for (const panel of this.panels) {
      const root = panel._root;
      if (!root)
        continue;

      this.mount(panel);
      if (!this.drawnBy(panel, camera, tags)) {
        panel.occlusionVisible = false;
        this.clearHitTest(panel);
        continue;
      }

      panel._place(camera, forward, this.panelMatrix, false);
      // Opacity and a translation of the panel's content are applied when drawing; invisible panels take no input.
      const composited = WorldPanelTextures.composite(panel);
      if (!panel.occlusionVisible || (composited && composited.alpha <= 0)) {
        this.clearHitTest(panel);
        continue;
      }

      const screen = this.screenMatrix;
      panelToScreen(this.projection, this.panelMatrix, screen);
      if (composited && (composited.offsetX !== 0 || composited.offsetY !== 0))
        translateColumns(screen, composited.offsetX, composited.offsetY);
      const hit = panel._hitMatrix;
      for (let i = 0; i < 16; i++) {
        if (hit[i] !== screen[i]) {
          hit.set(screen);
          panel._hitChanged = true;
          break;
        }
      }

      const c = panel.occlusionCorners;
      const cx = (c[0] + c[9]) * 0.5 - cameraPosition.x;
      const cy = (c[1] + c[10]) * 0.5 - cameraPosition.y;
      const cz = (c[2] + c[11]) * 0.5 - cameraPosition.z;
      panel._distance = cx * cx + cy * cy + cz * cz;
      order.push(panel);
    }

    // The browser hit-tests the most recently updated element first, so nearer panels go last.
    order.sort(fartherFirst);
    const last = this.lastOrder;
    let reordered = order.length !== last.length;
    for (let i = 0; !reordered && i < order.length; i++)
      reordered = order[i] !== last[i];

    for (const panel of order) {
      if (!reordered && !panel._hitChanged && panel._hitTested)
        continue;

      const element = panel.drawElement;
      if (!element)
        continue;

      const m = panel._hitMatrix;
      const t = this.hitTransform;
      t.m11 = m[0]; t.m12 = m[1]; t.m13 = m[2]; t.m14 = m[3];
      t.m21 = m[4]; t.m22 = m[5]; t.m23 = m[6]; t.m24 = m[7];
      t.m31 = m[8]; t.m32 = m[9]; t.m33 = m[10]; t.m34 = m[11];
      t.m41 = m[12]; t.m42 = m[13]; t.m43 = m[14]; t.m44 = m[15];
      WorldPanelTextures.setGeometry(element, t, !reordered);
      panel._hitChanged = false;
      panel._hitTested = true;
    }

    last.length = 0;
    for (const panel of order)
      last.push(panel);
  },

  /** Stop the browser hit-testing a textured panel. */
  clearHitTest(panel: WorldPanel): void {
    if (!panel._hitTested)
      return;

    const element = panel.drawElement;
    if (element)
      WorldPanelTextures.clearGeometry(element);

    panel._hitTested = false;
    panel._hitMatrix.fill(Number.NaN);
  },

  /** CSS path: write the camera transform and every panel's matrix. */
  updateCss(): void {
    this.ensureElements();
    const container = this.container;
    const cameraElement = this.camera;
    if (!container || !cameraElement)
      return;

    const camera = this.activeCamera();
    if (container.parentElement)
      WorldOcclusion.update(container.parentElement, container, camera !== null);

    if (!camera) {
      container.style.visibility = "hidden";
      return;
    }

    container.style.visibility = "";
    const containerSize = this.containerSize.read(container);
    const width = containerSize.width || window.innerWidth;
    const height = containerSize.height || window.innerHeight;
    const perspective = height / 2 / Math.tan((this.verticalFov(camera, width, height) * Math.PI) / 360);

    const perspectiveText = `${perspective}px`;
    if (perspectiveText !== this.perspectiveWritten) {
      this.perspectiveWritten = perspectiveText;
      container.style.perspective = perspectiveText;
    }

    this.writeCameraMatrix(camera, width, height, perspective);
    const cameraText = cssMatrix(this.matrix);
    if (cameraText !== this.cameraWritten) {
      this.cameraWritten = cameraText;
      cameraElement.style.transform = cameraText;
    }

    const forward = camera.worldRotation.forward;
    const tags = RenderTagFilter.forCamera(camera);
    for (const panel of this.panels) {
      const root = panel._root;
      if (!root)
        continue;

      this.mount(panel);
      if (!this.drawnBy(panel, camera, tags)) {
        root.element.style.visibility = "hidden";
        panel.occlusionVisible = false;
        continue;
      }

      panel._place(camera, forward, this.panelMatrix);
    }
  },
};

/** Hit-test order for {@link WorldLayer.order}: the game layer, then the overlay layer, each back to front. */
function fartherFirst(a: WorldPanel, b: WorldPanel): number {
  return (a.occlusionOverlay ? 1 : 0) - (b.occlusionOverlay ? 1 : 0) || b._distance - a._distance;
}
