/** What the main pass sorts draws by. */
export interface SortableDraw {
  /** Drawn in the translucent pass (after every opaque draw). */
  translucent: boolean;
  /** Optional tie-break order for co-located translucent draws (higher draws later). */
  translucentOrder?: number;
  /** Optional pipeline id so opaque draws group by pipeline before material/mesh/submesh. */
  pipelineId?: number;
  /** Opaque batching key: material, then mesh, then submesh. */
  sortKey: number;
  /** Distance from the camera, for translucent ordering. */
  distance: number;
}

/**
 * Main pass order, like the engine's opaque then translucent layers: opaque and alpha-tested draws first, grouped by
 * pipeline, material and mesh so pipeline switches and bind groups stay minimal and instances batch; translucent
 * draws after them, back to front so blending composes. Co-located translucent draws (same bounds center) honour
 * `translucentOrder`, then fall back to the batching key so the order is stable.
 */
export function compareDraws(a: SortableDraw, b: SortableDraw): number {
  if (a.translucent !== b.translucent)
    return a.translucent ? 1 : -1;

  if (a.translucent) {
    const distDiff = b.distance - a.distance;
    if (Math.abs(distDiff) > 1e-2)
      return distDiff;

    const oa = a.translucentOrder ?? 0;
    const ob = b.translucentOrder ?? 0;
    if (oa !== ob)
      return oa - ob;

    if (distDiff !== 0)
      return distDiff;
  }

  const pa = a.pipelineId ?? 0;
  const pb = b.pipelineId ?? 0;
  if (pa !== pb)
    return pa - pb;

  return a.sortKey - b.sortKey;
}
