import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  AmbientLight,
  CameraComponent,
  Color,
  ComponentFlags,
  DirectionalLight,
  GameObjectFlags,
  MathX,
  ParticleEffect,
  PointLight,
  Rotation,
  SoundPointComponent,
  SpotLight,
  Vector3,
  VolumetricFogVolume,
  type Component,
  type GameObject,
  type Scene,
} from "@radianengine/engine";
import { editor } from "../state/editor.ts";
import type { EditorDocument } from "../state/document.ts";
import type { EditorCamera } from "../viewport/editor-camera.ts";
import type { CameraPreviewRenderer, ViewportRenderer } from "../viewport/render-bridge.ts";
import { IconColors } from "./icons.ts";
import "./viewport-overlays.css";

/** CSS width of the live Picture-in-Picture camera preview canvas (16:9). */
export const CAMERA_PREVIEW_WIDTH = 272;

/** CSS height of the live Picture-in-Picture camera preview canvas (16:9). */
export const CAMERA_PREVIEW_HEIGHT = 153;

/** Margin in CSS pixels beyond the viewport edges before a projected icon badge is culled. */
const VIEWPORT_EDGE_MARGIN = 36;

/** Distance in world units where unselected component badges start fading gently. */
const BADGE_FADE_NEAR = 3000;

/** Distance in world units where unselected component badges reach their minimum opacity. */
const BADGE_FADE_FAR = 20000;

/** Minimum opacity for very distant unselected badges that remain in front of the camera. */
const BADGE_MIN_OPACITY = 0.36;

/** Fallback CSS colors for component anchor badges when a component uses its default neutral tint. */
const BADGE_DEFAULTS = {
  camera: IconColors.camera,
  light: IconColors.light,
  ambient: "#8cb9f5",
  fog: "#7dd3e8",
  audio: "#5cc9a7",
  effect: IconColors.effect,
} as const;

/** A single 2D screen-space component badge projected from a scene GameObject. */
export interface ProjectedViewportIcon {
  /** Stable GameObject id (GUID string). */
  id: string;
  /** Scene GameObject represented by this badge. */
  go: GameObject;
  /** Display name of the GameObject. */
  name: string;
  /** Human-readable component kind label (e.g. "Camera", "Point Light"). */
  kind: string;
  /** Material Symbols glyph name. */
  icon: string;
  /** CSS color for the icon glyph. */
  color: string;
  /** Projected horizontal position in viewport CSS pixels. */
  x: number;
  /** Projected vertical position in viewport CSS pixels. */
  y: number;
  /** Distance from the editor camera to the object in world units. */
  distance: number;
  /** Suggested opacity in [0, 1], fading gently at extreme distances. */
  opacity: number;
  /** Whether this GameObject is currently in the editor selection. */
  selected: boolean;
}

/** Per-frame viewport state passed from the render loop to {@link ViewportOverlaySync}. */
export interface ViewportOverlayFrame {
  /** Scene currently rendered in the viewport. */
  scene: Scene;
  /** Active editor camera for this frame. */
  camera: EditorCamera;
  /** Active selection in the scene view. */
  selection: readonly GameObject[];
  /** Whether component gizmos are toggled on. */
  showGizmos: boolean;
  /** Whether the viewport is displaying the Game tab. */
  showGame: boolean;
  /** Whether a play session is currently active. */
  playing: boolean;
  /** Current document revision counter. */
  revision: number;
}

/** Imperative per-frame updater called directly from the viewport's requestAnimationFrame loop. */
export type ViewportOverlaySync = (frame: ViewportOverlayFrame) => void;

