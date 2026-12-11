import { afterEach, describe, expect, it } from "vitest";
import { Color, Gizmo, GizmoModel, Model, Rotation, Transform, Vector3 } from "../index.ts";
import { gizmoModels } from "./gizmo.ts";
import type { MeshData } from "./glb.ts";

/** A one-triangle procedural model, loaded immediately. */
function triangleModel(name: string): Model {
  const data: MeshData = {
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    normals: new Float32Array(9),
    tangents: new Float32Array(12),
    uvs: new Float32Array(6),
    indices: new Uint32Array([0, 1, 2]),
    submeshes: [{ firstIndex: 0, indexCount: 3, material: "" }],
    mins: [0, 0, 0],
    maxs: [1, 1, 0],
  };
  return Model.fromMeshData(`procedural/gizmo-model-${name}.model`, data);
}

afterEach(() => {
  Gizmo.enabled = false;
  Gizmo.transform = Transform.identity;
  Gizmo.draw.color = Color.white;
  Gizmo.clear();
});

describe("Gizmo.draw.model", () => {
  it("queues the model with the gizmo transform composed and the draw color as tint", () => {
    Gizmo.enabled = true;
    const model = triangleModel("compose");
    const parent = new Transform(new Vector3(100, 0, 0), Rotation.fromYaw(90), 2);
    let drawn: GizmoModel | null = null;
    Gizmo.scope(parent, () => {
      Gizmo.draw.color = Color.white.withAlpha(0.8);
      drawn = Gizmo.draw.model(model, new Transform(new Vector3(10, 0, 0), Rotation.identity, 0.5));
    });

    expect(gizmoModels.count).toBe(1);
    const entry = gizmoModels.items[0];
    expect(entry).toBe(drawn);
    expect(entry.model).toBe(model);
    expect(entry.castShadows).toBe(false);
    expect(entry.colorTint.a).toBeCloseTo(0.8, 6);
    // Local +X 10 at scale 2, rotated 90 degrees of yaw: +Y 20 from the parent.
    expect(entry.transform.position.distance(new Vector3(100, 20, 0))).toBeLessThan(1e-4);
    expect(entry.transform.scale.x).toBeCloseTo(1, 6);
    expect(Math.abs(entry.transform.rotation.forward.dot(Rotation.fromYaw(90).forward))).toBeCloseTo(1, 6);
  });

  it("defaults to the gizmo transform and keeps each draw separate", () => {
    Gizmo.enabled = true;
    const a = triangleModel("a");
    const b = triangleModel("b");
    Gizmo.draw.color = Color.red;
    Gizmo.draw.model(a);
    Gizmo.draw.color = Color.blue;
    Gizmo.draw.model(b);
    expect(gizmoModels.count).toBe(2);
    expect(gizmoModels.items[0].model).toBe(a);
    expect(gizmoModels.items[0].transform).toBe(Transform.identity);
    expect(gizmoModels.items[0].colorTint).toBe(Color.red);
    expect(gizmoModels.items[1].model).toBe(b);
    expect(gizmoModels.items[1].colorTint).toBe(Color.blue);
  });

  it("loads a path, normalizing engine extensions", () => {
    Gizmo.enabled = true;
    const entry = Gizmo.draw.model("models/Test/Gizmo_Ghost.vmdl");
    expect(entry.model?.path).toBe("models/test/gizmo_ghost.model");
  });

  it("draws nothing while gizmos are disabled, and clears with the frame", () => {
    const model = triangleModel("disabled");
    const inert = Gizmo.draw.model(model);
    expect(gizmoModels.count).toBe(0);
    inert.update(1);

    Gizmo.enabled = true;
    Gizmo.draw.model(model);
    expect(gizmoModels.count).toBe(1);
    Gizmo.clear();
    expect(gizmoModels.count).toBe(0);
    expect(gizmoModels.items[0].model).toBeNull();
  });
});
