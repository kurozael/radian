import { describe, expect, it } from "vitest";
import { GpuBuffer, Graphics, Material, Scene, SceneCustomObject, Vertex, sceneCustomObjects, type CustomDraw } from "../index.ts";

describe("SceneCustomObject", () => {
  it("registers with its scene until deleted and collects its Graphics.draw calls while rendering", () => {
    const scene = new Scene({ activate: false });
    const vertices = new GpuBuffer<Vertex>(3, GpuBuffer.UsageFlags.Vertex, "test vertices");
    const indices = new GpuBuffer<number>(3, GpuBuffer.UsageFlags.Index, "test indices", 2);
    vertices.setData([new Vertex(), new Vertex(), new Vertex()]);
    indices.setData([0, 1, 2]);
    const material = Material.create("custom object test", "shaders/complex.shader");

    const object = new SceneCustomObject(scene);
    object.renderOverride = () => Graphics.draw(vertices, indices, material);
    expect([...(sceneCustomObjects.get(scene) ?? [])]).toEqual([object]);

    const draws: CustomDraw[] = [];
    Graphics._begin(draws);
    object._renderInternal();
    Graphics._end();
    expect(draws).toHaveLength(1);
    expect(draws[0]).toMatchObject({ startIndex: 0, indexCount: 3, attributes: null });
    expect(() => Graphics.draw(vertices, indices, material)).toThrow();

    object.delete();
    expect(sceneCustomObjects.get(scene)?.size).toBe(0);
    expect(object.isValid).toBe(false);
    scene.destroyImmediate();
  });

  it("copies data into a GpuBuffer at an offset and bumps its version, rejecting overruns", () => {
    const buffer = new GpuBuffer<number>(4, GpuBuffer.UsageFlags.Index);
    buffer.setData([7, 8, 9], 1, 2);
    expect(buffer.data.slice(1, 3)).toEqual([7, 8]);
    expect(buffer.version).toBe(1);
    expect(() => buffer.setData([1, 2], 3)).toThrow(RangeError);
  });
});
