import { afterEach, describe, expect, it, vi } from "vitest";
import { AssetDownloads, AssetFetchError } from "./downloads.ts";
import { ASSET_PACK_VERSION, HttpAssetProvider } from "./http-asset-provider.ts";
import { ResourceLibrary } from "./resource-library.ts";
import { LoadingScreen } from "../boot/loading-screen.ts";
import { ProjectSettings } from "../core/project-settings.ts";
import { RenderingSettings } from "../core/engine-settings.ts";

afterEach(() => {
  AssetDownloads.reset();
  LoadingScreen.isVisible = false;
  vi.unstubAllGlobals();
});

describe("AssetDownloads", () => {
  it("counts a batch by bytes and files, and starts a new batch after going idle", () => {
    const a = AssetDownloads.begin("models/a.glb", 1000);
    const b = AssetDownloads.begin("textures/b.png", 3000);
    expect(a.kind).toBe("meshes");
    expect(b.kind).toBe("images");
    a.progress(500);
    expect(AssetDownloads.batch).toMatchObject({ files: 2, finishedFiles: 0, totalBytes: 4000, bytes: 500 });
    expect(AssetDownloads.batchFraction).toBeCloseTo(500 / 4000);

    a.end();
    b.end(2500);
    // b came in under its expected size, so the total shrinks with it and the batch is exactly done.
    expect(AssetDownloads.batch).toMatchObject({ files: 2, finishedFiles: 2, totalBytes: 3500, bytes: 3500 });
    expect(AssetDownloads.idle).toBe(true);
    expect(AssetDownloads.batchFraction).toBe(1);

    AssetDownloads.begin("x.json", 10);
    expect(AssetDownloads.batch.files).toBe(1);
    expect(AssetDownloads.lifetime.files).toBe(3);
  });

  it("grows the total when a file is bigger than expected and drops a failed file's unsent bytes", () => {
    const a = AssetDownloads.begin("a.ktx2", 100);
    a.progress(150);
    expect(AssetDownloads.batch.totalBytes).toBe(150);
    const b = AssetDownloads.begin("b.ktx2", 400);
    b.progress(100);
    b.fail();
    expect(AssetDownloads.batch).toMatchObject({ totalBytes: 250, bytes: 250, failedFiles: 1 });
    expect(AssetDownloads.byKind()).toEqual([expect.objectContaining({ kind: "textures", files: 2 })]);
  });

  it("fetches with streamed progress and reports HTTP and network failures as AssetFetchError", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.endsWith("missing") ? new Response("no", { status: 404 }) : new Response("hello world"))));
    const seen: number[] = [];
    const off = AssetDownloads.onChange((download, event) => event === "progress" && seen.push(download.bytes));
    const { body } = await AssetDownloads.fetch("/x.json", "x.json");
    off();
    expect(new TextDecoder().decode(body)).toBe("hello world");
    expect(AssetDownloads.lifetime.bytes).toBe(11);

    const error = await AssetDownloads.fetch("/missing", "missing").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AssetFetchError);
    expect((error as AssetFetchError).status).toBe(404);
    expect((error as AssetFetchError).transient).toBe(false);
    expect(new AssetFetchError(0, "x", "offline").transient).toBe(true);
    expect(new AssetFetchError(503, "x", "busy").transient).toBe(true);
  });
});

