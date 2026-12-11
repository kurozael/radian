import { afterEach, describe, expect, it, vi } from "vitest";
import { LoadingScreen } from "../boot/loading-screen.ts";
import { ContentInstall, InstallFailedError, InstallStorageError, type ContentInstallList } from "./content-install.ts";
import { AssetDownloads } from "./downloads.ts";
import { AssetPrefetch } from "./prefetch.ts";
import { ResourceLibrary } from "./resource-library.ts";

afterEach(() => {
  ContentInstall.reset();
  AssetDownloads.reset();
  AssetPrefetch.reset();
  vi.unstubAllGlobals();
});

/** An in-memory Cache Storage cache holding `urls`, recording what is stored and removed. */
function fakeCaches(urls: string[] = []) {
  const stored = new Map<string, Response>(urls.map((url) => [url, new Response("old")]));
  const cache = {
    keys: async () => [...stored.keys()].map((url) => ({ url })),
    put: async (url: string, response: Response) => void stored.set(url, response),
    delete: async (request: { url: string }) => stored.delete(request.url),
  };
  vi.stubGlobal("caches", { open: async () => cache });
  return stored;
}

/** A fetch answering each URL with `bytes` bytes, failing the first `failures[url]` attempts with a 503. */
function fakeFetch(sizes: Record<string, number>, failures: Record<string, number> = {}) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    if ((failures[url] ?? 0) > 0) {
      failures[url]--;
      return new Response("busy", { status: 503 });
    }

    if (!(url in sizes))
      return new Response("missing", { status: 404 });

    return new Response(new Uint8Array(sizes[url]), { headers: { "Content-Type": "application/octet-stream" } });
  }));
  return calls;
}

const BASE = "https://play.example/";

