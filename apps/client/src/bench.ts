// Client scene-scale benchmark: `?bench=ships&count=2000`, `?bench=asteroids&count=3000`, `?bench=explosions&count=150`
// or `?bench=mixed&count=1500`. Spawns real Vast prefabs, then times a fixed number of frames back to back (no
// requestAnimationFrame, so it also runs in a hidden tab) and reports CPU ms per phase - scene tick, particle
// simulation, draw collection and culling, batching, instance upload, shadow / main / particle / post encoding,
// queue submit - plus GPU time as submit-to-idle wall time (the CPU waits for the queue every frame).
//
// Options: `frames` (default 300), `warmup` (60), `w` / `h` (render size in device pixels, default 1920x1080),
// `move=0` to keep ships still, `shadows=0` to skip the sun's shadows, `passes=0` to skip per-pass GPU timestamps
// (on by default when the device has `timestamp-query`), `gpuparticles=0` to simulate every particle effect on the CPU.
// Results land in `window.__vastBench`.
import {
  AmbientLight,
  Angles,
  CameraComponent,
  Color,
  Component,
  DirectionalLight,
  GameObject,
  Log,
  ModelRenderer,
  ParticleGameSystem,
  PrefabFile,
  Rotation,
  Time,
  Vector3,
  register,
  type Renderer,
  type Scene,
} from "@radianengine/engine/client";

/** Prefabs each benchmark kind spawns. */
const PREFABS: Record<string, string[]> = {
  ships: ["mule", "talon", "navigator", "reaver", "solace", "dirge", "mirage", "wraith", "hollow", "banshee"].map((n) => `prefabs/ships/${n}.prefab`),
  asteroids: ["aurex", "cindrite", "cognite", "cuprite", "drossite", "ferrite", "lumen", "pyrite", "tholite"].map((n) => `prefabs/asteroids/${n}asteroid.prefab`),
  explosions: ["prefabs/particles/explosion.medium.prefab"],
};

/** Summary of one timed phase. */
export interface PhaseStats {
  /** Mean ms per frame. */
  mean: number;
  /** Median ms per frame. */
  p50: number;
  /** 95th percentile ms per frame. */
  p95: number;
  /** Fastest frame's ms: the least disturbed by other GPU or CPU work on the machine. */
  min: number;
}

/** What the benchmark reports in `window.__vastBench`. */
export interface ClientBenchResult {
  /** The benchmark kind. */
  kind: string;
  /** Requested instance count. */
  count: number;
  /** Live GameObjects when timing started. */
  objects: number;
  /** Render target size. */
  width: number;
  /** Render target height. */
  height: number;
  /** Frames timed. */
  frames: number;
  /** Per-phase CPU ms. */
  phases: Record<string, PhaseStats>;
  /**
   * GPU ms per frame: wall time from the frame's submit until the queue reported idle. The CPU waits for idle
   * every frame, so this is the GPU's execution time plus a little scheduling latency.
   */
  gpu: PhaseStats;
  /**
   * Experimental: timestamp queries written by empty compute passes submitted before and after the frame. On
   * Dawn/D3D12 these did not bracket the frame's render passes (they read ~0.1 ms against several ms of real
   * work), so treat them as unreliable until the renderer writes timestamps from its own passes.
   */
  timestampBracket: PhaseStats | null;
  /** GPU ms per render or compute pass label from the renderer's timestamp queries (empty when unsupported). */
  gpuPasses: Record<string, PhaseStats>;
  /** Renderer counters from the last frame. */
  stats: { drawCalls: number; instances: number; culled: number; triangles: number };
  /** Live particles at the end. */
  particles: number;
  /** JS heap growth over the timed frames in MB, when the browser reports it. */
  heapGrowthMB: number | null;
  /** Renderer methods the benchmark expected but could not wrap (renamed since). */
  missingHooks: string[];
}

/** Bobs and turns a spawned ship so its world transform (and every child's) is dirty each frame, like an interpolated view. */
@register("Bench.ClientMover", { hidden: true })
class BenchMover extends Component {
  /** Phase offset so ships don't move in lockstep. */
  phase = 0;
  /** Spawn position. */
  home = Vector3.zero;

  protected override onUpdate(): void {
    const t = Time.now + this.phase;
    this.worldPosition = new Vector3(this.home.x + Math.sin(t * 0.7) * 60, this.home.y + Math.cos(t * 0.5) * 60, this.home.z + Math.sin(t) * 20);
    this.worldRotation = Rotation.from(Math.sin(t) * 10, t * 15, Math.cos(t * 0.8) * 20);
  }
}

