import { describe, expect, it } from "vitest";
import { clipPlanes, cubeShadowClip } from "./local-shadows.ts";
import { computeCascades, type Cascade, type CascadeLight, type CascadeView } from "./shadows.ts";
import {
  computeShadowPriority,
  cullByCascadeTexelSize,
  cullByLocalTexelSize,
  cullPointLightCasters,
  cullPointLightGroup,
  RECEIVER_MARGIN_TEXELS,
  SettledCasters,
  SHADOW_CACHE_STALE_FRAMES,
  ShadowCache,
  ShadowReceivers,
  STATIC_CASTER_CHANGES_CAPACITY,
  StaticCasterChanges,
} from "./shadow-cache.ts";

function forwardView(position = { x: 0, y: 0, z: 0 }): CascadeView {
  const tanHalfX = Math.tan((60 * Math.PI) / 360);
  return {
    position,
    forward: { x: 1, y: 0, z: 0 },
    left: { x: 0, y: 1, z: 0 },
    up: { x: 0, y: 0, z: 1 },
    tanHalfX,
    tanHalfY: tanHalfX / (16 / 9),
    zNear: 10,
  };
}

describe("ShadowCache debt-based face+texel budgeter", () => {
  it("prioritizes age >= 30 stale maps ahead of large fresh maps (starvation-proof)", () => {
    const freshHuge = computeShadowPriority(10, 1.0);
    const staleTiny = computeShadowPriority(SHADOW_CACHE_STALE_FRAMES, 0.001);
    const stalerTiny = computeShadowPriority(SHADOW_CACHE_STALE_FRAMES + 5, 0.001);
    expect(staleTiny).toBeGreaterThan(freshHuge);
    expect(stalerTiny).toBeGreaterThan(staleTiny);
  });

  it("carries overspend debt into the next frame and clamps debt to 3x budget", () => {
    const cache = new ShadowCache<string>();
    // Budget: 1 update = 6 faces, 6 * 512^2 / 2 = 786,432 texels.
    cache.beginFrame(1, 0.0, 1, 512);
    const a = cache.registerOrTouch("a", { isCube: true, resolution: 512, screenSize: 1.0, transformVersion: 1, radius: 300, frame: 1, nowSeconds: 0.0 });
    cache.markDrawn(a, 6, 1);
    // Overspend by 12 faces (total 18 spent vs 6 budget -> debt = 12).
    cache.spend(12, 12 * 512 * 512);

    cache.beginFrame(2, 0.016, 1, 512);
    expect(cache.stats.debtFaces).toBe(12);
    expect(cache.stats.debtTexels).toBeLessThanOrEqual(3 * cache.stats.budgetTexels);

    // Massive overspend clamps at 3 * budgetFaces (18).
    cache.spend(100, 100 * 512 * 512);
    cache.beginFrame(3, 0.032, 1, 512);
    expect(cache.stats.debtFaces).toBe(18);
  });

  it("schedules stale maps first and always gives the top-priority entry a turn despite debt", () => {
    const cache = new ShadowCache<string>();
    cache.beginFrame(1, 0.0, 1, 512);
    const big = cache.registerOrTouch("big", { isCube: true, resolution: 512, screenSize: 0.9, transformVersion: 1, radius: 300, frame: 1, nowSeconds: 0.0 });
    const small = cache.registerOrTouch("small", { isCube: true, resolution: 512, screenSize: 0.05, transformVersion: 1, radius: 200, frame: 1, nowSeconds: 0.0 });
    cache.markDrawn(big, 6, 1);
    cache.markDrawn(small, 6, 1);

    // Advance 30 frames where big refreshes at frame 25 while small never refreshes.
    big.renderedFrame = 25;
    big.usedFrame = 30;
    small.renderedFrame = 1;
    small.usedFrame = 30;

    // Put cache in debt so only 1 light can be scheduled.
    cache.spend(12, 12 * 512 * 512);
    cache.beginFrame(31, 0.5, 1, 512);

    expect(small.scheduled).toBe(true);
    expect(big.scheduled).toBe(false);
    expect(cache.shouldDrawLight(small, 31)).toEqual({ draw: true, reason: "scheduled" });
    expect(cache.shouldDrawLight(big, 31)).toEqual({ draw: false, reason: "cached" });
  });

  it("refunds zero-caster faces and skips unchanged static-cache copies via keepOrDraw", () => {
    const cache = new ShadowCache<string>();
    cache.beginFrame(1, 0.0, 2, 512);
    const light = cache.registerOrTouch("point", { isCube: true, resolution: 512, screenSize: 0.5, staticLight: true, transformVersion: 1, radius: 400, frame: 1, nowSeconds: 0.0 });

    // Build static cache and charge 6 faces for the live composite.
    cache.markStaticCacheDrawn(light, 0.0);
    cache.markDrawn(light, 6, 1);
    expect(cache.stats.spentFaces).toBe(6);

    // First keepOrDraw with 0 dynamic casters on all 6 faces: face 0 copies static cache, faces 1..5 refunded.
    const first = cache.keepOrDraw(light, [false, false, false, false, false, false]);
    expect(first.copyStaticCache).toBe(true);
    expect(first.drawFaceMask).toBe(1);
    expect(first.refundedFaces).toBe(5);
    expect(cache.stats.spentFaces).toBe(1);

    // Next frame: still zero dynamic casters and static cache unchanged -> skips all 6 faces and refunds all 6!
    cache.beginFrame(2, 0.016, 2, 512);
    cache.markDrawn(light, 6, 2);
    const second = cache.keepOrDraw(light, [false, false, false, false, false, false]);
    expect(second.copyStaticCache).toBe(false);
    expect(second.drawFaceMask).toBe(0);
    expect(second.refundedFaces).toBe(6);
    expect(cache.stats.spentFaces).toBe(0);

    // When face 3 gains a dynamic caster, face 0 (copy) + face 3 run, faces 1,2,4,5 refunded.
    cache.beginFrame(3, 0.032, 2, 512);
    cache.markDrawn(light, 6, 3);
    const third = cache.keepOrDraw(light, [false, false, false, true, false, false]);
    expect(third.copyStaticCache).toBe(true);
    expect(third.drawFaceMask).toBe((1 << 0) | (1 << 3));
    expect(third.refundedFaces).toBe(4);
    expect(cache.stats.spentFaces).toBe(2);
  });

  it("evicts lights unused past evictionSeconds and invalidates on StaticCasterChanges", () => {
    const cache = new ShadowCache<string>();
    const changes = new StaticCasterChanges();
    cache.beginFrame(1, 0.0, 2, 512);
    const near = cache.registerOrTouch("near", { isCube: true, resolution: 512, screenSize: 0.5, transformVersion: 1, radius: 100, frame: 1, nowSeconds: 0.0, lightX: 0, lightY: 0, lightZ: 0, staticChanges: changes });
    const far = cache.registerOrTouch("far", { isCube: true, resolution: 512, screenSize: 0.5, transformVersion: 1, radius: 100, frame: 1, nowSeconds: 0.0, lightX: 5000, lightY: 0, lightZ: 0, staticChanges: changes });
    cache.markStaticCacheDrawn(near, 0.0, 0, 0, changes.revision, 0);
    cache.markStaticCacheDrawn(far, 0.0, 0, 0, changes.revision, 0);
    cache.markDrawn(near, 6, 1);
    cache.markDrawn(far, 6, 1);

    // Static caster changes near origin: invalidates `near`, leaves `far` intact.
    changes.add(50, 0, 0, 10, 10, 10);
    cache.beginFrame(2, 0.5, 2, 512);
    cache.registerOrTouch("near", { isCube: true, resolution: 512, screenSize: 0.5, transformVersion: 1, radius: 100, frame: 2, nowSeconds: 0.5, lightX: 0, lightY: 0, lightZ: 0, staticChanges: changes });
    cache.registerOrTouch("far", { isCube: true, resolution: 512, screenSize: 0.5, transformVersion: 1, radius: 100, frame: 2, nowSeconds: 0.5, lightX: 5000, lightY: 0, lightZ: 0, staticChanges: changes });
    expect(near.hasStaticCache).toBe(false);
    expect(near.renderedFrame).toBe(0);
    expect(far.hasStaticCache).toBe(true);
    expect(far.renderedFrame).toBe(1);

    // Advance past evictionSeconds without touching `far` -> evicted.
    cache.beginFrame(3, 3.0, 2, 512);
    expect(cache.get("far")).toBeUndefined();
    expect(cache.size).toBe(0);
  });
});

