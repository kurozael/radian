// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { ASSET_PACK_VERSION, HttpAssetProvider } from "../resources/http-asset-provider.ts";
import { ResourceLibrary } from "../resources/resource-library.ts";
import { UiAssets } from "./ui-assets.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("UiAssets", () => {
  it("resolves UI images to their compiled variants as soon as the boot pack is in", async () => {
    const compiled = { version: 1, textures: {}, meshes: {}, images: { "ui/items/gun.png": { file: "_compiled/i/abc.png", width: 256, height: 256, bytes: 10 } } };
    const pack = { version: ASSET_PACK_VERSION, files: { "_compiled/manifest.json": JSON.stringify(compiled) } };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(pack))));
    const provider = new HttpAssetProvider("/assets/");
    await provider.loadPack("/assets/_packs/boot.json");
    ResourceLibrary.setProvider(provider);

    expect(UiAssets.url("/ui/items/gun.png")).toBe("/assets/_compiled/i/abc.png");
    expect(UiAssets.cssUrl("ui/items/gun.png")).toBe("/assets/_compiled/i/abc.png");
    expect(UiAssets.url("ui/other.png")).toBe("/assets/ui/other.png");
    expect(UiAssets.url("https://example.com/x.png")).toBe("https://example.com/x.png");
  });

  it("counts the page's images still loading, leaving out the boot screen's", () => {
    document.body.innerHTML = `<div id="vast-boot"><img src="/boot.png"></div><img src="/a.png"><img>`;
    const [boot, loading] = Array.from(document.querySelectorAll("img"));
    for (const image of [boot, loading])
      Object.defineProperty(image, "complete", { value: false });

    expect(UiAssets.pendingImages()).toBe(1);
    document.body.innerHTML = "";
  });
});