/** Accumulates per-frame time for named phases. */
class PhaseTimer {
  /** Samples per phase, one per frame. */
  readonly samples = new Map<string, number[]>();
  /** Time accumulated for the frame in progress. */
  private readonly current = new Map<string, number>();

  /** Add `ms` to `phase` for this frame. */
  add(phase: string, ms: number): void {
    this.current.set(phase, (this.current.get(phase) ?? 0) + ms);
  }

  /** Close the frame: every known phase gets a sample (zero when it did not run). */
  endFrame(): void {
    for (const name of this.current.keys())
      if (!this.samples.has(name))
        this.samples.set(name, []);

    for (const [name, list] of this.samples)
      list.push(this.current.get(name) ?? 0);

    this.current.clear();
  }

  /** Drop every sample (after warm-up). */
  reset(): void {
    this.samples.clear();
    this.current.clear();
  }
}

/** mean / p50 / p95 of samples. */
function summarize(samples: number[]): PhaseStats {
  if (samples.length === 0)
    return { mean: 0, p50: 0, p95: 0, min: 0 };

  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  return { mean: samples.reduce((a, b) => a + b, 0) / samples.length, p50: at(0.5), p95: at(0.95), min: sorted[0] };
}

/** Replace `target[name]` with a version that reports its duration to `timer`. Returns false when absent. */
function wrap(target: object, name: string, timer: PhaseTimer, phase = name): boolean {
  const record = target as Record<string, unknown>;
  const original = record[name];
  if (typeof original !== "function")
    return false;

  record[name] = function timed(this: unknown, ...args: unknown[]): unknown {
    const started = performance.now();
    try {
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    } finally {
      timer.add(phase, performance.now() - started);
    }
  };

  return true;
}

/** Brackets each frame's queue submission with timestamp queries, when the device supports them. */
class GpuTimer {
  /** Two timestamps: before and after the frame. */
  private readonly querySet: GPUQuerySet;
  /** Resolve target for the query set. */
  private readonly resolve: GPUBuffer;
  /** Mappable copy of the resolved timestamps. */
  private readonly readback: GPUBuffer;
  /** GPU ms of the last frame read back. */
  lastMs = 0;

  /** Set up the queries; check {@link GpuTimer.supported} first. */
  constructor(private readonly device: GPUDevice) {
    this.querySet = device.createQuerySet({ type: "timestamp", count: 2 });
    this.resolve = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    this.readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  }

  /** Whether the device was created with timestamp queries. */
  static supported(device: GPUDevice): boolean {
    return device.features.has("timestamp-query");
  }

  /** Command buffers to submit before and after a frame's own. */
  bracket(): { before: GPUCommandBuffer; after: GPUCommandBuffer } {
    const begin = this.device.createCommandEncoder({ label: "bench timestamp begin" });
    begin.beginComputePass({ timestampWrites: { querySet: this.querySet, beginningOfPassWriteIndex: 0 } }).end();
    const end = this.device.createCommandEncoder({ label: "bench timestamp end" });
    end.beginComputePass({ timestampWrites: { querySet: this.querySet, endOfPassWriteIndex: 1 } }).end();
    end.resolveQuerySet(this.querySet, 0, 2, this.resolve, 0);
    end.copyBufferToBuffer(this.resolve, 0, this.readback, 0, 16);
    return { before: begin.finish(), after: end.finish() };
  }

  /** Read the bracketed frame's GPU duration (call after the queue is idle). */
  async read(): Promise<number> {
    await this.readback.mapAsync(GPUMapMode.READ);
    const times = new BigUint64Array(this.readback.getMappedRange().slice(0));
    this.readback.unmap();
    this.lastMs = Number(times[1] - times[0]) / 1e6;
    return this.lastMs;
  }
}

