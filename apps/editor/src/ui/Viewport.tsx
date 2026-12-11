import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { BBox, CameraComponent, FovAxis, Input, ModelRenderer, ScreenPanel, Vector2, type GameObject, type Scene } from "@radianengine/engine/client";
import { editor } from "../state/editor.ts";
import { IS_WEB_SANDBOX, recentLocalProjects, removeRecentProject, supportsDirectDiskAccess, webProjectOpen } from "../state/sandbox-api.ts";
import type { EditorDocument } from "../state/document.ts";
import { DEFAULT_FLY_SPEED, EditorCamera, MAX_FLY_SPEED, MIN_FLY_SPEED, formatCameraSpeed } from "../viewport/editor-camera.ts";
import { TransformGizmo } from "../viewport/gizmo.ts";
import { drawComponentGizmos } from "../viewport/component-gizmos.ts";
import { createViewportRenderer, type ViewportRenderer } from "../viewport/render-bridge.ts";
import type { AssetEntry } from "../state/api-client.ts";
import { ASSET_DRAG } from "./Hierarchy.tsx";
import { newDocument, promptNewLocalProject } from "./actions.tsx";
import { openCommandPalette } from "./CommandPalette.tsx";
import { IconColors } from "./icons.ts";
import { ViewportExtensionTools, type ViewportExtensionSync } from "./ViewportExtensionTools.tsx";
import { ViewportOverlays, type ViewportOverlaySync } from "./ViewportOverlays.tsx";

/** Presets offered in the viewport's camera fly-speed popover (world units per second). */
const SPEED_PRESETS = [100, 400, 800, 2500, 10_000, 50_000] as const;

/** Logarithmic slider resolution for smooth control across 20..100,000 u/s. */
const LOG_MIN = Math.log(MIN_FLY_SPEED);
const LOG_MAX = Math.log(MAX_FLY_SPEED);
const SLIDER_STEPS = 1000;

/** Convert a fly speed to a 0..1000 logarithmic slider value. */
function speedToSlider(speed: number): number {
  const clamped = Math.min(MAX_FLY_SPEED, Math.max(MIN_FLY_SPEED, speed));
  return Math.round(((Math.log(clamped) - LOG_MIN) / (LOG_MAX - LOG_MIN)) * SLIDER_STEPS);
}

/** Convert a 0..1000 logarithmic slider value back to a fly speed. */
function sliderToSpeed(sliderValue: number): number {
  const t = Math.min(1, Math.max(0, sliderValue / SLIDER_STEPS));
  return Math.round(Math.exp(LOG_MIN + t * (LOG_MAX - LOG_MIN)));
}

/** Frame the current selection (or the whole active scene) in the active editor camera. */
export function frameSelection(): void {
  const active = editor.active.value;
  if (!active)
    return;
  const camera = cameraFor(active);
  const selection = active.selection.value;
  const bounds = selection.length
    ? selection.map(objectBounds).reduce((a, b) => a.addBBox(b))
    : active.topLevel.map(objectBounds).reduce((a, b) => a.addBBox(b), BBox.fromPositionAndSize(camera.pivot, 64));
  camera.frame(bounds);
}

/** Collect up to `limit` scene asset paths for the viewport's Quick Start card. */
function findScenePaths(entries: AssetEntry[], out: string[] = [], limit = 4): string[] {
  for (const entry of entries) {
    if (out.length >= limit)
      break;
    if (entry.type === "file" && entry.path.endsWith(".scene"))
      out.push(entry.path);
    else if (entry.children)
      findScenePaths(entry.children, out, limit);
  }
  return out;
}

/** Per-document cameras so switching tabs keeps each view. */
const cameras = new WeakMap<EditorDocument, EditorCamera>();

/** The editor camera for a document. A play session's starts where its edit document's camera is. */
function cameraFor(doc: EditorDocument): EditorCamera {
  let camera = cameras.get(doc);
  if (!camera) {
    camera = new EditorCamera();
    if (doc.playSource) {
      const source = cameraFor(doc.playSource);
      camera.position = source.position;
      camera.angles = source.angles;
      camera.pivot = source.pivot;
      camera.speed = source.speed;
    }

    cameras.set(doc, camera);
  }

  return camera;
}

