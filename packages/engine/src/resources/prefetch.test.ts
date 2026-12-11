import { afterEach, describe, expect, it, vi } from "vitest";
import { AssetPrefetch } from "./prefetch.ts";
import { AssetDownloads } from "./downloads.ts";
import { ResourceLibrary, type AssetProvider } from "./resource-library.ts";
import type { CompiledAssetManifest } from "./compiled-assets.ts";

afterEach(() => {
  AssetPrefetch.reset();
  AssetDownloads.reset();
  vi.unstubAllGlobals();
});

/** A provider over a map of descriptor texts, with a compiled variant for one texture. */
function provider(files: Record<string, string>): AssetProvider {
  const compiled: CompiledAssetManifest = { version: 1, textures: { "models/ship_color.png": { file: "_compiled/t/abc.ktx2", codec: "etc1s", channels: "rgb", width: 4, height: 4, bytes: 64 } }, meshes: {} };
  return {
    readText: async (path) => {
      if (!(path in files))
        throw new Error(`missing ${path}`);
      return files[path];
    },
    readBinary: async () => new ArrayBuffer(0),
    url: (path) => `/assets/${path}`,
    compiled: async () => compiled,
  };
}

describe("AssetPrefetch", () => {
  it("follows a prefab to its model, mesh, materials and textures, preferring compiled variants", async () => {
    ResourceLibrary.setProvider(provider({
      "prefabs/ship.prefab": JSON.stringify({ RootObject: { Components: [{ __type: "ModelRenderer", Model: "models/ship.vmdl" }] } }),
      "models/ship.model": JSON.stringify({ mesh: "models/ship.glb", materials: { hull: "materials/ship.mat" } }),
      "materials/ship.mat": JSON.stringify({ shader: "complex", textures: { TextureColor: "models/ship_color.png", TextureNormal: "models/ship_normal.png" } }),
    }));

    const files = await AssetPrefetch.dependencies(["prefabs/ship.prefab"]);
    expect(files.sort()).toEqual(["_compiled/t/abc.ktx2", "materials/ship.mat", "models/ship.glb", "models/ship.model", "models/ship_normal.png", "prefabs/ship.prefab"]);

    const fetched: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      fetched.push(url);
      return new Response("x");
    }));
    const result = await AssetPrefetch.prefetch(["prefabs/ship.prefab"]);
    expect(result.files).toBe(6);
    expect(fetched).toContain("/assets/_compiled/t/abc.ktx2");
    // Once fetched, never again this session.
    expect((await AssetPrefetch.prefetch(["prefabs/ship.prefab"])).files).toBe(0);
  });
});