/** Instantiate `count` prefabs from `paths` spread through a cube of side `extent`, optionally with movers. */
async function spawnField(scene: Scene, paths: string[], count: number, extent: number, move: boolean, seed: number): Promise<GameObject[]> {
  const prefabs = await Promise.all(paths.map((p) => PrefabFile.load(p).ready));
  const loaded = prefabs.filter((p) => p.isLoaded);
  if (loaded.length === 0) {
    Log.warning(`[Bench] none of ${paths.join(", ")} loaded`);
    return [];
  }

  let state = seed;
  const random = () => ((state = (state * 1664525 + 1013904223) >>> 0) / 4294967296);
  const spawned: GameObject[] = [];
  for (let i = 0; i < count; i++) {
    const position = new Vector3((random() - 0.5) * extent, (random() - 0.5) * extent, (random() - 0.5) * extent * 0.4);
    const go = loaded[i % loaded.length].instantiate({ parent: scene, position, rotation: Rotation.fromYaw(random() * 360) });
    if (!go)
      continue;

    if (move) {
      const mover = go.addComponent(BenchMover);
      mover.home = position;
      mover.phase = random() * 100;
    }

    spawned.push(go);
  }

  const renderers = spawned.flatMap((go) => go.getComponentsInChildren(ModelRenderer, true));
  await Promise.all(renderers.map((r) => r.model?.ready));
  return spawned;
}

/** Keeps roughly `count` explosions alive by spawning replacements at a steady rate. */
class ExplosionField {
  /** Fractional explosions owed to the next frame. */
  private budget = 0;
  /** Spawned explosions, oldest first. */
  private readonly live: Array<{ go: GameObject; bornAt: number }> = [];
  /** The loaded explosion prefab. */
  private prefab: PrefabFile | null = null;
  /** Placement generator state. */
  private state = 7;

  /** Keep `count` alive within a cube of side `extent`. */
  constructor(private readonly scene: Scene, private readonly count: number, private readonly extent: number) {}

  /** Load the prefab and spawn the first wave, staggered. */
  async start(): Promise<void> {
    const prefab = await PrefabFile.load(PREFABS.explosions[0]).ready;
    this.prefab = prefab.isLoaded ? prefab : null;
  }

  /** Spawn this frame's share (lifetime ~2 s) and retire anything older than 4 s. */
  step(dt: number): void {
    if (!this.prefab)
      return;

    this.budget += (this.count / 2) * dt;
    const random = () => ((this.state = (this.state * 1664525 + 1013904223) >>> 0) / 4294967296);
    while (this.budget >= 1) {
      this.budget--;
      const position = new Vector3((random() - 0.5) * this.extent, (random() - 0.5) * this.extent, (random() - 0.5) * this.extent * 0.4);
      const go = this.prefab.instantiate({ parent: this.scene, position });
      if (go)
        this.live.push({ go, bornAt: Time.now });
    }

    while (this.live.length > 0 && (Time.now - this.live[0].bornAt > 4 || !this.live[0].go.isValid)) {
      const oldest = this.live.shift()!;
      if (oldest.go.isValid)
        oldest.go.destroy();
    }
  }
}

