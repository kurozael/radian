import { ConVarFlags, conVar } from "../core/console.ts";

/** One window of frame timings, as {@link FrameStats.sample} returns it. */
export interface FrameStatsWindow {
  /** Frames per second over the window. */
  fps: number;
  /** Mean time between frames, ms. */
  frameMs: number;
  /** The slowest frame interval in the window, ms (what a stutter feels like). */
  worstMs: number;
  /** Mean CPU time per frame spent in the game's update (scene tick, input, session), ms. */
  updateMs: number;
  /** Mean CPU time per frame spent encoding and submitting rendering, ms. */
  renderMs: number;
}

/** Per-frame Borealis-style draw, bind, culling, shadow-cache, upload and LOD census counters. */
export interface RenderCensus {
  /** Render pipeline switches across all passes this frame. */
  pipelineBinds: number;
  /** Bind group switches (material/frame/lighting) across all passes this frame. */
  bindGroupBinds: number;
  /** Vertex/index buffer switches across all passes this frame. */
  vbBinds: number;
  /** Renderers culled by squared-distance screen-size culling (`SizeCull`). */
  culledBySize: number;
  /** Local shadow faces satisfied from cache without redrawing this frame. */
  cachedShadowFaces: number;
  /** Empty directional shadow cascades whose clear pass was skipped this frame. */
  emptyCascadesSkipped: number;
  /** Asset upload jobs deferred to a later frame by the upload budget. */
  uploadBudgetDeferred: number;
  /** Submesh draws that selected a simplified mesh LOD (`lod > 0`) this frame. */
  lodSwitches: number;
  /** Batches left undrawn this frame because their pipeline was still compiling (first-sight pop-in). */
  pipelineMisses: number;
}

/** Snapshot returned by {@link formatRenderReport} and `Renderer.dumpRenderReport()`. */
export interface RenderReportSnapshot {
  drawCalls: number;
  instances: number;
  culled: number;
  triangles: number;
  frameMs: number;
  gpuMs: number;
  gpuSpanMs: number;
  gpuGapMs: number;
  gpuPasses: Record<string, number>;
  census: RenderCensus;
  textures?: { count: number; bytes: number; pending?: number; evicted?: number };
  meshes?: { count: number; bytes: number };
  transientBytes?: number;
  msaaSamples?: number;
  pipelinesCached?: number;
  pipelinesPending?: number;
}

/** Zero every counter on a {@link RenderCensus} object in place. */
export function resetRenderCensus(census: RenderCensus): void {
  census.pipelineBinds = 0;
  census.bindGroupBinds = 0;
  census.vbBinds = 0;
  census.culledBySize = 0;
  census.cachedShadowFaces = 0;
  census.emptyCascadesSkipped = 0;
  census.uploadBudgetDeferred = 0;
  census.lodSwitches = 0;
  census.pipelineMisses = 0;
}

/** Create a zeroed {@link RenderCensus}. */
export function createRenderCensus(): RenderCensus {
  return {
    pipelineBinds: 0,
    bindGroupBinds: 0,
    vbBinds: 0,
    culledBySize: 0,
    cachedShadowFaces: 0,
    emptyCascadesSkipped: 0,
    uploadBudgetDeferred: 0,
    lodSwitches: 0,
    pipelineMisses: 0,
  };
}

