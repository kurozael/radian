import { afterEach, describe, expect, it } from "vitest";
import { Material } from "./assets.ts";
import { ResourceLibrary, type AssetProvider } from "./resource-library.ts";

/** An asynchronous provider serving one material file, as the browser does. */
function provider(): AssetProvider {
  const file = JSON.stringify({ shader: "shaders/test_star.shader", params: { Brightness: 1.5, StarColor: [1, 0.72, 0.35, 0] }, textures: { Noise: "materials/noise.png" } });
  return {
    readText: async (path) => {
      await new Promise((r) => setTimeout(r, 5));
      if (path !== "materials/test_copy_source.mat")
        throw new Error(`missing ${path}`);
      return file;
    },
    readBinary: async () => new ArrayBuffer(0),
  };
}

describe("Material.createCopy", () => {
  afterEach(() => {
    ResourceLibrary.provider = null;
  });

  it("fills a copy of a still-loading material in when it loads, keeping values set on the copy meanwhile", async () => {
    ResourceLibrary.setProvider(provider());
    const source = Material.load("materials/test_copy_source.mat");
    expect(source.isLoaded).toBe(false);

    // Engine code copies a material it has just loaded and sets per-instance values straight away.
    const copy = source.createCopy();
    copy.set("StarColor", [0.2, 0.4, 1, 0]);
    expect(copy.isLoaded).toBe(false);

    await copy.ready;
    expect(copy.isLoaded).toBe(true);
    expect(copy.shader).toBe("shaders/test_star.shader");
    expect(copy.params.Brightness).toBe(1.5);
    expect(copy.params.StarColor).toEqual([0.2, 0.4, 1, 0]);
    expect(copy.textures.Noise).toBe("materials/noise.png");
    expect(source.params.StarColor).toEqual([1, 0.72, 0.35, 0]);
  });

  it("copies a loaded material at once", async () => {
    ResourceLibrary.setProvider(provider());
    const source = await Material.load("materials/test_copy_source.mat").ready;
    const copy = source.createCopy();
    expect(copy.isLoaded).toBe(true);
    copy.set("Brightness", 3);
    expect(source.params.Brightness).toBe(1.5);
  });
});
