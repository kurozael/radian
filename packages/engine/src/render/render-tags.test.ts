import { describe, expect, it } from "vitest";
import { CameraComponent, DirectionalLight, Scene } from "../index.ts";
import { RenderTagFilter } from "./render-tags.ts";

describe("RenderTagFilter", () => {
  it("is null for a camera with no tags, which renders everything", () => {
    const scene = new Scene({ activate: false });
    const camera = scene.createObject(true, "Camera").addComponent(CameraComponent);
    expect(RenderTagFilter.forCamera(camera)).toBeNull();
    camera.renderTags = " , ";
    expect(RenderTagFilter.forCamera(camera)).toBeNull();
    scene.destroyImmediate();
  });

  it("includes objects carrying any include tag, inherited from ancestors, and drops any carrying an exclude tag", () => {
    const scene = new Scene({ activate: false });
    scene.tags.add("world");
    const rig = scene.createObject(true, "Rig");
    rig.tags.add("ShipThumb_1");
    const model = scene.createObject(true, "Model");
    model.setParent(rig, false);
    const other = scene.createObject(true, "Other");
    other.tags.add("debris");

    // the engine's CameraController suppression: one include tag nothing carries hides the whole world.
    const suppressed = RenderTagFilter.from("vast_suppressed", "")!;
    expect(suppressed.passes(model)).toBe(false);
    expect(suppressed.passes(other)).toBe(false);

    // ShipThumbnails' whitelist: the rig's tag reaches its children (engine GameTags include ancestors), case-insensitively.
    const rigOnly = RenderTagFilter.from("shipthumb_1", "")!;
    expect(rigOnly.passes(model)).toBe(true);
    expect(rigOnly.passes(other)).toBe(false);
    // The scene's own tags are not inherited.
    expect(RenderTagFilter.from("world", "")!.passes(other)).toBe(false);

    // Exclusion wins over inclusion, and tags set on the scene object itself count too.
    const both = RenderTagFilter.from("shipthumb_1", "debris")!;
    expect(both.passes(model)).toBe(true);
    expect(both.passes(model, ["Debris"])).toBe(false);
    expect(RenderTagFilter.from("", "debris")!.passes(other)).toBe(false);
    expect(RenderTagFilter.from("", "debris")!.passes(model)).toBe(true);
    expect(RenderTagFilter.from("", "debris")!.excludes(other)).toBe(true);
    expect(suppressed.excludes(other)).toBe(false);

    // An object with no GameObject (a SceneCustomObject) has only its own tags.
    expect(rigOnly.passes(null)).toBe(false);
    expect(rigOnly.passes(null, ["shipthumb_1"])).toBe(true);
    scene.destroyImmediate();
  });

  it("filters the scene's sun after the scene picks it, so a rejected sun leaves the view unlit", () => {
    const scene = new Scene({ activate: false });
    const sun = scene.createObject(true, "Sun").addComponent(DirectionalLight);
    const rig = scene.createObject(true, "Rig");
    rig.tags.add("rig");
    const key = scene.createObject(true, "Key");
    key.setParent(rig, false);
    const keyLight = key.addComponent(DirectionalLight);
    const filter = RenderTagFilter.from("rig", "")!;
    expect(DirectionalLight.sceneSun(scene)).toBe(keyLight);
    expect(filter.passes(keyLight.gameObject)).toBe(true);
    expect(filter.passes(sun.gameObject)).toBe(false);
    scene.destroyImmediate();
  });
});