/** Format a {@link RenderReportSnapshot} into a concise multi-line diagnostic report for console / telemetry dumps. */
export function formatRenderReport(report: RenderReportSnapshot): string {
  const lines: string[] = [];
  const gpuStr = report.gpuMs > 0
    ? `${report.gpuMs.toFixed(2)} ms (span ${report.gpuSpanMs.toFixed(2)} ms, gap ${report.gpuGapMs.toFixed(2)} ms)`
    : "n/a";
  lines.push(
    `RenderReport: frame ${report.frameMs.toFixed(2)} ms | gpu ${gpuStr} | draws ${report.drawCalls} | inst ${report.instances} | tris ${(report.triangles / 1000).toFixed(1)}k | culled ${report.culled}`,
  );
  const c = report.census;
  lines.push(
    `  binds: pipe=${c.pipelineBinds} bg=${c.bindGroupBinds} vb=${c.vbBinds} | sizeCull=${c.culledBySize} lod=${c.lodSwitches} | shadowCache=${c.cachedShadowFaces} emptyCascades=${c.emptyCascadesSkipped} | uploadDeferred=${c.uploadBudgetDeferred}`,
  );
  if (report.msaaSamples !== undefined || report.pipelinesCached !== undefined) {
    lines.push(
      `  state: msaa=${report.msaaSamples ?? 1}x pipelines=${report.pipelinesCached ?? 0} pending=${report.pipelinesPending ?? 0}`,
    );
  }
  if (report.textures || report.meshes || report.transientBytes !== undefined) {
    const parts: string[] = [];
    if (report.textures)
      parts.push(`tex=${report.textures.count} (${(report.textures.bytes / (1024 * 1024)).toFixed(1)} MiB)`);
    if (report.meshes)
      parts.push(`mesh=${report.meshes.count} (${(report.meshes.bytes / (1024 * 1024)).toFixed(1)} MiB)`);
    if (report.transientBytes !== undefined)
      parts.push(`transient=${(report.transientBytes / (1024 * 1024)).toFixed(1)} MiB`);
    lines.push(`  vram: ${parts.join(" | ")}`);
  }
  const passEntries = Object.entries(report.gpuPasses).sort((a, b) => b[1] - a[1]);
  if (passEntries.length > 0) {
    const top = passEntries.slice(0, 12).map(([name, ms]) => `${name}=${ms.toFixed(2)}ms`).join(", ");
    lines.push(`  passes: ${top}`);
  }
  return lines.join("\n");
}

/**
 * Paces a `requestAnimationFrame` loop to a frame-rate cap (`fps_max`). When the display refreshes at about the cap
 * or slower (within 5% or 0.4 ms of the cap's interval, the slack the loop always allowed) every callback renders, as
 * before. When it refreshes meaningfully faster (a 165 Hz monitor capped at 144, 144 Hz at 120, or an uncapped desktop
 * loop), frames are due at the cap's own cadence, so the rate averages the cap: deciding from the time since the last
 * frame alone skipped every other callback there, halving the frame rate (82 fps under a 144 cap at 165 Hz, 72 under
 * 120 at 144 Hz).
 */
export class FrameLimiter {
  /** The time the next frame is due, ms. */
  private due = -Infinity;
  /** The previous callback's time (rendered or skipped), ms. */
  private lastCallback = -Infinity;

  /** Whether the animation frame at `now` (ms) should render under a cap of `cap` frames per second (0 uncapped). */
  shouldRender(now: number, cap: number): boolean {
    const refresh = now - this.lastCallback;
    this.lastCallback = now;
    if (!(cap > 0)) {
      this.due = -Infinity;
      return true;
    }

    const target = 1000 / cap;
    const tolerance = Math.min(0.4, target * 0.05);
    if (refresh + tolerance >= target) {
      this.due = now + target / 2;
      return true;
    }

    if (now + tolerance < this.due)
      return false;

    // Keep the cadence while frames are no later than one refresh past due (the display's own rounding); after a stall
    // the next frame is due a cap interval less one refresh later, so a stall is never followed by a burst.
    this.due = Math.max(this.due + target, now + target - refresh);
    return true;
  }
}

/**
 * Frame timing for an on-screen readout: frames per second, frame time and its worst spike, and where the CPU time
 * goes. `cl_showfps` turns the readout on (1: frame rate and times, 2: also GPU time and draw counts), saved between
 * sessions; games offer it in their settings. The runtime records each frame with {@link record} and reads a window
 * every half second with {@link sample}.
 */
export class FrameStats {
  /** The readout level: 0 off, 1 frame rate and frame times, 2 adds GPU time and draw counts. */
  @conVar("cl_showfps", ConVarFlags.Saved, { help: "Show the frame rate: 0 off, 1 frame rate and frame times, 2 adds GPU time and draw counts", min: 0, max: 2 })
  static accessor showFps = 0;