describe("SettledCasters 2s settle window and restless detection", () => {
  it("settles stationary dynamic casters after 2s and promotes oscillating casters to 30s restless window", () => {
    const settled = new SettledCasters<number>();
    settled.tick(0.0);
    settled.recordMove(42);
    expect(settled.isSettled(42)).toBe(false);
    expect(settled.isRestless(42)).toBe(false);

    // Still moving/unsettled before 2.0s.
    settled.tick(1.5);
    expect(settled.isSettled(42)).toBe(false);

    // Settles at >= 2.0s.
    settled.tick(2.1);
    expect(settled.isSettled(42)).toBe(true);

    // 1st settle break: stays normal (needs 2 breaks to become restless).
    settled.recordMove(42);
    expect(settled.isSettled(42)).toBe(false);
    expect(settled.isRestless(42)).toBe(false);

    settled.tick(4.5);
    expect(settled.isSettled(42)).toBe(true);

    // 2nd settle break: flagged restless (negative stamp -> requires 30s window).
    const stamp = settled.recordMove(42);
    expect(SettledCasters.isStampRestless(stamp)).toBe(true);
    expect(settled.isRestless(42)).toBe(true);
    expect(settled.isSettled(42)).toBe(false);

    // After 5s it is still unsettled because it is restless.
    settled.tick(10.0);
    expect(settled.isSettled(42)).toBe(false);

    // After 30s+ it settles again.
    settled.tick(35.0);
    expect(settled.isSettled(42)).toBe(true);
  });
});

