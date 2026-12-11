/**
 * Triangles of procedural models (built from CPU mesh data, `Model.fromMeshData` and the built-in dev models), kept so
 * render-mesh traces can reach them after the renderer has uploaded the mesh and dropped its CPU copy. Holds only the
 * caller's own position and index arrays (no copy), weakly by model, so a model that is never traced costs nothing
 * extra beyond those two arrays and a collected model takes them with it.
 */

/** A procedural model's triangles. */
export interface ProceduralTriangles {
  /** Model-space xyz per vertex. */
  readonly positions: Float32Array;
  /** Triangle-list indices. */
  readonly indices: Uint32Array;
}

/** Procedural triangles by model. */
const byModel = new WeakMap<object, ProceduralTriangles>();

/** Remember `model`'s triangles (the arrays are shared, not copied). */
export function setProceduralTriangles(model: object, positions: Float32Array, indices: Uint32Array): void {
  byModel.set(model, { positions, indices });
}

/** `model`'s procedural triangles, or undefined when it is not procedural. */
export function getProceduralTriangles(model: object): ProceduralTriangles | undefined {
  return byModel.get(model);
}