  /**
   * Maximum focused frame rate in frames per second (`0` = uncapped).
   * Defaults to `0` (uncapped) on both desktop and browsers so high-refresh displays and uncapped desktop shells are
   * not artificially capped at 144 FPS; players can pick an explicit cap in Settings or via `fps_max`.
   */
  @conVar("fps_max", ConVarFlags.Saved, { help: "Max frame rate when focused (0 = uncapped, default 0)", min: 0, max: 500 })
  static accessor maxFps = 0;

  /**
   * Frame rate cap while the browser window is unfocused (e.g. a second local client beside the active one).
   * 0 disables throttling; default 30 FPS keeps unfocused clients responsive without burning GPU at full refresh rate.
   */
  @conVar("fps_max_unfocused", ConVarFlags.Saved, { help: "Max frame rate when the window is unfocused (0 = uncapped, default 30)", min: 0, max: 240 })
  static accessor unfocusedFps = 30;

  /** Effective frame-rate cap for the current focus state (`0` = uncapped). */
  static effectiveFpsCap(focused: boolean): number {
    const focusedCap = FrameStats.maxFps > 0 ? FrameStats.maxFps : 0;
    if (focused)
      return focusedCap;

    const unfocusedCap = FrameStats.unfocusedFps > 0 ? FrameStats.unfocusedFps : 0;
    if (focusedCap > 0 && unfocusedCap > 0)
      return Math.min(focusedCap, unfocusedCap);
    return unfocusedCap || focusedCap;
  }

  /** Frames recorded in the current window. */
  private static frames = 0;
  /** Sum of frame intervals in the window, ms. */
  private static intervalSum = 0;
  /** The longest frame interval in the window, ms. */
  private static worst = 0;
  /** Sum of update CPU time in the window, ms. */
  private static updateSum = 0;
  /** Sum of render CPU time in the window, ms. */
  private static renderSum = 0;

  /** Record one frame: the time since the previous frame and the CPU time its update and render took, all ms. */
  static record(intervalMs: number, updateMs: number, renderMs: number): void {
    FrameStats.frames++;
    FrameStats.intervalSum += intervalMs;
    if (intervalMs > FrameStats.worst)
      FrameStats.worst = intervalMs;
    FrameStats.updateSum += updateMs;
    FrameStats.renderSum += renderMs;
  }

  /** The window since the last sample, and start a new one. Null when no frame was recorded. */
  static sample(): FrameStatsWindow | null {
    const frames = FrameStats.frames;
    if (frames === 0 || FrameStats.intervalSum <= 0)
      return null;

    const window: FrameStatsWindow = {
      fps: (frames * 1000) / FrameStats.intervalSum,
      frameMs: FrameStats.intervalSum / frames,
      worstMs: FrameStats.worst,
      updateMs: FrameStats.updateSum / frames,
      renderMs: FrameStats.renderSum / frames,
    };
    FrameStats.frames = 0;
    FrameStats.intervalSum = 0;
    FrameStats.worst = 0;
    FrameStats.updateSum = 0;
    FrameStats.renderSum = 0;
    return window;
  }

  /** The readout text for a window at `level`, with the renderer's latest GPU time and counts for level 2. */
  static format(window: FrameStatsWindow, level: number, render?: { gpuMs: number; drawCalls: number; triangles: number }): string {
    const lines = [`${window.fps.toFixed(0)} fps  ${window.frameMs.toFixed(1)} ms  (worst ${window.worstMs.toFixed(1)} ms)`];
    if (level >= 2) {
      lines.push(`cpu ${window.updateMs.toFixed(2)} ms update  ${window.renderMs.toFixed(2)} ms render`);
      if (render)
        lines.push(`gpu ${render.gpuMs > 0 ? `${render.gpuMs.toFixed(2)} ms` : "n/a"}  ${render.drawCalls} draws  ${(render.triangles / 1000).toFixed(0)}k tris`);
    }

    return lines.join("\n");
  }
}