describe("StaticCasterChanges 256-AABB ring buffer", () => {
  it("detects sphere intersection and falls back conservatively on ring overflow", () => {
    const ring = new StaticCasterChanges();
    expect(ring.capacity).toBe(STATIC_CASTER_CHANGES_CAPACITY);
    const startRev = ring.revision;

    ring.add(100, 0, 0, 10, 10, 10);
    expect(ring.touches(startRev, 115, 0, 0, 6)).toBe(true);
    expect(ring.touches(startRev, 115, 0, 0, 4)).toBe(false);
    expect(ring.touches(ring.revision, 100, 0, 0, 100)).toBe(false);

    const boxes: Array<{ minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number }> = [];
    expect(ring.changesSince(startRev, boxes)).toBe(true);
    expect(boxes.length).toBe(1);
    expect(boxes[0]).toEqual({ minX: 90, minY: -10, minZ: -10, maxX: 110, maxY: 10, maxZ: 10 });

    // Overflow past 256 entries: touches returns true conservatively and changesSince returns false.
    for (let i = 0; i < STATIC_CASTER_CHANGES_CAPACITY; i++)
      ring.add(99999, 99999, 99999, 1, 1, 1);

    expect(ring.touches(startRev, 0, 0, 0, 1)).toBe(true);
    expect(ring.changesSince(startRev, boxes)).toBe(false);
    expect(boxes.length).toBe(0);
  });
});

