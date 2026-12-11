import { CameraComponent, Color, FovAxis, ProjectSettings, RenderingSettings, type GameObject, type Scene } from "@radianengine/engine";
import { Renderer, WebGPUUnavailableError, gizmoLines } from "@radianengine/engine/client";
import type { EditorCamera } from "./editor-camera.ts";
import type { LineSink } from "./gizmo.ts";

/** Per-frame options for {@link ViewportRenderer.render}. */
export interface ViewportRenderOptions {
  /** Draw the infinite ground grid on Z = 0. Off while play mode shows the game through its own camera. */
  grid?: boolean;
}

/** Secondary renderer used for the live Picture-in-Picture camera preview. */
export interface CameraPreviewRenderer {
  /** Render `scene` cleanly through `camera` without the editor grid or gizmo overlays. */
  render(scene: Scene, camera: CameraComponent): void;
  /** Release transient GPU targets and caches owned by this secondary renderer. */
  dispose(): void;
}

/** What the editor viewport needs from the engine renderer. */
export interface ViewportRenderer {
  /** Draw `scene` from the editor camera, plus editor overlays (gizmos, selection) via `overlay`. */
  render(scene: Scene, camera: EditorCamera, selection: readonly GameObject[], overlay: (sink: LineSink) => void, options?: ViewportRenderOptions): void;
  /** The object under a viewport pixel (CSS pixels), or null. */
  pick(scene: Scene, x: number, y: number): Promise<GameObject | null>;
  /** Create a lightweight secondary renderer sharing the primary GPU device for live camera previews. */
  createPreviewRenderer?(canvas: HTMLCanvasElement): Promise<CameraPreviewRenderer | null>;
  /** One-line frame stats for the corner overlay. */
  stats(): string;
  dispose(): void;
}

const EDITOR_BACKGROUND = new Color(0.07, 0.08, 0.1, 1);

/**
 * Create the viewport renderer for a canvas. Returns an error message instead when WebGPU is
 * unavailable in this browser.
 */
export async function createViewportRenderer(canvas: HTMLCanvasElement): Promise<ViewportRenderer | string> {
  let renderer: Renderer;
  try {
    // Project Settings > Rendering, like the client.
    const rendering = await ProjectSettings.load(RenderingSettings);
    renderer = await Renderer.create(canvas, { msaaSamples: rendering.msaaSamples });
    rendering.applyTo(renderer.settings);
  } catch (error) {
    if (error instanceof WebGPUUnavailableError)
      return `WebGPU is unavailable: ${error.message}. Use a current Chrome or Edge to see the viewport.`;

    return `The renderer failed to start: ${error instanceof Error ? error.message : String(error)}`;
  }

  const overlaySink: LineSink = { line: (a, b, color) => gizmoLines.overlay.push(a, b, color) };

  return {
    render(scene, camera, selection, overlay, options = {}) {
      renderer.selection.clear();
      for (const go of selection)
        renderer.selection.add(go);

      overlay(overlaySink);

      // Preview the scene's own post processing (bloom, tonemapping) from its main camera when it has one.
      const mainCamera = scene.getAllComponents(CameraComponent, true).find((c) => c.isMainCamera) ?? null;

      renderer.render(scene, {
        position: camera.position,
        rotation: camera.rotation,
        fieldOfView: camera.fieldOfView,
        fovAxis: FovAxis.Horizontal,
        zNear: camera.zNear,
        backgroundColor: mainCamera?.backgroundColor ?? EDITOR_BACKGROUND,
        postProcessFrom: mainCamera?.gameObject ?? null,
        grid: options.grid ?? true,
      });
    },

    pick: (_scene, x, y) => renderer.pick(x, y),

    async createPreviewRenderer(previewCanvas) {
      let secondary: Renderer;
      try {
        secondary = await Renderer.createSecondary(renderer, previewCanvas, { msaaSamples: 1 });
      } catch {
        return null;
      }

      let disposed = false;
      return {
        render(scene, camera) {
          if (disposed || secondary.isGpuBusy)
            return;

          // Called after the primary viewport render has already drained and cleared Gizmo lines,
          // with an empty selection set on the secondary renderer so the camera preview renders clean.
          secondary.render(scene, {
            position: camera.worldPosition,
            rotation: camera.worldRotation,
            fieldOfView: camera.fieldOfView,
            fovAxis: camera.fovAxis,
            zNear: camera.zNear,
            zFar: camera.zFar,
            backgroundColor: camera.backgroundColor,
            postProcessFrom: camera.enablePostProcessing ? camera.gameObject : null,
            grid: false,
          });
        },

        dispose() {
          if (disposed)
            return;
          disposed = true;
          secondary.selection.clear();
          secondary.releaseTransientCaches();
        },
      };
    },

    stats() {
      const s = renderer.stats;
      return `${s.drawCalls} draws  ${s.instances} instances  ${(s.triangles / 1000).toFixed(1)}k tris  ${s.frameMs.toFixed(1)} ms`;
    },

    dispose() {
      renderer.selection.clear();
    },
  };
}