describe("ContentInstall", () => {
  it("lists assets through the provider's URLs and bundle files from the page", () => {
    const list: ContentInstallList = { version: 1, cache: "c", assets: [["models/a.glb", 10]], static: [["static/x.js", 5]] };
    const files = ContentInstall.files(list, (path) => `/assets/${path}?v=h`, BASE);
    expect(files).toEqual([
      { url: "https://play.example/assets/models/a.glb?v=h", path: "models/a.glb", bytes: 10 },
      { url: "https://play.example/static/x.js", path: "static/x.js", bytes: 5 },
    ]);
  });

  it("keeps sixteen downloads in flight and starts the largest files first", async () => {
    fakeCaches();
    const sizes: Record<string, number> = {};
    const files = Array.from({ length: 40 }, (_, i) => ({ url: `${BASE}f${i}`, path: `f${i}`, bytes: (i % 7) * 10 + 1 }));
    for (const file of files)
      sizes[file.url] = file.bytes;
    let inFlight = 0;
    let peak = 0;
    const order: number[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      order.push(sizes[url]);
      peak = Math.max(peak, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight--;
      return new Response(new Uint8Array(sizes[url]));
    }));
    await ContentInstall.run(files, "c");
    expect(peak).toBe(16);
    expect(order.slice(0, 16).every((bytes) => bytes >= 41)).toBe(true);
  });

  it("downloads only what the cache lacks, past the service worker, and drops files of older builds", async () => {
    const stored = fakeCaches([`${BASE}a?v=1`, `${BASE}old?v=0`, `${BASE}__vast-installed`]);
    const calls = fakeFetch({ [`${BASE}b?v=1`]: 30, [`${BASE}c?v=1`]: 20 });
    const files = [{ url: `${BASE}a?v=1`, path: "a", bytes: 10 }, { url: `${BASE}b?v=1`, path: "b", bytes: 30 }, { url: `${BASE}c?v=1`, path: "c", bytes: 20 }];
    const plans: unknown[] = [];

    const stats = await ContentInstall.run(files, "vast-test-assets", { onPlan: (plan) => plans.push(plan) });

    expect(calls.map((c) => c.url).sort()).toEqual([`${BASE}b?v=1`, `${BASE}c?v=1`]);
    expect(calls.every((c) => c.headers[ContentInstall.header] === "1")).toBe(true);
    expect([...stored.keys()].sort()).toEqual([`${BASE}__vast-installed`, `${BASE}a?v=1`, `${BASE}b?v=1`, `${BASE}c?v=1`]);
    expect(plans).toEqual([{ files: 2, bytes: 50, installed: 1, updating: true }]);
    expect(stats).toMatchObject({ files: 3, installedFiles: 1, downloadedFiles: 2, downloadedBytes: 50, removedFiles: 1 });
    expect(ContentInstall.complete).toBe(true);
    // Every download was tracked, so the loading screen showed the install's size.
    expect(AssetDownloads.lifetime).toMatchObject({ files: 2, finishedFiles: 2, failedFiles: 0, bytes: 50 });
  });

  it("calls a first install with some files already cached an install, not an update", async () => {
    fakeCaches([`${BASE}a`]);
    fakeFetch({ [`${BASE}b`]: 2 });
    const plans: Array<{ updating: boolean }> = [];
    await ContentInstall.run([{ url: `${BASE}a`, path: "a", bytes: 1 }, { url: `${BASE}b`, path: "b", bytes: 2 }], "c", { onPlan: (plan) => plans.push(plan) });
    await ContentInstall.run([{ url: `${BASE}a`, path: "a", bytes: 1 }, { url: `${BASE}b`, path: "b", bytes: 2 }], "c", { onPlan: (plan) => plans.push(plan) });
    expect(plans.map((plan) => plan.updating)).toEqual([false, true]);
  });

  it("retries a file that fails for a moment", async () => {
    vi.useFakeTimers();
    try {
      const stored = fakeCaches();
      fakeFetch({ [`${BASE}a`]: 4 }, { [`${BASE}a`]: 2 });
      const run = ContentInstall.run([{ url: `${BASE}a`, path: "a", bytes: 4 }], "c");
      await vi.runAllTimersAsync();
      await run;
      expect(stored.has(`${BASE}a`)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("finishes the other files, then reports the ones that failed and keeps what arrived", async () => {
    const stored = fakeCaches();
    fakeFetch({ [`${BASE}a`]: 4 });
    const run = ContentInstall.run([{ url: `${BASE}a`, path: "a", bytes: 4 }, { url: `${BASE}gone`, path: "gone", bytes: 4 }], "c");
    await expect(run).rejects.toBeInstanceOf(InstallFailedError);
    await run.catch((error: InstallFailedError) => expect(error.failed).toEqual([{ path: "gone", reason: "HTTP 404 for gone" }]));
    expect(stored.has(`${BASE}a`)).toBe(true);
    expect(ContentInstall.complete).toBe(false);
  });

  it("rejects a file that arrives with the wrong size", async () => {
    vi.useFakeTimers();
    try {
      fakeCaches();
      fakeFetch({ [`${BASE}a`]: 3 });
      const run = ContentInstall.run([{ url: `${BASE}a`, path: "a", bytes: 4 }], "c", { attempts: 2 });
      const settled = run.catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      expect(await settled).toBeInstanceOf(InstallFailedError);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops before downloading when the browser has too little room, and asks for persistent storage", async () => {
    fakeCaches();
    const calls = fakeFetch({ [`${BASE}a`]: 4 });
    const persist = vi.fn(async () => true);
    vi.stubGlobal("navigator", { storage: { persist, persisted: async () => false, estimate: async () => ({ quota: 100 * 1024 * 1024, usage: 90 * 1024 * 1024 }) } });
    await expect(ContentInstall.run([{ url: `${BASE}a`, path: "a", bytes: 4 }], "c")).rejects.toBeInstanceOf(InstallStorageError);
    expect(persist).toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("makes prefetching a no-op once everything is installed", async () => {
    fakeCaches();
    await ContentInstall.run([], "c");
    const calls = fakeFetch({ "/assets/x.png": 4 });
    ResourceLibrary.setProvider({ readText: async () => "{}", readBinary: async () => new ArrayBuffer(0), url: (path) => `/assets/${path}` });
    expect(await AssetPrefetch.prefetch(["x.png"])).toEqual({ files: 0, bytes: 0 });
    expect(calls).toEqual([]);
  });

  it("skips Cache Storage and marks installed for non-HTTP desktop schemes like vast-app://", async () => {
    const put = vi.fn(async () => {
      throw new TypeError("Failed to execute 'put' on 'Cache': Request scheme 'vast-app' is unsupported");
    });
    vi.stubGlobal("caches", { open: async () => ({ keys: async () => [], put, delete: async () => false }) });
    const calls = fakeFetch({});
    const files = [
      { url: "vast-app://app/assets/_compiled/t/a.ktx2", path: "_compiled/t/a.ktx2", bytes: 1000 },
      { url: "vast-app://app/static/app.js", path: "static/app.js", bytes: 500 },
    ];
    const plans: unknown[] = [];

    const stats = await ContentInstall.run(files, "c", { onPlan: (plan) => plans.push(plan) });

    expect(calls).toEqual([]);
    expect(put).not.toHaveBeenCalled();
    expect(ContentInstall.complete).toBe(true);
    expect(stats).toMatchObject({ files: 2, installedFiles: 2, downloadedFiles: 0, downloadedBytes: 0 });
    expect(plans).toEqual([{ files: 0, bytes: 0, installed: 2, updating: false }]);
  });

  it("does not retry non-transient Cache.put errors and does not double-count failed bytes on retry", async () => {
    const put = vi.fn(async () => {
      throw new TypeError("Cache put rejected");
    });
    vi.stubGlobal("caches", { open: async () => ({ keys: async () => [], put, delete: async () => false }) });
    const calls = fakeFetch({ [`${BASE}a`]: 100 });

    LoadingScreen.isVisible = true;
    try {
      await expect(ContentInstall.run([{ url: `${BASE}a`, path: "a", bytes: 100 }], "c", { attempts: 4 })).rejects.toBeInstanceOf(InstallFailedError);
      // Must fail immediately on attempt 1 rather than sleeping through 4 retry attempts.
      expect(calls).toHaveLength(1);
      // Failed downloads are excluded from LoadingScreen.downloads so retrying never doubles totalSize.
      expect(LoadingScreen.downloads).toEqual([]);
      LoadingScreen.clearError();
      expect(LoadingScreen.downloads).toEqual([]);
    } finally {
      LoadingScreen.isVisible = false;
    }
  });
});