/** The view handed to the renderer while showing the game through its own main camera. */
const gameView = new EditorCamera();

/**
 * Point {@link gameView} through the play scene's main camera (highest priority wins), or return null
 * when the scene has none and the editor camera should be used instead.
 */
function gameCamera(scene: Scene, size: Vector2): EditorCamera | null {
  let main: CameraComponent | null = null;
  for (const camera of scene.getAllComponents(CameraComponent, false))
    if (camera.isMainCamera && (!main || camera.priority > main.priority)) main = camera;

  if (!main)
    return null;

  const aspect = size.x / Math.max(1, size.y);
  main.screenSize = size;
  gameView.size = size;
  gameView.position = main.worldPosition;
  gameView.angles = main.worldRotation.angles();
  gameView.zNear = main.zNear;
  gameView.zFar = main.zFar;
  gameView.fieldOfView = main.fovAxis === FovAxis.Horizontal ? main.fieldOfView : (2 * Math.atan(Math.tan((main.fieldOfView * Math.PI) / 360) * aspect) * 180) / Math.PI;
  return gameView;
}

/** How often a running play session refreshes the hierarchy and inspector. */
const PLAY_PANEL_REFRESH_MS = 250;

/** World bounds of an object and its children (model bounds where loaded, else the pivot). */
export function objectBounds(go: GameObject): BBox {
  let bounds: BBox | null = null;
  for (const renderer of go.getComponentsInChildren(ModelRenderer, true)) {
    const b = renderer.bounds;
    bounds = bounds ? bounds.addBBox(b) : b;
  }

  return bounds ?? BBox.fromPositionAndSize(go.worldPosition, 64);
}

/** Interactive camera fly-speed readout and popover control for the scene viewport. */
function CameraSpeedControl({
  speed,
  flash,
  open,
  onToggle,
  onChange,
}: {
  speed: number;
  flash: boolean;
  open: boolean;
  onToggle: () => void;
  onChange: (speed: number) => void;
}) {
  const [draft, setDraft] = useState(String(Math.round(speed)));
  const focused = useRef(false);

  useEffect(() => {
    if (!focused.current)
      setDraft(String(Math.round(speed)));
  }, [speed]);

  useEffect(() => {
    if (!open)
      return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onToggle();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onToggle]);

  const commitDraft = (raw: string) => {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0)
      onChange(parsed);
    else
      setDraft(String(Math.round(speed)));
  };

  return (
    <div
      class="speed-control"
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <button
        class={`hud-chip speed-chip${open ? " open" : ""}${flash ? " flash" : ""}`}
        title="Camera Fly Speed (Right Mouse + Wheel while flying)"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={onToggle}
      >
        <span class="icon">speed</span>
        <span class="speed-val">{formatCameraSpeed(speed)}</span>
        <span class="speed-unit">u/s</span>
        <span class="icon chevron">{open ? "expand_less" : "expand_more"}</span>
      </button>
      {open && (
        <div class="speed-popover">
          <div class="speed-popover-header">
            <span class="speed-popover-title">Camera Fly Speed</span>
            <button
              class="icon-button small"
              title={`Reset to ${DEFAULT_FLY_SPEED} u/s`}
              onClick={() => onChange(DEFAULT_FLY_SPEED)}
            >
              <span class="icon">restart_alt</span>
            </button>
          </div>
          <div class="speed-slider-row">
            <input
              type="range"
              min={0}
              max={SLIDER_STEPS}
              step={1}
              value={speedToSlider(speed)}
              style={{ "--pct": `${(speedToSlider(speed) / SLIDER_STEPS) * 100}%` }}
              onInput={(e) => onChange(sliderToSpeed(Number((e.currentTarget as HTMLInputElement).value)))}
            />
            <input
              class="field mono speed-num"
              value={draft}
              onFocus={() => (focused.current = true)}
              onInput={(e) => setDraft((e.currentTarget as HTMLInputElement).value)}
              onBlur={(e) => {
                focused.current = false;
                commitDraft((e.currentTarget as HTMLInputElement).value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur();
                if (e.key === "Escape") {
                  focused.current = false;
                  setDraft(String(Math.round(speed)));
                  onToggle();
                }
                e.stopPropagation();
              }}
            />
          </div>
          <div class="speed-presets">
            {SPEED_PRESETS.map((preset) => (
              <button
                key={preset}
                class={`speed-preset${Math.abs(speed - preset) < 1 ? " active" : ""}`}
                onClick={() => onChange(preset)}
              >
                {formatCameraSpeed(preset)}
              </button>
            ))}
          </div>
          <div class="speed-hint">Hold Right Mouse + Scroll to adjust while flying</div>
        </div>
      )}
    </div>
  );
}

