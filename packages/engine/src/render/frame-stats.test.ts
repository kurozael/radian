import { afterEach, describe, expect, it } from "vitest";
import { ConsoleSystem } from "../core/console.ts";
import { createRenderCensus, formatRenderReport, FrameLimiter, FrameStats, resetRenderCensus } from "./frame-stats.ts";
import { compareDraws } from "./draw-order.ts";

afterEach(() => {
  FrameStats.sample();
  FrameStats.showFps = 0;
  FrameStats.maxFps = 0;
  FrameStats.unfocusedFps = 30;
});

describe("FrameStats", () => {
  it("averages a window of frames, keeps the worst interval and starts a new window on sample", () => {
    FrameStats.record(8, 2, 3);
    FrameStats.record(8, 2, 3);
    FrameStats.record(16, 4, 5);
    const window = FrameStats.sample()!;
    expect(window.fps).toBeCloseTo(93.75, 2);
    expect(window.frameMs).toBeCloseTo(32 / 3, 5);
    expect(window.worstMs).toBe(16);
    expect(window.updateMs).toBeCloseTo(8 / 3, 5);
    expect(window.renderMs).toBeCloseTo(11 / 3, 5);
    expect(FrameStats.sample()).toBeNull();
  });

  it("formats level 1 as frame rate and times, level 2 with CPU split, GPU time and draws", () => {
    const window = { fps: 119.6, frameMs: 8.36, worstMs: 21.4, updateMs: 2.1, renderMs: 3.25 };
    expect(FrameStats.format(window, 1)).toBe("120 fps  8.4 ms  (worst 21.4 ms)");
    expect(FrameStats.format(window, 2, { gpuMs: 4.5, drawCalls: 310, triangles: 812_000 }).split("\n")).toEqual([
      "120 fps  8.4 ms  (worst 21.4 ms)",
      "cpu 2.10 ms update  3.25 ms render",
      "gpu 4.50 ms  310 draws  812k tris",
    ]);
    expect(FrameStats.format(window, 2, { gpuMs: 0, drawCalls: 1, triangles: 0 })).toContain("gpu n/a");
  });

  it("is the cl_showfps console variable, clamped to 0..2", () => {
    ConsoleSystem.run("cl_showfps 2");
    expect(FrameStats.showFps).toBe(2);
    ConsoleSystem.run("cl_showfps 7");
    expect(FrameStats.showFps).toBe(2);
  });

  it("defaults fps_max to 0 (uncapped) and fps_max_unfocused to 30", () => {
    expect(FrameStats.maxFps).toBe(0);
    expect(FrameStats.unfocusedFps).toBe(30);
    expect(FrameStats.effectiveFpsCap(true)).toBe(0);
    expect(FrameStats.effectiveFpsCap(false)).toBe(30);

    ConsoleSystem.run("fps_max 360");
    expect(FrameStats.maxFps).toBe(360);
    expect(FrameStats.effectiveFpsCap(true)).toBe(360);
    expect(FrameStats.effectiveFpsCap(false)).toBe(30);
  });

  it("creates, resets and formats Borealis-style render census diagnostics", () => {
    const census = createRenderCensus();
    census.pipelineBinds = 12;
    census.bindGroupBinds = 45;
    census.vbBinds = 30;
    census.culledBySize = 18;
    census.cachedShadowFaces = 9;
    census.emptyCascadesSkipped = 2;
    census.uploadBudgetDeferred = 3;
    census.lodSwitches = 7;

    const text = formatRenderReport({
      drawCalls: 120,
      instances: 420,
      culled: 85,
      triangles: 250_000,
      frameMs: 4.2,
      gpuMs: 3.1,
      gpuSpanMs: 3.5,
      gpuGapMs: 0.4,
      gpuPasses: { Opaque: 1.8, "shadow cascade 0": 0.9 },
      census,
      textures: { count: 40, bytes: 64 * 1024 * 1024 },
      meshes: { count: 25, bytes: 16 * 1024 * 1024 },
      msaaSamples: 4,
      pipelinesCached: 14,
      pipelinesPending: 1,
    });
    expect(text).toContain("pipe=12 bg=45 vb=30");
    expect(text).toContain("sizeCull=18 lod=7");
    expect(text).toContain("shadowCache=9 emptyCascades=2");
    expect(text).toContain("uploadDeferred=3");
    expect(text).toContain("msaa=4x pipelines=14 pending=1");
    expect(text).toContain("Opaque=1.80ms");

    resetRenderCensus(census);
    expect(census).toEqual(createRenderCensus());
  });

  it("orders opaque draws by pipelineId before sortKey while keeping translucent back-to-front", () => {
    const items = [
      { translucent: false, pipelineId: 2, sortKey: 10, distance: 5 },
      { translucent: false, pipelineId: 1, sortKey: 99, distance: 20 },
      { translucent: true, pipelineId: 1, sortKey: 1, distance: 5 },
      { translucent: true, pipelineId: 2, sortKey: 2, distance: 50 },
    ];
    items.sort(compareDraws);
    expect(items.map((i) => [i.translucent, i.pipelineId, i.distance])).toEqual([
      [false, 1, 20],
      [false, 2, 5],
      [true, 2, 50],
      [true, 1, 5],
    ]);
  });
});