/** Build the bench scene, run it and publish the result. */
export async function runClientBench(scene: Scene, renderer: Renderer, params: URLSearchParams, ui: HTMLElement): Promise<ClientBenchResult> {
  const kind = params.get("bench") || "ships";
  const count = Number(params.get("count") ?? 1000);
  const frames = Number(params.get("frames") ?? 300);
  const warmup = Number(params.get("warmup") ?? 60);
  const width = Number(params.get("w") ?? 1920);
  const height = Number(params.get("h") ?? 1080);
  const move = params.get("move") !== "0";
  const shadows = params.get("shadows") !== "0";
  const passTiming = params.get("passes") !== "0" && renderer.gpuTiming.supported;
  renderer.particles.gpu.enabled = params.get("gpuparticles") !== "0";
  renderer.gpuTiming.enabled = passTiming;

  const panel = document.createElement("pre");
  panel.className = "debug-stats";
  panel.style.whiteSpace = "pre";
  ui.append(panel);
  const show = (text: string) => (panel.textContent = text);
  show(`Bench ${kind} x${count}: loading...`);

  // A fixed render size regardless of window, pane size or pixel ratio, so runs compare (a hidden pane has no
  // layout size, so the canvas attributes carry it too).
  const canvas = renderer.gpu.canvas;
  renderer.maxPixelRatio = 1;
  canvas.width = width;
  canvas.height = height;
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;

  const extent = 4000 * Math.cbrt(Math.max(1, count) / 100);
  const cameraObject = new GameObject(true, "Bench Camera", scene);
  const camera = cameraObject.addComponent(CameraComponent);
  camera.fieldOfView = 80;
  camera.zNear = 8;
  camera.backgroundColor = new Color(0.01, 0.012, 0.02, 1);

  const sun = new GameObject(true, "Sun", scene);
  sun.worldRotation = Rotation.from(new Angles(50, 135, 0));
  const light = sun.addComponent(DirectionalLight);
  light.lightColor = new Color(1.6, 1.5, 1.3, 1);
  light.shadows = shadows;
  new GameObject(true, "Ambient", scene).addComponent(AmbientLight).color = new Color(0.05, 0.06, 0.08, 1);

  let explosions: ExplosionField | null = null;
  if (kind === "ships" || kind === "asteroids")
    await spawnField(scene, PREFABS[kind], count, extent, kind === "ships" && move, 1);
  else if (kind === "mixed") {
    await spawnField(scene, PREFABS.ships, Math.round(count * 0.4), extent, move, 1);
    await spawnField(scene, PREFABS.asteroids, Math.round(count * 0.6), extent, false, 2);
    explosions = new ExplosionField(scene, Math.max(10, Math.round(count / 20)), extent);
  } else if (kind === "explosions") {
    explosions = new ExplosionField(scene, count, extent);
  }

  await explosions?.start();

  // Hooks: the renderer's frame stages and the particle step, wrapped on the instances (no engine edits needed).
  const timer = new PhaseTimer();
  const missingHooks: string[] = [];
  const r = renderer as unknown as Record<string, object>;
  for (const name of ["collectDraws", "buildBatches", "uploadInstances", "writeFrameUniforms", "shadowPass", "screenSpacePass", "mainPass", "compositePass"])
    if (!wrap(renderer, name, timer))
      missingHooks.push(name);
  if (!r.particles || !wrap(r.particles, "render", timer, "particlePass"))
    missingHooks.push("particles.render");

  const particleSystem = scene.getSystem(ParticleGameSystem);
  if (!particleSystem || !wrap(particleSystem, "updateParticles", timer, "particleSimulation"))
    missingHooks.push("ParticleGameSystem.updateParticles");

  const device = renderer.gpu.device;
  const gpuTimer = GpuTimer.supported(device) ? new GpuTimer(device) : null;
  const queue = device.queue;
  const submit = queue.submit.bind(queue);
  let inFrame = false;
  queue.submit = (buffers: Iterable<GPUCommandBuffer>) => {
    const started = performance.now();
    if (gpuTimer && inFrame) {
      const { before, after } = gpuTimer.bracket();
      submit([before, ...buffers, after]);
    } else {
      submit(buffers);
    }
    timer.add("submit", performance.now() - started);
  };

  const gpuSamples: number[] = [];
  const idleSamples: number[] = [];
  const passSamples = new PhaseTimer();
  const dt = 1 / 60;
  const orbit = extent * 0.55;
  const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
  let heapStart = 0;

  const placeCamera = (frame: number) => {
    const angle = frame * 0.004;
    cameraObject.worldPosition = new Vector3(Math.cos(angle) * orbit, Math.sin(angle) * orbit, orbit * 0.35);
    cameraObject.worldRotation = Rotation.lookAt(cameraObject.worldPosition.neg());
  };

  // Materials and textures stream in after the models: render (untimed) until the drawn instance count has been
  // stable for a second, so the timed frames see the finished scene rather than the loading one.
  const settleStarted = performance.now();
  let stableSince = performance.now();
  let lastInstances = -1;
  while (performance.now() - settleStarted < 30_000) {
    placeCamera(0);
    scene.tick(0);
    renderer.render(scene);
    await queue.onSubmittedWorkDone();
    await new Promise((resolve) => setTimeout(resolve, 16));
    if (renderer.stats.instances !== lastInstances) {
      lastInstances = renderer.stats.instances;
      stableSince = performance.now();
    } else if (performance.now() - stableSince > 1000) {
      break;
    }

    show(`Bench ${kind} x${count}: waiting for materials (${lastInstances} instances drawn)`);
  }

  for (let frame = 0; frame < warmup + frames; frame++) {
    if (frame === warmup) {
      timer.reset();
      gpuSamples.length = 0;
      idleSamples.length = 0;
      passSamples.reset();
      heapStart = memory?.usedJSHeapSize ?? 0;
    }

    placeCamera(frame);

    const tickStarted = performance.now();
    explosions?.step(dt);
    scene.tick(dt);
    const tickEnded = performance.now();
    inFrame = true;
    renderer.render(scene);
    inFrame = false;
    const renderEnded = performance.now();
    timer.add("scene.tick", tickEnded - tickStarted);
    timer.add("renderer.render", renderEnded - tickEnded);
    timer.add("cpuFrame", renderEnded - tickStarted);

    const submitted = performance.now();
    await queue.onSubmittedWorkDone();
    const idle = performance.now() - submitted;
    idleSamples.push(idle);
    if (gpuTimer)
      gpuSamples.push(await gpuTimer.read());
    if (passTiming) {
      await renderer.gpuTiming.settled();
      for (const [name, ms] of Object.entries(renderer.stats.gpuPasses))
        passSamples.add(name, ms);
      passSamples.add("total", renderer.stats.gpuMs);
      passSamples.endFrame();
    }
    timer.endFrame();

    if (frame % 30 === 0)
      show(`Bench ${kind} x${count}: frame ${frame}/${warmup + frames}`);
  }

  queue.submit = submit;
  renderer.gpuTiming.enabled = false;
  let particles = 0;
  for (const go of scene.getAllObjects())
    for (const c of go.components)
      particles += (c as unknown as { liveParticleCount?: number }).liveParticleCount ?? 0;

  const phases: Record<string, PhaseStats> = {};
  for (const [name, samples] of timer.samples)
    phases[name] = summarize(samples);

  const gpuPasses: Record<string, PhaseStats> = {};
  for (const [name, samples] of passSamples.samples)
    gpuPasses[name] = summarize(samples);

  const stats = renderer.stats;
  const result: ClientBenchResult = {
    kind,
    count,
    objects: scene.getAllObjects().length,
    width,
    height,
    frames,
    phases,
    gpu: summarize(idleSamples),
    timestampBracket: gpuTimer ? summarize(gpuSamples) : null,
    gpuPasses,
    stats: { drawCalls: stats.drawCalls, instances: stats.instances, culled: stats.culled, triangles: stats.triangles },
    particles,
    heapGrowthMB: memory ? (memory.usedJSHeapSize - heapStart) / 1048576 : null,
    missingHooks,
  };

  const order = ["cpuFrame", "scene.tick", "particleSimulation", "renderer.render", "writeFrameUniforms", "collectDraws", "buildBatches", "uploadInstances", "shadowPass", "screenSpacePass", "mainPass", "particlePass", "compositePass", "submit"];
  const lines = [`Bench ${kind} x${count} (${result.objects} objects, ${width}x${height}, ${frames} frames)`, "phase                  mean     p50     p95  (ms)"];
  for (const name of [...order, ...Object.keys(phases).filter((n) => !order.includes(n))]) {
    const p = phases[name];
    if (p)
      lines.push(`${name.padEnd(20)} ${p.mean.toFixed(2).padStart(7)} ${p.p50.toFixed(2).padStart(7)} ${p.p95.toFixed(2).padStart(7)}`);
  }
  lines.push("gpu (submit -> idle)".padEnd(20) + ` ${result.gpu.mean.toFixed(2).padStart(7)} ${result.gpu.p50.toFixed(2).padStart(7)} ${result.gpu.p95.toFixed(2).padStart(7)}`);
  const passNames = Object.keys(gpuPasses).sort((a, b) => gpuPasses[b].mean - gpuPasses[a].mean);
  for (const name of passNames)
    if (gpuPasses[name].mean >= 0.01)
      lines.push(`  gpu ${name.slice(0, 24).padEnd(24)} ${gpuPasses[name].mean.toFixed(2).padStart(7)} ${gpuPasses[name].p50.toFixed(2).padStart(7)} ${gpuPasses[name].p95.toFixed(2).padStart(7)}`);
  lines.push(`${stats.drawCalls} draws, ${stats.instances} instances, ${stats.culled} culled, ${(stats.triangles / 1e6).toFixed(2)}M triangles, ${particles} particles`);
  if (result.heapGrowthMB !== null)
    lines.push(`heap growth ${result.heapGrowthMB.toFixed(1)} MB over ${frames} frames`);
  if (missingHooks.length > 0)
    lines.push(`missing hooks: ${missingHooks.join(", ")}`);

  show(lines.join("\n"));
  Log.info(`[Bench] ${JSON.stringify(result)}`);
  Object.assign(globalThis, { __vastBench: { done: true, result } });
  return result;
}
