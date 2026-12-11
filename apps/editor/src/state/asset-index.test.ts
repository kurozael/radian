import { describe, expect, it } from "vitest";
import type { AssetEntry } from "./api-client.ts";
import { assetExtension, countTreeFiles, findFolderEntries, getIndexedFiles, getIndexedSubtree, getSubfolders } from "./asset-index.ts";

/** Build a synthetic asset tree for index, count, and lookup tests. */
function sampleTree(): AssetEntry[] {
  return [
    {
      name: "models",
      path: "models",
      type: "dir",
      children: [
        {
          name: "Ships",
          path: "models/Ships",
          type: "dir",
          children: [
            { name: "Frigate_A.MODEL", path: "models/Ships/Frigate_A.MODEL", type: "file", size: 2048 },
            { name: "Hull.glb", path: "models/Ships/Hull.glb", type: "file", size: 8192 },
          ],
        },
        { name: "Crate.model", path: "models/Crate.model", type: "file", size: 512 },
      ],
    },
    {
      name: "scenes",
      path: "scenes",
      type: "dir",
      children: [{ name: "Main.scene", path: "scenes/Main.scene", type: "file", size: 1024 }],
    },
    { name: "readme", path: "readme", type: "file", size: 64 },
  ];
}

describe("asset-index", () => {
  it("extracts lower-cased file extensions accurately", () => {
    expect(assetExtension("models/Ships/Frigate_A.MODEL")).toBe(".model");
    expect(assetExtension("textures/UI.Icon.PNG")).toBe(".png");
    expect(assetExtension("folder.v1/noext")).toBe("");
    expect(assetExtension("plain")).toBe("");
  });

  it("caches flat indexed files with pre-lowercased paths and names", () => {
    const tree = sampleTree();
    const first = getIndexedFiles(tree, "assets");
    const second = getIndexedFiles(tree, "assets");

    expect(first).toBe(second);
    expect(first).toHaveLength(5);
    expect(first[0]).toMatchObject({
      root: "assets",
      lowerPath: "models/ships/frigate_a.model",
      lowerName: "frigate_a.model",
      ext: ".model",
    });
  });

  it("caches folder lookups, subfolders, and recursive file counts", () => {
    const tree = sampleTree();
    expect(countTreeFiles(tree)).toBe(5);
    expect(getSubfolders(tree).map((d) => d.name)).toEqual(["models", "scenes"]);
    expect(getSubfolders(tree)).toBe(getSubfolders(tree));

    const ships = findFolderEntries(tree, "models/Ships");
    expect(ships.map((e) => e.name)).toEqual(["Frigate_A.MODEL", "Hull.glb"]);
    expect(findFolderEntries(tree, "")).toBe(tree);
    expect(findFolderEntries(tree, "missing/folder")).toEqual([]);

    const subIndexed = getIndexedSubtree(ships, "assets");
    expect(subIndexed).toBe(getIndexedSubtree(ships, "assets"));
    expect(subIndexed.map((i) => i.ext)).toEqual([".model", ".glb"]);
  });
});
