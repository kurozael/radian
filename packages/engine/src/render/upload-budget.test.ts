import { beforeAll, describe, expect, it, vi } from "vitest";
import { UploadQueue } from "./upload-budget.ts";

beforeAll(() => {
  const g = globalThis as Record<string, unknown>;
  g.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
  g.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };
});

function mockDevice() {
  const events: string[] = [];
  const encoders: Array<{ label: string; finish: ReturnType<typeof vi.fn> }> = [];
  const submit = vi.fn(() => {
    events.push("submit");
  });
  const device = {
    createCommandEncoder: vi.fn((desc?: GPUObjectDescriptorBase) => {
      const enc = {
        label: desc?.label ?? "",
        finish: vi.fn(() => ({ label: desc?.label ?? "" })),
      };
      encoders.push(enc);
      events.push(`encoder:${enc.label}`);
      return enc;
    }),
    queue: { submit },
  } as unknown as GPUDevice;
  return { device, events, encoders, submit };
}

describe("UploadQueue (UploadBudget)", () => {
  it("executes immediately when no frame drain loop is active (headless/test fallback)", async () => {
    const { device, events, submit } = mockDevice();
    const queue = new UploadQueue();

    await queue.enqueue(device, {
      category: "textures",
      bytes: 1024,
      label: "tex",
      execute: () => events.push("execute"),
      onComplete: () => events.push("complete"),
    });

    expect(submit).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["encoder:tex", "execute", "submit", "complete"]);
    expect(queue.stats.texturesBytes).toBe(1024);
  });

  it("batches multiple uploads into one encoder and one queue.submit under byte and ms caps", async () => {
    let clock = 0;
    const { device, events, submit } = mockDevice();
    const queue = new UploadQueue({ maxBytesPerFrame: 1000, maxMsPerFrame: 5 }, () => clock);
    queue.setActiveDrain(true);

    const p1 = queue.enqueue(device, {
      category: "textures",
      bytes: 400,
      execute: () => {
        events.push("exec1");
        clock += 1;
      },
      onComplete: () => events.push("done1"),
    });
    const p2 = queue.enqueue(device, {
      category: "meshes",
      bytes: 500,
      execute: () => {
        events.push("exec2");
        clock += 1;
      },
      onComplete: () => events.push("done2"),
    });
    const p3 = queue.enqueue(device, {
      category: "textures",
      bytes: 400, // 400+500+400 = 1300 > 1000 -> deferred to frame 2
      execute: () => {
        events.push("exec3");
        clock += 1;
      },
      onComplete: () => events.push("done3"),
    });

    const r1 = queue.drain(device);
    expect(r1.tasksExecuted).toBe(2);
    expect(r1.bytesUploaded).toBe(900);
    expect(r1.remainingTasks).toBe(1);
    expect(r1.budgetCapped).toBe(true);
    expect(submit).toHaveBeenCalledTimes(1);
    // Staging destruction / onComplete MUST happen strictly AFTER queue.submit!
    expect(events).toEqual(["encoder:upload queue", "exec1", "exec2", "submit", "done1", "done2"]);
    await Promise.all([p1, p2]);

    const r2 = queue.drain(device);
    expect(r2.tasksExecuted).toBe(1);
    expect(r2.bytesUploaded).toBe(400);
    expect(r2.remainingTasks).toBe(0);
    expect(r2.budgetCapped).toBe(false);
    expect(submit).toHaveBeenCalledTimes(2);
    await p3;
  });

  it("guarantees forward progress via admits() for a single oversized asset in an empty frame", async () => {
    const { device } = mockDevice();
    const queue = new UploadQueue({ maxBytesPerFrame: 1024, maxMsPerFrame: 3 });
    queue.setActiveDrain(true);

    // Oversized 8 MiB asset > 1 KiB frame cap is still admitted when frame is empty!
    expect(queue.admits(0, 8 * 1024 * 1024)).toBe(true);
    expect(queue.admits(100, 8 * 1024 * 1024)).toBe(false);

    const done = queue.enqueue(device, {
      category: "textures",
      bytes: 8 * 1024 * 1024,
      execute: () => {},
    });

    const result = queue.drain(device);
    expect(result.tasksExecuted).toBe(1);
    expect(result.bytesUploaded).toBe(8 * 1024 * 1024);
    await done;
  });

  it("switches budgets in loading mode and applies read-ahead backpressure", async () => {
    const { device } = mockDevice();
    const queue = new UploadQueue({
      maxBytesPerFrame: 12 * 1024 * 1024,
      loadingMaxBytesPerFrame: 48 * 1024 * 1024,
      readAheadMaxBytes: 1000,
    });
    queue.setActiveDrain(true);

    expect(queue.activeBytesBudget).toBe(12 * 1024 * 1024);
    queue.setLoadingMode(true);
    expect(queue.activeBytesBudget).toBe(48 * 1024 * 1024);

    void queue.enqueue(device, { category: "textures", bytes: 1200, execute: () => {} });
    expect(queue.shouldBackpressure()).toBe(true);

    let resumed = false;
    const waitPromise = queue.waitForReadAheadRoom().then(() => {
      resumed = true;
    });
    await Promise.resolve();
    expect(resumed).toBe(false);

    queue.drain(device);
    await waitPromise;
    expect(resumed).toBe(true);
    expect(queue.stats.backpressureWaits).toBe(1);
  });

  it("defers onComplete when an external encoder is passed until notifySubmitted()", async () => {
    const { device } = mockDevice();
    const queue = new UploadQueue();
    queue.setActiveDrain(true);

    const extEncoder = device.createCommandEncoder({ label: "frame" });
    let destroyed = false;
    const p = queue.enqueue(device, {
      category: "textures",
      bytes: 256,
      execute: () => {},
      onComplete: () => {
        destroyed = true;
      },
    });

    queue.drain(device, extEncoder);
    await p;
    // External encoder hasn't been submitted yet -> staging buffer must NOT be destroyed yet!
    expect(destroyed).toBe(false);

    queue.notifySubmitted();
    expect(destroyed).toBe(true);
  });
});