/** The 3D view of the active document with picking, gizmos and camera navigation. */
export function Viewport() {
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const gameUi = useRef<HTMLDivElement>(null);
  const renderer = useRef<ViewportRenderer | null>(null);
  const overlaySync = useRef<ViewportOverlaySync | null>(null);
  const extensionSync = useRef<ViewportExtensionSync | null>(null);
  const gizmo = useRef(new TransformGizmo());
  const viewportSize = useRef(new Vector2(1, 1));
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [rendererReady, setRendererReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stats, setStats] = useState("");
  const [fps, setFps] = useState(0);
  const [showStats, setShowStats] = useState(false);
  const [showSpeed, setShowSpeed] = useState(false);
  const [activeExtensionId, setActiveExtensionId] = useState<string | null>(null);
  const [cameraSpeed, setCameraSpeed] = useState(DEFAULT_FLY_SPEED);
  const [speedFlash, setSpeedFlash] = useState(false);
  const [noCamera, setNoCamera] = useState(false);
  const doc = editor.active.value;
  const playing = editor.playing.value;
  const paused = editor.paused.value;
  const ejected = editor.ejected.value;
  const showingGame = editor.view.value === "game";
  const showGizmos = editor.showGizmos.value;
  const project = editor.project.value;
  const tree = editor.tree.value;

  const quickStartScenes = useMemo(() => {
    if (doc)
      return [];
    const startup = project?.startupScene;
    return findScenePaths(tree).filter((p) => p !== startup);
  }, [doc, tree, project?.startupScene]);

  /** True while the viewport shows the running game and its input goes to the game. */
  const gameMode = () => !!editor.playing.value && !editor.ejected.value && editor.active.value === editor.playing.value;

  /** True while the Game tab is shown: the view renders through the main camera and editor tools are off. */
  const gameView = () => editor.view.value === "game";

  // Keep camera speed HUD synced to the active document's camera and flash briefly on wheel/frame updates.
  useEffect(() => {
    if (!doc)
      return;

    const camera = cameraFor(doc);
    setCameraSpeed(camera.speed);
    camera.onSpeedChange = (nextSpeed) => {
      setCameraSpeed(nextSpeed);
      setSpeedFlash(true);
      if (flashTimer.current)
        clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => setSpeedFlash(false), 900);
    };

    return () => {
      camera.onSpeedChange = null;
      if (flashTimer.current) {
        clearTimeout(flashTimer.current);
        flashTimer.current = null;
      }
    };
  }, [doc]);

  // Close viewport popovers when switching into Game view or closing documents.
  useEffect(() => {
    if (showingGame || !doc) {
      setShowSpeed(false);
      setActiveExtensionId(null);
    }
  }, [showingGame, doc]);

  // Track viewport CSS size with ResizeObserver instead of calling getBoundingClientRect() every frame.
  useEffect(() => {
    const el = host.current;
    if (!el)
      return;

    const updateSize = (w: number, h: number) => {
      viewportSize.current = new Vector2(Math.max(1, w), Math.max(1, h));
    };

    const rect = el.getBoundingClientRect();
    updateSize(rect.width, rect.height);

    if (typeof ResizeObserver === "undefined")
      return;

    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      if (box)
        updateSize(box.width, box.height);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // The play session's screen and world panels draw over the viewport. Clicks and wheel on a panel stay with the
  // UI: they do not reach the viewport's camera handlers or the game's Input bound to it.
  useEffect(() => {
    const element = gameUi.current!;
    ScreenPanel.hostElement = element;
    const stop = (e: Event) => e.stopPropagation();
    const types = ["mousedown", "pointerdown", "wheel", "contextmenu", "dblclick"];
    for (const type of types)
      element.addEventListener(type, stop);

    return () => {
      for (const type of types)
        element.removeEventListener(type, stop);

      if (ScreenPanel.hostElement === element)
        ScreenPanel.hostElement = null;
    };
  }, []);

  // Game input is bound to the viewport while a play session runs.
  useEffect(() => {
    if (!playing || !host.current)
      return;

    Input.attach(host.current);
    host.current.focus();
    return () => {
      Input.detach();
      Input.suppressed = false;
    };
  }, [playing]);

  useEffect(() => {
    let disposed = false;
    void createViewportRenderer(canvas.current!).then((result) => {
      if (disposed) {
        if (typeof result !== "string") result.dispose();
        return;
      }

      if (typeof result === "string") {
        setError(result);
      } else {
        renderer.current = result;
        setRendererReady(true);
      }
    });

    return () => {
      disposed = true;
      setRendererReady(false);
      renderer.current?.dispose();
      renderer.current = null;
    };
  }, []);

  // Render loop. A play session ticks every frame (even while another tab is shown); edit scenes tick
  // when shown, which only runs ExecuteInEditor components and deferred destroys.
  useEffect(() => {
    let frame = 0;
    let last = performance.now();
    let statsAt = 0;
    let panelsAt = 0;
    let frames = 0;
    let cameraMissing = false;

    const loop = (now: number) => {
      frame = requestAnimationFrame(loop);
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      frames++;

      const session = editor.playing.value;
      const paused = editor.paused.value;
      const game = gameMode();
      if (session) {
        Input.suppressed = !game || document.activeElement !== host.current;
        Input.beginFrame();
        if (!paused)
          session.scene.tick(dt);
      }

      const active = editor.active.value;
      const r = renderer.current;
      if (active && r && host.current) {
        const size = viewportSize.current;
        let camera = cameraFor(active);
        camera.size = size;
        const showGame = gameView();
        const view = showGame ? gameCamera(active.scene, size) : null;
        cameraMissing = showGame && !view;
        if (view)
          camera = view;
        else
          camera.update(dt);

        if (!active.isPlaySession)
          active.scene.tick(dt);

        const selection = showGame ? [] : active.selection.value;
        extensionSync.current?.({ doc: active, selection, showGame, dt });
        drawComponentGizmos({ scene: active.scene, selection, gameView: showGame, showGizmos: editor.showGizmos.value });
        r.render(active.scene, camera, selection, (sink) => {
          if (selection.length > 0)
            gizmo.current.draw(sink, camera, selection[0], editor.tool.value, editor.localSpace.value);
        }, { grid: !showGame && editor.showGrid.value });

        // Update 2D screen-space component badges and the live camera preview right after the main
        // render finishes (so Gizmo lines have already been drained and cleared).
        overlaySync.current?.({
          scene: active.scene,
          camera,
          selection,
          showGizmos: editor.showGizmos.value,
          showGame,
          playing: !!session,
          revision: active.revision.value,
        });
      }

      if (session) {
        Input.endFrame();
        if (!paused && now - panelsAt > PLAY_PANEL_REFRESH_MS) {
          panelsAt = now;
          session.touch();
        }
      }

      if (!active || !r)
        return;

      if (now - statsAt > 500) {
        setFps(statsAt ? Math.round((frames * 1000) / (now - statsAt)) : 0);
        setNoCamera(cameraMissing);
        frames = 0;
        statsAt = now;
        setStats(r.stats());
      }
    };

    frame = requestAnimationFrame(loop);

    // Background tabs get no animation frames. Keep a play session simulating from a timer (like the game
    // client does) so it is current when the tab comes back; nothing renders meanwhile.
    const timer = setInterval(() => {
      const now = performance.now();
      const session = editor.playing.value;
      if (now - last < 250 || !session)
        return;

      if (!editor.paused.value) {
        session.scene.tick(Math.min(0.25, (now - last) / 1000));
        session.touch();
      }

      last = now;
    }, 100);

    return () => {
      cancelAnimationFrame(frame);
      clearInterval(timer);
    };
  }, []);

  const mouseOf = (e: MouseEvent) => {
    const rect = host.current!.getBoundingClientRect();
    return new Vector2(e.clientX - rect.left, e.clientY - rect.top);
  };

  const onPointerDown = (e: PointerEvent) => {
    const active = editor.active.value;
    host.current?.focus();
    setShowSpeed(false);
    if (!active || gameView())
      return;

    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const camera = cameraFor(active);

    if (camera.pointerDown(e))
      return;

    if (e.button !== 0)
      return;

    const mouse = mouseOf(e);
    const selection = active.selection.value;
    if (selection.length > 0) {
      const handle = gizmo.current.hitTest(mouse, camera, selection[0], editor.tool.value, editor.localSpace.value);
      if (handle) {
        active.beginContinuous(`${editor.tool.value[0].toUpperCase()}${editor.tool.value.slice(1)} ${selection.length === 1 ? selection[0].name : `${selection.length} Objects`}`);
        gizmo.current.begin(handle, mouse, camera, [...selection], editor.localSpace.value, editor.tool.value);
        return;
      }
    }

    const r = renderer.current;
    if (r)
      void r.pick(active.scene, mouse.x, mouse.y).then((hit) => {
        // Clicking part of a prefab instance selects the instance root, like the engine; Alt picks the part.
        let target: GameObject | null = hit;
        if (hit && active.kind === "scene" && !e.altKey) {
          for (let p: GameObject | null = hit; p && !p.isScene; p = p.parent) {
            if (p.prefabSource) {
              target = p;
              break;
            }
          }
        }

        editor.select(target ? [target] : [], e.ctrlKey || e.shiftKey);
      });
  };

  const onPointerMove = (e: PointerEvent) => {
    const active = editor.active.value;
    if (!active || gameView())
      return;

    const camera = cameraFor(active);
    if (camera.isNavigating) {
      camera.pointerMove(e);
      return;
    }

    const mouse = mouseOf(e);
    if (gizmo.current.isDragging) {
      active.updateContinuous(() => gizmo.current.update(mouse, camera, editor.tool.value, editor.snapping.value !== e.ctrlKey));
      return;
    }

    const selection = active.selection.value;
    gizmo.current.hover = selection.length ? gizmo.current.hitTest(mouse, camera, selection[0], editor.tool.value, editor.localSpace.value) : null;
  };

  const onPointerUp = () => {
    const active = editor.active.value;
    if (!active || gameView())
      return;

    cameraFor(active).pointerUp();
    if (gizmo.current.isDragging) {
      gizmo.current.end();
      active.endContinuous();
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const active = editor.active.value;
    if (!active || gameView())
      return;

    const camera = cameraFor(active);
    if (camera.keyDown(e.key)) {
      e.preventDefault();
      return;
    }

    if (e.ctrlKey || e.metaKey || e.altKey)
      return;

    switch (e.key.toLowerCase()) {
      case "w":
        editor.tool.value = "move";
        break;
      case "e":
        editor.tool.value = "rotate";
        break;
      case "r":
        editor.tool.value = "scale";
        break;
      case "x":
        editor.localSpace.value = !editor.localSpace.value;
        break;
      case "f":
        frameSelection();
        break;
      default:
        return;
    }

    e.preventDefault();
  };

  return (
    <div
      ref={host}
      class={`viewport${playing ? " playing" : ""}`}
      data-playing={playing ? "true" : "false"}
      data-view={showingGame ? "game" : "scene"}
      style={{
        isolation: "isolate",
        zIndex: "var(--z-viewport, 1)",
        contain: "layout style",
      }}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onContextMenu={(e) => e.preventDefault()}
      onWheel={(e) => {
        e.preventDefault();
        if (editor.active.value && !gameView())
          cameraFor(editor.active.value).wheel(e);
      }}
      onKeyDown={onKeyDown}
      onKeyUp={(e) => editor.active.value && !gameView() && cameraFor(editor.active.value).keyUp(e.key)}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        const active = editor.active.value;
        const asset = e.dataTransfer?.getData(ASSET_DRAG);
        if (!active || !asset?.endsWith(".prefab"))
          return;

        const camera = cameraFor(active);
        const ray = camera.ray(mouseOf(e));
        const distance = Math.max(200, camera.position.distance(camera.pivot));
        editor.instantiatePrefab(asset, null, ray.project(distance));
      }}
    >
      <canvas ref={canvas} />
      <div
        ref={gameUi}
        class={`game-ui${playing && showingGame && doc === playing ? "" : " hidden"}`}
        style={{
          isolation: "isolate",
          zIndex: 1,
          contain: "layout paint style",
        }}
      />
      {!doc && (
        <div class="notice" style={{ zIndex: 10 }}>
          {IS_WEB_SANDBOX && !webProjectOpen.value ? (
            <div class="quickstart-card">
              <div class="quickstart-mark">
                <span class="icon fill">deployed_code</span>
              </div>
              <div class="quickstart-title">Radian Editor</div>
              <div class="quickstart-sub">
                {supportsDirectDiskAccess()
                  ? "Open a Radian project folder from your disk or create a new project. All scenes, prefabs, assets, and settings save directly to your local files."
                  : "Open a Radian project folder from your disk or create a new project directly in your browser. Use Export (.zip) anytime to save your files back to disk."}
              </div>
              <div class="quickstart-actions">
                <button class="btn primary" onClick={() => void editor.openLocalFolder()}>
                  <span class="icon">folder_open</span>
                  Open Project Folder
                </button>
                <button class="btn" onClick={() => void promptNewLocalProject()}>
                  <span class="icon">create_new_folder</span>
                  New Project
                </button>
              </div>
              {!supportsDirectDiskAccess() && (
                <div class="quickstart-sub" style={{ fontSize: "11.5px", color: "var(--text-dim)", marginTop: "2px" }}>
                  Firefox &amp; Safari persist edits locally in IndexedDB (use Chrome or Edge for direct live disk sync).
                </div>
              )}
              {recentLocalProjects.value.length > 0 && (
                <div class="quickstart-scenes">
                  <div class="quickstart-label">Recent Local Projects</div>
                  <div class="quickstart-chips">
                    {recentLocalProjects.value.map((recent) => (
                      <div key={recent.id} style={{ display: "inline-flex", alignItems: "center", gap: "2px" }}>
                        <button
                          class="quickstart-chip"
                          title={`Reopen local folder '${recent.name}'`}
                          onClick={() => void editor.openRecentProject(recent.id)}
                        >
                          <span class="icon" style={{ color: IconColors.folder }}>folder</span>
                          <span>{recent.title}</span>
                        </button>
                        <button
                          class="icon-button small"
                          title={`Remove '${recent.title}' from recent projects`}
                          aria-label={`Remove ${recent.title}`}
                          onClick={() => void removeRecentProject(recent.id)}
                        >
                          <span class="icon">close</span>
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div class="quickstart-card">
              <div class="quickstart-mark">
                <span class="icon fill">deployed_code</span>
              </div>
              <div class="quickstart-title">{project?.title ? `${project.title} Workspace` : "Scene Viewport"}</div>
              <div class="quickstart-sub">Open a scene or prefab to begin editing, or launch the startup scene.</div>
              <div class="quickstart-actions">
                {project?.startupScene && (
                  <button class="btn primary" onClick={() => void editor.open(project.startupScene!)}>
                    <span class="icon">home</span>
                    Open Startup Scene
                  </button>
                )}
                <button class="btn" onClick={() => openCommandPalette("files")}>
                  <span class="icon">search</span>
                  Quick Open
                  <kbd>Ctrl+P</kbd>
                </button>
                <button class="btn" onClick={() => void newDocument("scene")}>
                  <span class="icon">add</span>
                  New Scene
                </button>
              </div>
              {quickStartScenes.length > 0 && (
                <div class="quickstart-scenes">
                  <div class="quickstart-label">Project Scenes</div>
                  <div class="quickstart-chips">
                    {quickStartScenes.map((path) => (
                      <button key={path} class="quickstart-chip" title={path} onClick={() => void editor.open(path)}>
                        <span class="icon" style={{ color: IconColors.scene }}>landscape</span>
                        <span>{path.split("/").pop()}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {doc && error && <div class="notice" style={{ zIndex: 10 }}>{error}</div>}
      {doc && !error && (
        <ViewportOverlays
          doc={doc}
          playing={!!playing}
          showingGame={showingGame}
          showGizmos={showGizmos}
          viewportRenderer={renderer.current}
          rendererReady={rendererReady}
          getEditorCamera={cameraFor}
          onFrameObject={(go) => {
            if (go.isValid)
              cameraFor(doc).frame(objectBounds(go));
          }}
          syncRef={overlaySync}
        />
      )}
      {doc && !error && (
        <div class="viewport-hud-right" style={{ zIndex: "var(--z-overlay, 40)" }}>
          {!showingGame && !doc.isPlaySession && (
            <ViewportExtensionTools
              doc={doc}
              activeToolId={activeExtensionId}
              onActiveToolChange={(nextId) => {
                setActiveExtensionId(nextId);
                if (nextId !== null)
                  setShowSpeed(false);
              }}
              syncRef={extensionSync}
            />
          )}
          {!showingGame && (
            <CameraSpeedControl
              speed={cameraSpeed}
              flash={speedFlash}
              open={showSpeed}
              onToggle={() => {
                setShowSpeed((prev) => {
                  const next = !prev;
                  if (next)
                    setActiveExtensionId(null);
                  return next;
                });
              }}
              onChange={(next) => {
                cameraFor(doc).speed = next;
              }}
            />
          )}
          <button
            class={`hud-chip stats-chip${showStats ? " open" : ""}`}
            title="Frame Stats"
            aria-expanded={showStats}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => setShowStats(!showStats)}
          >
            <span class={`fps-dot${fps >= 55 ? " good" : fps >= 30 ? " warn" : " bad"}`} />
            <span class="fps">{fps} fps</span>
            <span class="ms">{fps ? (1000 / fps).toFixed(1) : "0.0"} ms</span>
            <span class="icon">{showStats ? "expand_less" : "expand_more"}</span>
            {showStats && <span class="detail">{stats}</span>}
          </button>
        </div>
      )}
      {doc && showingGame && noCamera && (
        <div
          class="view-hint"
          style={{
            zIndex: "var(--z-overlay, 40)",
            display: "inline-flex",
            alignItems: "center",
            gap: "6px",
          }}
        >
          <span class="icon" style={{ fontSize: "14px", color: "var(--warn, #e8b04a)" }}>videocam_off</span>
          <span>No main camera in this {doc.kind} - showing the editor camera</span>
        </div>
      )}
      {playing && (
        <div
          class="play-hint"
          style={{
            zIndex: "var(--z-overlay, 40)",
            display: "inline-flex",
            alignItems: "center",
            gap: "7px",
            borderColor: paused || ejected
              ? "var(--warn-border, rgba(232, 176, 74, 0.45))"
              : "var(--good-border, rgba(61, 214, 140, 0.45))",
          }}
        >
          <span
            style={{
              width: "7px",
              height: "7px",
              borderRadius: "50%",
              background: paused || ejected ? "var(--warn, #e8b04a)" : "var(--good, #3dd68c)",
              boxShadow: paused || ejected
                ? "0 0 8px rgba(232, 176, 74, 0.65)"
                : "0 0 8px rgba(61, 214, 140, 0.7)",
              flex: "none",
            }}
          />
          <strong
            style={{
              fontSize: "10px",
              letterSpacing: "0.06em",
              textTransform: "uppercase",
              color: paused || ejected ? "var(--warn, #e8b04a)" : "var(--good, #3dd68c)",
            }}
          >
            {paused ? "Paused" : ejected ? "Ejected" : "Playing"}
          </strong>
          <span>
            {ejected ? (
              <>Editor camera active (<kbd>F8</kbd> return, <kbd>F5</kbd> stop)</>
            ) : (
              <>Click viewport for game input (<kbd>F8</kbd> eject, <kbd>F5</kbd> stop)</>
            )}
          </span>
        </div>
      )}
    </div>
  );
}