/** Props for {@link ViewportOverlays}. */
export interface ViewportOverlaysProps {
  /** Active open document, or null when no document is open. */
  doc: EditorDocument | null;
  /** True while play mode is running. */
  playing: boolean;
  /** True while the Game view tab is active. */
  showingGame: boolean;
  /** True while viewport gizmos are toggled on. */
  showGizmos: boolean;
  /** Primary viewport renderer used to create the secondary camera preview renderer. */
  viewportRenderer: ViewportRenderer | null;
  /** Flips to true once the primary viewport renderer has initialized. */
  rendererReady: boolean;
  /** Return the editor camera instance for a document. */
  getEditorCamera: (doc: EditorDocument) => EditorCamera;
  /** Frame a specific GameObject in the editor camera (triggered by badge double-click). */
  onFrameObject: (go: GameObject) => void;
  /** Ref populated with the per-frame RAF sync callback (zero Preact re-renders per frame). */
  syncRef: { current: ViewportOverlaySync | null };
}

/** Unprojected anchor descriptor extracted from a scene GameObject. */
interface ViewportIconAnchor {
  id: string;
  go: GameObject;
  name: string;
  kind: string;
  icon: string;
  color: string;
}

/** Convert an engine Color tint into a readable CSS rgb() color, falling back for neutral or near-black colors. */
function tintColorToCss(color: Color | null | undefined, fallback: string, treatNeutralAsFallback = true): string {
  if (!color)
    return fallback;

  let r = Math.max(0, color.r);
  let g = Math.max(0, color.g);
  let b = Math.max(0, color.b);
  const peak = Math.max(r, g, b);
  if (!Number.isFinite(peak) || peak < 0.05)
    return fallback;

  if (peak > 1) {
    r /= peak;
    g /= peak;
    b /= peak;
  }

  if (treatNeutralAsFallback) {
    const spread = Math.max(r, g, b) - Math.min(r, g, b);
    if (spread < 0.03 && peak > 0.45)
      return fallback;
  }

  const normalizedPeak = Math.max(r, g, b);
  if (normalizedPeak < 0.58) {
    const boost = 0.58 / normalizedPeak;
    r = Math.min(1, r * boost);
    g = Math.min(1, g * boost);
    b = Math.min(1, b * boost);
  }

  return `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;
}

/** Priority rank and visual spec for a single component, or null if it does not produce a viewport anchor badge. */
function classifyAnchorComponent(component: Component): { priority: number; kind: string; icon: string; color: string } | null {
  if (!component.enabled || component.isDestroyed || (component.flags & ComponentFlags.Hidden) !== 0)
    return null;

  if (component instanceof CameraComponent)
    return { priority: 0, kind: "Camera", icon: "videocam", color: BADGE_DEFAULTS.camera };

  if (component instanceof DirectionalLight)
    return { priority: 1, kind: "Directional Light", icon: "light_mode", color: tintColorToCss(component.lightColor, BADGE_DEFAULTS.light) };

  if (component instanceof PointLight)
    return { priority: 2, kind: "Point Light", icon: "lightbulb", color: tintColorToCss(component.lightColor, BADGE_DEFAULTS.light) };

  if (component instanceof SpotLight)
    return { priority: 3, kind: "Spot Light", icon: "flashlight_on", color: tintColorToCss(component.lightColor, BADGE_DEFAULTS.light) };

  if (component instanceof AmbientLight)
    return { priority: 4, kind: "Ambient Light", icon: "wb_twilight", color: tintColorToCss(component.color, BADGE_DEFAULTS.ambient) };

  if (component instanceof VolumetricFogVolume)
    return { priority: 5, kind: "Volumetric Fog", icon: "foggy", color: tintColorToCss(component.color, BADGE_DEFAULTS.fog) };

  if (component instanceof SoundPointComponent)
    return { priority: 6, kind: "Sound Point", icon: "volume_up", color: BADGE_DEFAULTS.audio };

  if (component instanceof ParticleEffect)
    return { priority: 7, kind: "Particle Effect", icon: "auto_awesome", color: BADGE_DEFAULTS.effect };

  return null;
}

/** Collect visible scene GameObjects that carry a supported viewport gizmo anchor component. */
function collectViewportIconAnchors(root: GameObject): ViewportIconAnchor[] {
  const anchors: ViewportIconAnchor[] = [];

  const visit = (go: GameObject) => {
    if (!go.isValid || !go.active)
      return;

    if (!go.isScene) {
      if ((go.flags & GameObjectFlags.Hidden) !== 0)
        return;

      let best: { priority: number; kind: string; icon: string; color: string } | null = null;
      for (const component of go.components) {
        const match = classifyAnchorComponent(component);
        if (match && (!best || match.priority < best.priority)) {
          best = match;
          if (best.priority === 0)
            break;
        }
      }

      if (best) {
        anchors.push({
          id: go.id,
          go,
          name: go.name || best.kind,
          kind: best.kind,
          icon: best.icon,
          color: best.color,
        });
      }
    }

    for (const child of go.children)
      visit(child);
  };

  visit(root);
  return anchors;
}

/** Project one anchor into screen space, returning null when behind the camera or outside the viewport margin. */
function projectAnchor(
  anchor: ViewportIconAnchor,
  camera: EditorCamera,
  selected: boolean,
): ProjectedViewportIcon | null {
  if (!anchor.go.isValid || !anchor.go.active)
    return null;

  const world = anchor.go.worldPosition;
  const screen = camera.toScreen(world);
  if (!screen)
    return null;

  const width = camera.size.x;
  const height = camera.size.y;
  if (
    screen.x < -VIEWPORT_EDGE_MARGIN ||
    screen.x > width + VIEWPORT_EDGE_MARGIN ||
    screen.y < -VIEWPORT_EDGE_MARGIN ||
    screen.y > height + VIEWPORT_EDGE_MARGIN
  )
    return null;

  const distance = world.distance(camera.position);
  let opacity = 1;
  if (!selected) {
    if (distance > BADGE_FADE_NEAR) {
      const t = MathX.clamp((distance - BADGE_FADE_NEAR) / (BADGE_FADE_FAR - BADGE_FADE_NEAR), 0, 1);
      opacity = 1 - t * (1 - BADGE_MIN_OPACITY);
    }

    const edgeInset = Math.min(screen.x, width - screen.x, screen.y, height - screen.y);
    if (edgeInset < 0)
      opacity *= MathX.clamp(1 + edgeInset / VIEWPORT_EDGE_MARGIN, 0.15, 1);
  }

  return {
    id: anchor.id,
    go: anchor.go,
    name: anchor.name,
    kind: anchor.kind,
    icon: anchor.icon,
    color: anchor.color,
    x: screen.x,
    y: screen.y,
    distance,
    opacity,
    selected,
  };
}

/**
 * Collect and project clickable 2D viewport component gizmo icons for all visible Cameras, Lights,
 * Volumetric Fog Volumes, Sound Points, and Particle Effects in `scene`. Results are sorted back-to-front
 * with selected objects last so closer and selected badges naturally stack on top.
 */
export function projectViewportIcons(
  scene: GameObject,
  camera: EditorCamera,
  selection: readonly GameObject[] = [],
): ProjectedViewportIcon[] {
  const selectedSet = new Set(selection);
  const anchors = collectViewportIconAnchors(scene);
  const projected: ProjectedViewportIcon[] = [];

  for (const anchor of anchors) {
    const item = projectAnchor(anchor, camera, selectedSet.has(anchor.go));
    if (item)
      projected.push(item);
  }

  projected.sort((a, b) => {
    if (a.selected !== b.selected)
      return a.selected ? 1 : -1;
    return b.distance - a.distance;
  });

  return projected;
}

/**
 * Find the first enabled, non-destroyed {@link CameraComponent} on a valid active GameObject in `selection`.
 */
export function findSelectedCamera(selection: readonly GameObject[]): CameraComponent | null {
  for (const go of selection) {
    if (!go.isValid || !go.active || (go.flags & GameObjectFlags.Hidden) !== 0)
      continue;

    for (const component of go.components) {
      if (component instanceof CameraComponent && component.enabled && !component.isDestroyed)
        return component;
    }
  }

  return null;
}

/**
 * Move `target` (a CameraComponent or its GameObject) to match the current editor camera's world position and rotation.
 */
export function alignCameraToView(
  target: { worldPosition: Vector3; worldRotation: Rotation },
  view: Pick<EditorCamera, "position" | "rotation">,
): void {
  target.worldPosition = view.position;
  target.worldRotation = view.rotation;
}

/**
 * Snap the editor camera `view` to match `source`'s world position and rotation, placing its orbit pivot ahead of it.
 */
export function snapViewToCamera(
  view: Pick<EditorCamera, "position" | "angles" | "pivot">,
  source: { readonly worldPosition: Vector3; readonly worldRotation: Rotation },
  pivotDistance = 250,
): void {
  const rotation = source.worldRotation;
  view.position = source.worldPosition;
  view.angles = rotation.angles();
  view.pivot = source.worldPosition.add(rotation.forward.mul(Math.max(10, pivotDistance)));
}

/** Build a lightweight fingerprint of camera properties that affect the Picture-in-Picture render output. */
function cameraRenderKey(camera: CameraComponent, revision: number): string {
  const p = camera.worldPosition;
  const r = camera.worldRotation;
  const bg = camera.backgroundColor;
  return `${camera.id}|${revision}|${p.x.toFixed(2)},${p.y.toFixed(2)},${p.z.toFixed(2)}|${r.x.toFixed(4)},${r.y.toFixed(4)},${r.z.toFixed(4)},${r.w.toFixed(4)}|${camera.fieldOfView}|${camera.fovAxis}|${camera.zNear}|${camera.zFar}|${bg.r.toFixed(3)},${bg.g.toFixed(3)},${bg.b.toFixed(3)},${bg.a.toFixed(3)}|${camera.enablePostProcessing ? 1 : 0}`;
}

/**
 * Viewport overlay layer hosting clickable 2D screen-space component gizmo badges and the live
 * Picture-in-Picture camera preview card when a camera GameObject is selected in Edit mode.
 */
export function ViewportOverlays({
  doc,
  playing,
  showingGame,
  showGizmos,
  viewportRenderer,
  rendererReady,
  getEditorCamera,
  onFrameObject,
  syncRef,
}: ViewportOverlaysProps) {
  const revision = doc?.revision.value ?? 0;
  const selection = doc?.selection.value ?? [];
  const [collapsed, setCollapsed] = useState(false);
  const [previewUnavailable, setPreviewUnavailable] = useState(false);

  const badgeNodes = useRef(new Map<string, HTMLButtonElement>());
  const previewCanvas = useRef<HTMLCanvasElement | null>(null);
  const previewRenderer = useRef<CameraPreviewRenderer | null>(null);
  const previewFrame = useRef(0);
  const lastPreviewKey = useRef("");

  const showBadges = !!doc && showGizmos && !showingGame;
  const selectedCamera = useMemo(() => {
    if (!doc || playing || showingGame || doc.isPlaySession)
      return null;
    return findSelectedCamera(selection);
  }, [doc, playing, showingGame, selection, revision]);

  const showPreview = selectedCamera !== null;
  const selectedSet = useMemo(() => new Set(selection), [selection]);

  const anchors = useMemo(() => {
    if (!doc || !showBadges)
      return [];
    return collectViewportIconAnchors(doc.scene);
  }, [doc, showBadges, revision]);

  const anchorsRef = useRef(anchors);
  anchorsRef.current = anchors;
  const selectedCameraRef = useRef(selectedCamera);
  selectedCameraRef.current = selectedCamera;
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;

  /** Update badge DOM transforms directly without triggering a Preact render. */
  const syncBadges = (camera: EditorCamera, currentSelection: readonly GameObject[], badgesVisible: boolean) => {
    const nodes = badgeNodes.current;
    if (!badgesVisible) {
      for (const node of nodes.values())
        node.style.display = "none";
      return;
    }

    const sel = new Set(currentSelection);
    for (const anchor of anchorsRef.current) {
      const node = nodes.get(anchor.id);
      if (!node)
        continue;

      const isSelected = sel.has(anchor.go);
      const projected = projectAnchor(anchor, camera, isSelected);
      if (!projected) {
        node.style.display = "none";
        continue;
      }

      const px = Math.round(projected.x * 2) / 2;
      const py = Math.round(projected.y * 2) / 2;
      node.style.display = "";
      node.style.transform = `translate3d(${px}px, ${py}px, 0)`;
      node.style.opacity = projected.opacity.toFixed(3);
      node.style.zIndex = isSelected ? "3" : "1";
    }
  };

  // Position newly mounted or updated badges immediately before paint so they never flash at (0, 0).
  useLayoutEffect(() => {
    if (!doc || !showBadges)
      return;
    syncBadges(getEditorCamera(doc), selection, true);
  }, [doc, anchors, selection, showBadges]);

  // Manage the secondary WebGPU camera preview renderer lifecycle cleanly on select/deselect/collapse.
  useEffect(() => {
    if (!showPreview || collapsed) {
      previewRenderer.current?.dispose();
      previewRenderer.current = null;
      lastPreviewKey.current = "";
      setPreviewUnavailable(false);
      return;
    }

    const canvas = previewCanvas.current;
    if (!canvas || !rendererReady || !viewportRenderer?.createPreviewRenderer) {
      setPreviewUnavailable(rendererReady && !viewportRenderer?.createPreviewRenderer);
      return;
    }

    let cancelled = false;
    setPreviewUnavailable(false);
    void viewportRenderer.createPreviewRenderer(canvas).then((created) => {
      if (cancelled) {
        created?.dispose();
        return;
      }

      if (!created) {
        setPreviewUnavailable(true);
        return;
      }

      previewRenderer.current = created;
      lastPreviewKey.current = "";
      previewFrame.current = 0;
    });

    return () => {
      cancelled = true;
      previewRenderer.current?.dispose();
      previewRenderer.current = null;
      lastPreviewKey.current = "";
    };
  }, [showPreview, collapsed, rendererReady, viewportRenderer]);

  // Register the imperative per-frame callback invoked from Viewport's requestAnimationFrame loop.
  useEffect(() => {
    syncRef.current = (frame: ViewportOverlayFrame) => {
      syncBadges(frame.camera, frame.selection, frame.showGizmos && !frame.showGame);

      const preview = previewRenderer.current;
      const cam = selectedCameraRef.current;
      if (!preview || !cam || collapsedRef.current || frame.showGame || frame.playing)
        return;

      if (!cam.isValid || !cam.enabled || !cam.gameObject.active)
        return;

      const key = cameraRenderKey(cam, frame.revision);
      const changed = key !== lastPreviewKey.current;
      previewFrame.current++;

      if (changed || previewFrame.current % 2 === 0) {
        lastPreviewKey.current = key;
        preview.render(frame.scene, cam);
      }
    };

    return () => {
      syncRef.current = null;
    };
  }, [syncRef]);

  const onAlignToView = () => {
    if (!doc || !selectedCamera || !selectedCamera.isValid)
      return;

    const view = getEditorCamera(doc);
    doc.edit("Align Camera To View", () => {
      alignCameraToView(selectedCamera.gameObject, view);
    });
  };

  const onLookThrough = () => {
    if (!doc || !selectedCamera || !selectedCamera.isValid)
      return;

    snapViewToCamera(getEditorCamera(doc), selectedCamera);
  };

  const stopCardEvent = (e: Event) => {
    e.stopPropagation();
  };

  return (
    <>
      {showBadges && anchors.length > 0 && (
        <div class="viewport-icon-layer" aria-label="Viewport Component Gizmos">
          {anchors.map((anchor) => {
            const isSelected = selectedSet.has(anchor.go);
            return (
              <button
                key={anchor.id}
                type="button"
                class={`viewport-badge${isSelected ? " selected" : ""}`}
                style={{
                  display: "none",
                  "--badge-color": anchor.color,
                }}
                title={`${anchor.name} (${anchor.kind}) - Click to select, Double-click to frame`}
                aria-label={`${anchor.name} (${anchor.kind})`}
                aria-pressed={isSelected}
                ref={(el) => {
                  if (el)
                    badgeNodes.current.set(anchor.id, el);
                  else
                    badgeNodes.current.delete(anchor.id);
                }}
                onPointerDown={(e) => {
                  // Allow right/middle/Alt-drag camera navigation to pass through seamlessly.
                  if (e.button === 0 && !e.altKey)
                    e.stopPropagation();
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  if (e.altKey)
                    return;
                  editor.select([anchor.go], e.ctrlKey || e.shiftKey);
                }}
                onDblClick={(e) => {
                  e.stopPropagation();
                  if (e.altKey)
                    return;
                  editor.select([anchor.go], false);
                  onFrameObject(anchor.go);
                }}
              >
                <span class="viewport-badge-disc">
                  <span class="icon">{anchor.icon}</span>
                </span>
                <span class="viewport-badge-label">{anchor.name}</span>
              </button>
            );
          })}
        </div>
      )}

      {showPreview && selectedCamera && (
        <aside
          class={`camera-preview-card${collapsed ? " collapsed" : ""}`}
          aria-label={`Camera Preview: ${selectedCamera.gameObject.name}`}
          onPointerDown={stopCardEvent}
          onWheel={stopCardEvent}
          onKeyDown={stopCardEvent}
          onDblClick={stopCardEvent}
        >
          <div class="camera-preview-header">
            <span class="icon camera-preview-icon" style={{ color: IconColors.camera }}>videocam</span>
            <span class="camera-preview-title" title={selectedCamera.gameObject.name}>
              {selectedCamera.gameObject.name || "Camera"}
            </span>
            <div class="camera-preview-meta">
              {selectedCamera.isMainCamera && (
                <span class="camera-preview-pill main" title="Main Scene Camera">MAIN</span>
              )}
              <span class="camera-preview-pill">
                {selectedCamera.orthographic ? "ORTHO" : `FOV ${Math.round(selectedCamera.fieldOfView)}°`}
              </span>
            </div>
            <div class="camera-preview-actions">
              <button
                type="button"
                class="camera-preview-btn"
                title="Align Camera to View"
                aria-label="Align Camera to View"
                onClick={onAlignToView}
              >
                <span class="icon">my_location</span>
              </button>
              <button
                type="button"
                class="camera-preview-btn"
                title="Look Through Camera"
                aria-label="Look Through Camera"
                onClick={onLookThrough}
              >
                <span class="icon">visibility</span>
              </button>
              <button
                type="button"
                class="camera-preview-btn"
                title={collapsed ? "Expand Preview" : "Collapse Preview"}
                aria-label={collapsed ? "Expand Preview" : "Collapse Preview"}
                aria-expanded={!collapsed}
                onClick={() => setCollapsed((prev) => !prev)}
              >
                <span class="icon">{collapsed ? "expand_less" : "expand_more"}</span>
              </button>
            </div>
          </div>

          {!collapsed && (
            <div class="camera-preview-stage">
              <canvas
                ref={previewCanvas}
                class="camera-preview-canvas"
                width={CAMERA_PREVIEW_WIDTH}
                height={CAMERA_PREVIEW_HEIGHT}
              />
              {(previewUnavailable || !rendererReady) && (
                <div class="camera-preview-fallback">
                  <span class="icon" style={{ color: IconColors.camera }}>videocam</span>
                  <span>{previewUnavailable ? "Live preview unavailable" : "Initializing preview..."}</span>
                </div>
              )}
              <div class="camera-preview-frame-lines" />
            </div>
          )}
        </aside>
      )}
    </>
  );
}
