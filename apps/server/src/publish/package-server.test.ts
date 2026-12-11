import { describe, expect, it } from "vitest";
import { isServerAsset } from "./package-server.ts";

describe("server assets", () => {
  it("ships the types the server reads and nothing client-only by default", () => {
    expect(isServerAsset("prefabs/ships/banshee.prefab")).toBe(true);
    expect(isServerAsset("localization/en/ui.json")).toBe(true);
    expect(isServerAsset("ui/characters/aaron.png")).toBe(false);
    expect(isServerAsset("textures/rock.png")).toBe(false);
  });

  it("adds the files a project's ServerAssets patterns name, one folder deep for wildcards", () => {
    const patterns = ["ui/characters/*.png", "/extra/"];
    expect(isServerAsset("ui/characters/aaron.png", patterns)).toBe(true);
    expect(isServerAsset("UI/Characters/Alice.PNG", patterns)).toBe(true);
    expect(isServerAsset("ui/characters/nested/x.png", patterns)).toBe(false);
    expect(isServerAsset("ui/characters/aaron.jpg", patterns)).toBe(false);
    expect(isServerAsset("ui/items/gun.png", patterns)).toBe(false);
    expect(isServerAsset("extra/deep/any.bin", patterns)).toBe(true);
  });
});
