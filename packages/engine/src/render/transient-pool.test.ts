import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_IDLE_RENDERS_BEFORE_RELEASE,
  TransientTexturePool,
  transientFormatBytes,
} from "./transient-pool.ts";

beforeAll(() => {
  const g = globalThis as Record<string, unknown>;
  g.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };
});

function mockDevice() {
  let nextId = 1;
  const created: Array<{ id: number; label: string; destroy: ReturnType<typeof vi.fn> }> = [];
  const device = {
    createTexture: vi.fn((desc: GPUTextureDescriptor) => {
      const tex = {
        id: nextId++,
        label: desc.label ?? "",
        destroy: vi.fn(),
        createView: vi.fn(() => ({ label: `${desc.label} view` })),
      };
      created.push(tex);
      return tex;
    }),
  } as unknown as GPUDevice;
  return { device, created };
}

describe("TransientTexturePool", () => {
  it("reuses matching textures across renders and allocates a second one when borrowed twice in one render", () => {
    const { device, created } = mockDevice();
    const pool = new TransientTexturePool(device);

    const desc = {
      width: 1280,
      height: 720,
      format: "rgba16float" as GPUTextureFormat,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    };

    const a = pool.acquire("postScratch", desc);
    const b = pool.acquire("postScratch", desc);
    expect(a.texture).not.toBe(b.texture);
    expect(created).toHaveLength(2);
    expect(pool.stats.loanedTextures).toBe(2);
    expect(pool.stats.misses).toBe(2);

    pool.endRender();
    expect(pool.stats.loanedTextures).toBe(0);

    // Next render reuses existing textures with 0 allocations.
    const a2 = pool.acquire("postScratch", desc);
    const b2 = pool.acquire("postScratch", desc);
    expect(a2.texture).toBe(a.texture);
    expect(b2.texture).toBe(b.texture);
    expect(created).toHaveLength(2);
    expect(pool.stats.hits).toBe(2);
  });

  it("keys distinctly on role, dimensions, format, sampleCount, and usage", () => {
    const { device, created } = mockDevice();
    const pool = new TransientTexturePool(device);
    const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;

    pool.acquire("pick", { width: 512, height: 512, format: "r32uint", usage });
    pool.endRender();

    // Different role -> new allocation
    pool.acquire("pickDepth", { width: 512, height: 512, format: "r32uint", usage });
    // Different sampleCount -> new allocation
    pool.acquire("pick", { width: 512, height: 512, format: "r32uint", usage, sampleCount: 4 });
    // Different size -> new allocation
    pool.acquire("pick", { width: 1024, height: 512, format: "r32uint", usage });

    expect(created).toHaveLength(4);
  });

  it("evicts idle textures after IdleRendersBeforeRelease and fires per-texture destroy callbacks", () => {
    const { device, created } = mockDevice();
    const destroyed: Array<{ texture: GPUTexture; role: string }> = [];
    const pool = new TransientTexturePool(device, {
      idleRendersBeforeRelease: DEFAULT_IDLE_RENDERS_BEFORE_RELEASE,
      onDestroy: (texture, role) => destroyed.push({ texture, role }),
    });

    const pick = pool.acquire("pick", {
      width: 256,
      height: 256,
      format: "r32uint",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    expect(pool.stats.estimatedBytes).toBe(256 * 256 * transientFormatBytes("r32uint"));
    pool.endRender(); // returns pick (idle = 0)

    // 7 idle renders: still alive
    for (let i = 0; i < DEFAULT_IDLE_RENDERS_BEFORE_RELEASE - 1; i++) {
      expect(pool.endRender()).toBe(0);
    }
    expect(pool.stats.totalTextures).toBe(1);
    expect(destroyed).toHaveLength(0);

    // 8th idle render: evicted and destroyed!
    expect(pool.endRender()).toBe(1);
    expect(pool.stats.totalTextures).toBe(0);
    expect(pool.stats.estimatedBytes).toBe(0);
    expect(pool.stats.evictedCount).toBe(1);
    expect(destroyed).toEqual([{ texture: pick.texture, role: "pick" }]);
    expect(created[0].destroy).toHaveBeenCalledTimes(1);
  });

  it("supports adding/removing destroy listeners and cleans up all textures on dispose", () => {
    const { device, created } = mockDevice();
    const pool = new TransientTexturePool(device);
    const cb = vi.fn();
    pool.addDestroyListener(cb);

    pool.acquire("fogScratch", { width: 64, height: 64, format: "rgba16float", usage: GPUTextureUsage.RENDER_ATTACHMENT });
    pool.acquire("bloom", { width: 64, height: 64, format: "rgb10a2unorm", usage: GPUTextureUsage.RENDER_ATTACHMENT });

    pool.dispose();
    expect(cb).toHaveBeenCalledTimes(2);
    expect(created[0].destroy).toHaveBeenCalledTimes(1);
    expect(created[1].destroy).toHaveBeenCalledTimes(1);
    expect(pool.stats.totalTextures).toBe(0);
    expect(pool.stats.estimatedBytes).toBe(0);

    pool.removeDestroyListener(cb);
    pool.acquire("bloom", { width: 32, height: 32, format: "rgb10a2unorm", usage: GPUTextureUsage.RENDER_ATTACHMENT });
    pool.dispose();
    expect(cb).toHaveBeenCalledTimes(2);
  });
});