describe("HttpAssetProvider", () => {
  it("serves pack files without requests, versions URLs from the manifest and retries transient failures", async () => {
    const pack = { version: ASSET_PACK_VERSION, files: { "manifest.json": JSON.stringify({ assets: [{ path: "ui/x.png", size: 5, hash: "abc123" }, "prefabs/p.prefab"] }), "prefabs/p.prefab": "{\"RootObject\":{}}" } };
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls++;
      if (url.endsWith("pack.json"))
        return new Response(JSON.stringify(pack));
      if (url.includes("flaky") && calls < 4)
        throw new TypeError("network down");
      return new Response("bytes");
    }));

    const provider = new HttpAssetProvider("/assets", { attempts: 3 });
    ResourceLibrary.setProvider(provider);
    expect(await provider.loadPack("/assets/_packs/pack.json")).toBe(2);
    ResourceLibrary.manifest = [];
    await ResourceLibrary.ensureManifest();
    expect(ResourceLibrary.manifest).toEqual(["ui/x.png", "prefabs/p.prefab"]);
    expect(ResourceLibrary.manifestEntry("UI/X.png")).toEqual({ size: 5, hash: "abc123" });
    expect(provider.url("ui/x.png")).toBe("/assets/ui/x.png?v=abc123");
    expect(provider.url("ui/other.png")).toBe("/assets/ui/other.png");

    const before = calls;
    expect(await provider.readText("prefabs/p.prefab")).toBe("{\"RootObject\":{}}");
    expect(calls).toBe(before);

    vi.useFakeTimers();
    const read = provider.readText("flaky.json");
    await vi.runAllTimersAsync();
    expect(await read).toBe("bytes");
    vi.useRealTimers();
    ResourceLibrary.manifest = [];
  });

  it("knows a published build's manifest lists every file, so settings never saved are not requested", async () => {
    const manifest = { version: 1, assets: [{ path: "prefabs/p.prefab", size: 2, hash: "aa" }], versions: { "config/input.json": "bb" } };
    const requested: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      requested.push(url);
      return url.includes("manifest.json") ? new Response(JSON.stringify(manifest)) : new Response("{}", { status: 404 });
    }));

    ResourceLibrary.manifest = [];
    ResourceLibrary.setProvider(new HttpAssetProvider("/assets/", { attempts: 1 }));
    await ResourceLibrary.ensureManifest();
    expect(ResourceLibrary.isUnlisted("config/rendering.json")).toBe(true);
    expect(ResourceLibrary.isUnlisted("config/input.json")).toBe(false);
    expect(ResourceLibrary.isUnlisted("Prefabs/P.prefab")).toBe(false);

    const settings = await ProjectSettings.load(RenderingSettings);
    expect(settings).toBeInstanceOf(RenderingSettings);
    expect(requested.filter((url) => url.includes("rendering.json"))).toEqual([]);
    ResourceLibrary.manifest = [];
  });

  it("reads the compiled manifest from the boot pack at once (UI images resolve through it)", async () => {
    const compiled = { version: 1, textures: {}, meshes: {}, images: { "ui/items/gun.png": { file: "_compiled/i/abc.png", width: 256, height: 256, bytes: 10 } } };
    const pack = { version: ASSET_PACK_VERSION, files: { "_compiled/manifest.json": JSON.stringify(compiled) } };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(pack))));
    const provider = new HttpAssetProvider("/assets/");
    expect(provider.compiledNow()).toBeNull();
    await provider.loadPack("/assets/_packs/boot.json");
    ResourceLibrary.setProvider(provider);
    expect(provider.compiledNow()?.images?.["ui/items/gun.png"]?.file).toBe("_compiled/i/abc.png");

    // Ignoring compiled assets (`?compiled=0`) keeps the sources.
    const sources = new HttpAssetProvider("/assets/", { compiled: false });
    await sources.loadPack("/assets/_packs/boot.json");
    expect(sources.compiledNow()).toBeNull();
  });
});

describe("LoadingScreen", () => {
  it("groups the downloads of a visible load by kind and forgets them when hidden", () => {
    LoadingScreen.isVisible = true;
    LoadingScreen.addEarlyDownload("code", 2000, 2);
    const texture = AssetDownloads.begin("t.ktx2", 1000);
    texture.progress(250);
    AssetDownloads.begin("p.prefab", 100);
    const downloads = LoadingScreen.downloads;
    expect(downloads.map((d) => d.ident)).toEqual(["code", "data", "textures"]);
    expect(downloads[0]).toMatchObject({ totalSize: 2000, downloaded: 2000, isComplete: true });
    expect(downloads[2].fraction).toBeCloseTo(0.25);
    expect(LoadingScreen.latestDownload).toBe("p.prefab");

    LoadingScreen.isVisible = false;
    expect(LoadingScreen.downloads).toEqual([]);
  });

  it("retries a step that failed for a network reason once Retry is pressed", async () => {
    LoadingScreen.isVisible = true;
    let attempts = 0;
    const step = LoadingScreen.step("#boot.status.data", async () => {
      if (++attempts === 1)
        throw new AssetFetchError(0, "pack.json", "offline");
      return "loaded";
    });

    await vi.waitFor(() => expect(LoadingScreen.error?.kind).toBe("network"));
    LoadingScreen.error!.retry!();
    expect(await step).toBe("loaded");
    expect(attempts).toBe(2);
    expect(LoadingScreen.error).toBeNull();
    await expect(LoadingScreen.step("x", async () => { throw new Error("broken"); })).rejects.toThrow("broken");
  });
});