describe("ShadowReceivers swept light-space caster culling", () => {
  it("keeps casters whose swept shadow enters the frustum and culls casters sweeping away", () => {
    const view = forwardView({ x: 0, y: 0, z: 0 });
    // Sun shining straight down (-Z).
    const lightDir = { x: 0, y: 0, z: -1 };
    const light: CascadeLight = { forward: lightDir, right: { x: 0, y: -1, z: 0 }, up: { x: 1, y: 0, z: 0 } };
    const cascades: Cascade[] = [];
    computeCascades(cascades, view, light, 2, 15000, 0.91, 2048);
    const c0 = cascades[0];
    const texel = c0.width / 2048;
    const margin = RECEIVER_MARGIN_TEXELS * texel;
    const sphere = { x: c0.sphereX, y: c0.sphereY, z: c0.sphereZ };
    const receivers = ShadowReceivers.fromCamera(view, lightDir, sphere, c0.sphereRadius, sphere, c0.sphereRadius, margin);

    // Caster directly inside frustum & sphere: must shadow.
    expect(receivers.mayShadow(c0.sphereX, c0.sphereY, c0.sphereZ, 10, 10, 10)).toBe(true);
    expect(receivers.mayShadowSphere(c0.sphereX, c0.sphereY, c0.sphereZ, 10)).toBe(true);

    // Caster ABOVE the frustum (+Z) shining DOWN (-Z) into the frustum: must shadow!
    expect(receivers.mayShadow(c0.sphereX, c0.sphereY, c0.sphereZ + 500, 10, 10, 10)).toBe(true);
    expect(receivers.mayShadowSphere(c0.sphereX, c0.sphereY, c0.sphereZ + 500, 10)).toBe(true);

    // Caster BELOW the frustum & sphere (-Z) shining DOWN (-Z) away from frustum: must be culled!
    expect(receivers.mayShadow(c0.sphereX, c0.sphereY, c0.sphereZ - c0.sphereRadius - 500, 10, 10, 10)).toBe(false);
    expect(receivers.mayShadowSphere(c0.sphereX, c0.sphereY, c0.sphereZ - c0.sphereRadius - 500, 10)).toBe(false);

    // Caster far to the left (+Y) outside frustum when light shines straight down (-Z): cannot enter frustum -> culled!
    expect(receivers.mayShadow(c0.sphereX, c0.sphereY + c0.sphereRadius + 500, c0.sphereZ + 100, 10, 10, 10)).toBe(false);
  });
});

describe("cullPointLightGroup & texel-size culling", () => {
  it("produces an exact 6-bit face mask per caster from one sphere query", () => {
    const light = { x: 10, y: 20, z: 30 };
    const radius = 200;
    const planes = Array.from({ length: 6 }, (_, f) =>
      clipPlanes(new Float64Array(24), cubeShadowClip(new Float32Array(16), light, f, radius)),
    );

    // Out of light sphere -> mask 0.
    expect(cullPointLightGroup(light.x, light.y, light.z, radius, planes, 500, 20, 30, 10)).toBe(0);

    // Directly along -X from light (d = light - p = (+100, 0, 0) -> face 0 only!).
    const maskFace0 = cullPointLightGroup(light.x, light.y, light.z, radius, planes, light.x - 100, light.y, light.z, 5);
    expect(maskFace0).toBe(1 << 0);

    // Center overlaps light -> hits all 6 faces (0b111111 = 63).
    expect(cullPointLightGroup(light.x, light.y, light.z, radius, planes, light.x, light.y, light.z, 10)).toBe(63);

    // Batch helper populates per-face arrays and applies local texel culling.
    const items = [
      { cx: light.x - 100, cy: light.y, cz: light.z, radius: 10 }, // big enough on face 0
      { cx: light.x + 100, cy: light.y, cz: light.z, radius: 0.1 }, // sub-texel on face 1 (culled at 512 res)
      { cx: light.x, cy: light.y, cz: light.z + 500, radius: 10 }, // out of range
    ];
    const perFace = Array.from({ length: 6 }, () => [] as number[]);
    const active = cullPointLightCasters(light.x, light.y, light.z, radius, planes, [0, 1, 2], items, perFace, 512, 1.5);
    expect(active).toBe(1 << 0);
    expect(perFace[0]).toEqual([0]);
    expect(perFace[1]).toEqual([]);
  });

  it("culls sub-texel casters for cascades and perspective local shadows", () => {
    expect(cullByCascadeTexelSize(1.0, 1.0, 1.5)).toBe(true);
    expect(cullByCascadeTexelSize(2.0, 1.0, 1.5)).toBe(false);

    // At distance 100, tanHalfFov = 1, res = 512: texel = 200/512 = 0.390625, minTexels 1.5 -> threshold 0.586.
    expect(cullByLocalTexelSize(100 * 100, 0.5, 1, 512, 1.5)).toBe(true);
    expect(cullByLocalTexelSize(100 * 100, 1.0, 1, 512, 1.5)).toBe(false);
    // Caster containing light is never culled.
    expect(cullByLocalTexelSize(4, 5, 1, 512, 1.5)).toBe(false);
  });
});
