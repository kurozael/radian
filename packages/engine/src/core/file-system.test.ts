import { afterEach, describe, expect, it } from "vitest";
import { ResourceLibrary, type AssetProvider } from "../resources/resource-library.ts";
import { FileSystem } from "./file-system.ts";

/** A browser-like provider: asynchronous reads only, no folder listing. */
const browserProvider: AssetProvider = {
  async readText(path: string): Promise<string> {
    throw new Error(`not served: ${path}`);
  },
  async readBinary(path: string): Promise<ArrayBuffer> {
    throw new Error(`not served: ${path}`);
  },
};

describe("FileSystem.mounted in the browser", () => {
  afterEach(() => {
    ResourceLibrary.manifest = [];
  });

  it("finds files from the build manifest when the provider cannot list folders, as the engine FindFile does", () => {
    ResourceLibrary.setProvider(browserProvider);
    ResourceLibrary.manifest = ["ui/characters/aaron.png", "ui/characters/alice.png", "ui/characters/old/bob.png", "ui/characters.json", "ui/vast_logo.png"];

    expect(FileSystem.mounted.findFile("ui/characters", "*.png").sort()).toEqual(["aaron.png", "alice.png"]);
    expect(FileSystem.mounted.findFile("ui/characters", "*.png", true).sort()).toEqual(["aaron.png", "alice.png", "old/bob.png"]);
    expect(FileSystem.mounted.findFile("ui/missing", "*")).toEqual([]);
    expect(FileSystem.mounted.fileExists("ui/characters/aaron.png")).toBe(true);
    expect(FileSystem.mounted.fileExists("ui/characters/nobody.png")).toBe(false);
  });

  it("joins a server folder's listing with the manifest, which names the images a published server does not ship", () => {
    // A published server's folder holds the JSON assets only; its manifest lists every asset, portraits included.
    const serverProvider: AssetProvider = { ...browserProvider, listSync: (folder: string) => (folder === "ui/characters" ? ["roster.json"] : []) };
    ResourceLibrary.setProvider(serverProvider);
    ResourceLibrary.manifest = ["ui/characters/aaron.png", "ui/characters/alice.png", "ui/characters/roster.json"];

    expect(FileSystem.mounted.findFile("ui/characters", "*.png").sort()).toEqual(["aaron.png", "alice.png"]);
    expect(FileSystem.mounted.findFile("ui/characters", "*").sort()).toEqual(["aaron.png", "alice.png", "roster.json"]);
  });
});