describe("Async mesh LOD generation and TextureCache LRU eviction", () => {
  it("generates simplified LOD index ranges sharing the vertex buffer via MeshoptSimplifier", async () => {
    const { sphereMeshData, generateMeshLods, uploadPackedMesh, meshSubmeshForLod } = await import("./mesh.ts");
    const { packMesh } = await import("./codecs/mesh-packing.ts");

    const sphere = sphereMeshData(32, 32, 32);
    const packed = packMesh(sphere);
    const baseTris = sphere.indices.length / 3;

    const built = await generateMeshLods(sphere, packed, { maxLevels: 3 });
    expect(built).not.toBeNull();
    expect(built!.lods.length).toBeGreaterThan(1);
    expect(built!.lods[0].error).toBe(0);
    expect(built!.lods[0].submeshes[0].indexCount).toBe(sphere.indices.length);

    // Every generated LOD level reduces triangle count and has strictly non-decreasing error.
    for (let k = 1; k < built!.lods.length; k++) {
      expect(built!.lods[k].submeshes[0].indexCount).toBeLessThan(built!.lods[k - 1].submeshes[0].indexCount);
      expect(built!.lods[k].error).toBeGreaterThanOrEqual(built!.lods[k - 1].error);
      expect(built!.lods[k].submeshes[0].firstIndex).toBeGreaterThanOrEqual(baseTris * 3);
    }

    // Upload into a mock GPUDevice and verify GpuMesh exposes lods + lodErrors.
    const fakeDevice = {
      createBuffer: vi.fn((desc: GPUBufferDescriptor) => {
        const ab = new ArrayBuffer(desc.size);
        return {
          size: desc.size,
          getMappedRange: () => ab,
          unmap: vi.fn(),
        };
      }),
    } as unknown as GPUDevice;

    const gpuMesh = uploadPackedMesh(fakeDevice, built!.packed, "sphere", built!.lods);
    expect(gpuMesh.lods?.length).toBe(built!.lods.length);
    expect(gpuMesh.lodErrors?.length).toBe(built!.lods.length);
    expect(gpuMesh.lodErrors?.[0]).toBe(0);
    expect(meshSubmeshForLod(gpuMesh, 0, 1)).toEqual(built!.lods[1].submeshes[0]);
    expect(meshSubmeshForLod(gpuMesh, 0, 0)).toEqual(gpuMesh.submeshes[0]);
  });

  it("evicts idle textures over soft VRAM budget in TextureCache", async () => {
    const { TextureCache } = await import("./textures.ts");
    const { defaultRenderSettings } = await import("./render-settings.ts");

    const destroyed: string[] = [];
    const fakeDevice = {
      features: new Set<string>(),
      createSampler: vi.fn(() => ({})),
      createTexture: vi.fn((desc: GPUTextureDescriptor) => ({
        label: desc.label ?? "",
        width: Array.isArray(desc.size) ? desc.size[0] : 1,
        height: Array.isArray(desc.size) ? desc.size[1] : 1,
        format: desc.format,
        mipLevelCount: desc.mipLevelCount ?? 1,
        createView: vi.fn(() => ({})),
        destroy: vi.fn(),
      })),
      queue: { writeTexture: vi.fn() },
    } as unknown as GPUDevice;

    const settings = defaultRenderSettings();
    settings.textureVramBudgetMb = 1; // 1 MiB ceiling
    const cache = new TextureCache(fakeDevice, {
      settings,
      onTextureDestroyed: (_tex, path) => destroyed.push(path),
    });

    // Inject two ready entries to verify LRU ordering and >30s idle cutoff.
    const entries = (cache as unknown as { entries: Map<string, Record<string, unknown>> }).entries;
    const texOld = { destroy: vi.fn() };
    const texRecent = { destroy: vi.fn() };
    entries.set("srgb:old.png", {
      path: "old.png",
      status: "ready",
      texture: texOld,
      view: {},
      bytes: 800 * 1024,
      compressed: false,
      lastUsedFrame: 1,
      lastUsedAt: 1000,
    });
    entries.set("srgb:recent.png", {
      path: "recent.png",
      status: "ready",
      texture: texRecent,
      view: {},
      bytes: 800 * 1024,
      compressed: false,
      lastUsedFrame: 100,
      lastUsedAt: 40_000,
    });
    cache.stats.textures = 2;
    cache.stats.bytes = 1600 * 1024;

    // At t = 50_000 ms, old.png has been idle 49s (>30s), recent.png only 10s (<30s).
    const evicted = cache.beginFrame(200, 50_000);
    expect(evicted).toBe(1);
    expect(destroyed).toEqual(["old.png"]);
    expect(texOld.destroy).toHaveBeenCalledTimes(1);
    expect(texRecent.destroy).not.toHaveBeenCalled();
    expect(cache.stats.textures).toBe(1);
    expect(cache.stats.bytes).toBe(800 * 1024);
    expect(cache.stats.evicted).toBe(1);
    expect(cache.invalidationVersion).toBe(1);
  });

  it("never evicts active textures refreshed via touch() or drawn on the previous frame", async () => {
    const { TextureCache } = await import("./textures.ts");
    const { defaultRenderSettings } = await import("./render-settings.ts");

    const fakeDevice = {
      features: new Set<string>(),
      createSampler: vi.fn(() => ({})),
      createTexture: vi.fn((desc: GPUTextureDescriptor) => ({
        label: desc.label ?? "",
        width: Array.isArray(desc.size) ? desc.size[0] : 1,
        height: Array.isArray(desc.size) ? desc.size[1] : 1,
        format: desc.format,
        mipLevelCount: desc.mipLevelCount ?? 1,
        createView: vi.fn(() => ({})),
        destroy: vi.fn(),
      })),
      queue: { writeTexture: vi.fn() },
    } as unknown as GPUDevice;

    const settings = defaultRenderSettings();
    settings.textureVramBudgetMb = 1;
    const cache = new TextureCache(fakeDevice, { settings });

    const entries = (cache as unknown as { entries: Map<string, Record<string, unknown>> }).entries;
    const texActive = { destroy: vi.fn() };
    const texPaused = { destroy: vi.fn() };
    const activeEntry = {
      path: "active.png",
      status: "ready",
      texture: texActive,
      view: {},
      bytes: 900 * 1024,
      compressed: false,
      lastUsedFrame: 1,
      lastUsedAt: 1000,
    };
    const pausedEntry = {
      path: "paused.png",
      status: "ready",
      texture: texPaused,
      view: {},
      bytes: 900 * 1024,
      compressed: false,
      lastUsedFrame: 199,
      lastUsedAt: 1000,
    };
    entries.set("srgb:active.png", activeEntry);
    entries.set("srgb:paused.png", pausedEntry);
    cache.stats.textures = 2;
    cache.stats.bytes = 1800 * 1024;

    // Active material refreshes its usage token on frame 198 at t = 25_000 ms (before the 30s idle cutoff).
    cache.beginFrame(198, 25_000);
    cache.touch([activeEntry]);

    // Frame 199 at t = 45_000 ms: activeEntry was refreshed at 25s (only 20s ago), and pausedEntry was used on frame 199.
    expect(cache.beginFrame(199, 45_000)).toBe(0);
    cache.touch([activeEntry]);

    // Frame 200 after a wall-clock jump to t = 80_000 ms: both entries were used on frame 199
    // (currentFrame - lastUsedFrame < 2), so neither is evicted.
    const evicted = cache.beginFrame(200, 80_000);
    expect(evicted).toBe(0);
    expect(texActive.destroy).not.toHaveBeenCalled();
    expect(texPaused.destroy).not.toHaveBeenCalled();
    expect(cache.invalidationVersion).toBe(0);
  });
});