/** Frames per second the limiter renders over `seconds` of a display refreshing at `refreshHz` with timing `jitter` (ms). */
function limitedRate(refreshHz: number, cap: number, seconds = 10, jitter = 0): { fps: number; worstGap: number } {
  const limiter = new FrameLimiter();
  const interval = 1000 / refreshHz;
  let rendered = 0;
  let last = -1;
  let worstGap = 0;
  let seed = 1;
  for (let i = 0; i * interval < seconds * 1000; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const now = 1000 + i * interval + (seed / 4294967296 - 0.5) * jitter;
    if (!limiter.shouldRender(now, cap))
      continue;

    rendered++;
    if (last >= 0)
      worstGap = Math.max(worstGap, now - last);
    last = now;
  }

  return { fps: rendered / seconds, worstGap };
}

describe("FrameLimiter", () => {
  it("renders every frame when uncapped or when the display is not faster than the cap", () => {
    expect(limitedRate(144, 0).fps).toBeCloseTo(144, 0);
    expect(limitedRate(60, 144).fps).toBeCloseTo(60, 0);
    expect(limitedRate(120, 144).fps).toBeCloseTo(120, 0);
    // At the cap, with display timing jitter and a display a hair faster than nominal: never a dropped frame.
    expect(limitedRate(144, 144, 10, 0.3).fps).toBeCloseTo(144, 0);
    expect(limitedRate(144.2, 144, 10, 0.3).worstGap).toBeLessThan(1000 / 144.2 + 0.5);
  });

  it("averages the cap on a display faster than it, instead of halving the refresh rate", () => {
    // Deciding from the time since the last frame alone gave 82.5 and 72 fps here.
    expect(limitedRate(165, 144).fps).toBeGreaterThan(140);
    expect(limitedRate(165, 144).fps).toBeLessThanOrEqual(144.5);
    expect(limitedRate(144, 120).fps).toBeGreaterThan(117);
    expect(limitedRate(144, 120).fps).toBeLessThanOrEqual(120.5);
    expect(limitedRate(240, 144, 10, 0.3).fps).toBeGreaterThan(115);
    expect(limitedRate(240, 60).fps).toBeCloseTo(60, 0);
    // An uncapped desktop loop (a callback every millisecond) holds the cap.
    expect(limitedRate(1000, 144).fps).toBeGreaterThan(140);
    expect(limitedRate(1000, 144).fps).toBeLessThanOrEqual(144.5);
    expect(limitedRate(1000, 240).fps).toBeGreaterThan(235);
    expect(limitedRate(1000, 240).fps).toBeLessThanOrEqual(241);
    expect(limitedRate(1000, 360).fps).toBeGreaterThan(350);
    expect(limitedRate(1000, 360).fps).toBeLessThanOrEqual(362);
  });

  it("does not burst after a stall", () => {
    const limiter = new FrameLimiter();
    const interval = 1000 / 240;
    let now = 1000;
    for (let i = 0; i < 100; i++, now += interval)
      limiter.shouldRender(now, 60);

    // A 200 ms hitch, then frames resume: renders keep at least half the cap's interval apart.
    now += 200;
    let last = -Infinity;
    for (let i = 0; i < 100; i++, now += interval) {
      if (!limiter.shouldRender(now, 60))
        continue;

      expect(now - last).toBeGreaterThanOrEqual(1000 / 60 / 2 - 0.5);
      last = now;
    }
  });
});
