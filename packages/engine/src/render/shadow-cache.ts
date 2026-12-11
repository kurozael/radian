/**
 * Pure-CPU Borealis-inspired shadow caching, settling, invalidation, receiver culling,
 * point-light cube group culling, and texel-size caster culling infrastructure.
 *
 * Ported from Borealis (`engine/Borealis/Shadows/ShadowCache.cs`, `SettledCasters.cs`,
 * `StaticCasterChanges.cs`, `ShadowReceivers.cs`, `ShadowMapper.cs`,
 * `Pipeline/Shadows/ShadowSystem.cs`, and `Pipeline/RenderSystem.Culling.cs`).
 */

import { sphereInPlanes, type Direction } from "./local-shadows.ts";
import type { CascadeView } from "./shadows.ts";

/** Frames a cached local shadow map may wait before starvation-proof priority puts it first. */
export const SHADOW_CACHE_STALE_FRAMES = 30;

/** Seconds a cached light entry may sit unused before eviction. */
export const SHADOW_CACHE_EVICTION_SECONDS = 2.0;

/** Maximum debt carry-over as a multiple of one frame's face/texel budget. */
export const SHADOW_CACHE_MAX_DEBT_MULTIPLIER = 3;

/** Default number of point-light equivalents (6 faces each) allowed to update per frame. */
export const SHADOW_CACHE_DEFAULT_MAX_UPDATES = 2;

/** Default reference resolution for per-frame texel budget calculation. */
export const SHADOW_CACHE_DEFAULT_MAX_RESOLUTION = 1024;

/** Margin in cascade texels added around the camera frustum for swept receiver culling. */
export const RECEIVER_MARGIN_TEXELS = 12;

/** Default minimum caster radius in shadow-map texels before texel-size culling drops it. */
export const DEFAULT_MIN_SHADOW_CASTER_TEXELS = 1.5;

/** Default seconds a dynamic caster must remain stationary before entering static shadow caches. */
export const SETTLED_DEFAULT_SECONDS = 2.0;

/** Default seconds a restless (oscillating) caster must remain stationary before settling. */
export const SETTLED_DEFAULT_RESTLESS_SECONDS = 30.0;

/** How many times a caster may move after settling before being flagged restless. */
export const SETTLED_MAX_SETTLES = 2;

/** Frame-time bucket granularity in seconds to bound ring growth at high framerates. */
const SETTLED_GRANULARITY = 1 / 64;

/** Fixed capacity of the {@link StaticCasterChanges} AABB invalidation ring buffer. */
export const STATIC_CASTER_CHANGES_CAPACITY = 256;

/**
 * Compute Borealis refresh priority for a cached local shadow map.
 * Maps with `age >= SHADOW_CACHE_STALE_FRAMES` always sort ahead of non-stale maps,
 * stalest first, guaranteeing zero starvation.
 */
export function computeShadowPriority(age: number, screenSize: number): number {
  return age >= SHADOW_CACHE_STALE_FRAMES
    ? 1e12 + age
    : age * Math.exp(6 * screenSize);
}

/** Per-light state tracked by {@link ShadowCache}. */
export interface ShadowCacheEntry<K = unknown> {
  /** Opaque light identity (component reference or ID). */
  readonly key: K;
  /** True for 6-face point light cube shadows, false for 1-face spot shadows. */
  isCube: boolean;
  /** Current shadow map resolution per face. */
  resolution: number;
  /** Last observed normalized screen size (0..1). */
  screenSize: number;
  /** Whether the light is explicitly static (caches static geometry immediately). */
  staticLight: boolean;
  /** Whether this entry has ever completed a shadow render. */
  everDrawn: boolean;
  /** Frame index when this light's shadow map was last rendered (0 = invalidated/never drawn). */
  renderedFrame: number;
  /** Frame index when this light was last visible/requested. */
  usedFrame: number;
  /** Timestamp in seconds when this light was last seen. */
  lastSeenTime: number;
  /** Timestamp in seconds when this light's static cache was last drawn. */
  staticDrawnAt: number;
  /** Last observed {@link StaticCasterChanges.revision} for static casters. */
  staticRevision: number;
  /** Last observed {@link StaticCasterChanges.revision} for settled casters. */
  settledRevision: number;
  /** {@link SettledCasters.now} stamp when this light last moved or changed projection. */
  movedStamp: number;
  /** {@link SettledCasters.stamp} cutoff baked into the current static cache. */
  settledStamp: number;
  /** {@link SettledCasters.restlessStamp} cutoff baked into the current static cache. */
  restlessStamp: number;
  /** Whether a static caster cache texture currently exists for this light. */
  hasStaticCache: boolean;
  /** Monotonic version of the static cache contents. */
  staticVersion: number;
  /** Monotonic version of the live shadow map contents. */
  mapVersion: number;
  /** Static cache version currently copied cleanly into the live map (-1 if dynamic casters are on top). */
  copiedStaticVersion: number;
  /** Live map version when the clean static cache copy was recorded. */
  copiedMapVersion: number;
  /** Last seen transform version for movement invalidation. */
  transformVersion: number;
  /** Last seen light radius. */
  radius: number;
  /** Last seen outer cone angle in degrees (spot lights). */
  coneOuter: number;
  /** Whether this entry was scheduled to update during the current frame. */
  scheduled: boolean;
  /** Priority score computed during {@link ShadowCache.beginFrame}. */
  priority: number;
  /** Faces reserved out of the current frame's budget. */
  reservedFaces: number;
  /** Texels reserved out of the current frame's budget. */
  reservedTexels: number;
  /** Faces charged to this frame's spend (available for zero-caster refund). */
  chargedFaces: number;
  /** Texels charged to this frame's spend (available for zero-caster refund). */
  chargedTexels: number;
  /** Count of newly settled casters observed on top of the static cache. */
  newlySettledCount: number;
  /** Whether this light expects to redraw its static cache on its next update. */
  wantsStaticCacheRedraw: boolean;
}

/** Input descriptor for {@link ShadowCache.registerOrTouch}. */
export interface ShadowCacheTouchDesc {
  isCube: boolean;
  resolution: number;
  screenSize: number;
  staticLight?: boolean;
  transformVersion: number;
  radius: number;
  coneOuter?: number;
  frame: number;
  nowSeconds: number;
  lightX?: number;
  lightY?: number;
  lightZ?: number;
  staticChanges?: StaticCasterChanges | null;
  settledChanges?: StaticCasterChanges | null;
  settledCasters?: { readonly now: number } | null;
}

/** Result of {@link ShadowCache.shouldDrawLight}. */
export interface ShadowDrawDecision {
  draw: boolean;
  reason: "new" | "scheduled" | "fullscreen" | "invalidated" | "cached" | "waiting";
}

/** Result of {@link ShadowCache.keepOrDraw}. */
export interface KeepOrDrawResult {
  /** Bitmask of faces (bit i = face i) that must be rendered this frame. 0 means keep existing map. */
  drawFaceMask: number;
  /** True when face 0 should copy the static cache before drawing dynamic casters. */
  copyStaticCache: boolean;
  /** Number of faces refunded to the frame budget because they had zero dynamic casters. */
  refundedFaces: number;
}

/** Read-only snapshot of {@link ShadowCache} budget counters. */
export interface ShadowCacheBudgetStats {
  budgetFaces: number;
  budgetTexels: number;
  spentFaces: number;
  spentTexels: number;
  debtFaces: number;
  debtTexels: number;
  reservedFaces: number;
  reservedTexels: number;
  entryCount: number;
  scheduledCount: number;
}

/** Cost in faces for one update of `entry`. */
function entryUpdateFaces(entry: ShadowCacheEntry<unknown>): number {
  const base = entry.isCube ? 6 : 1;
  return entry.wantsStaticCacheRedraw ? base * 2 : base;
}

/** Cost in texels for one update of `entry`. */
function entryUpdateTexels(entry: ShadowCacheEntry<unknown>): number {
  return entryUpdateFaces(entry) * entry.resolution * entry.resolution;
}

function compareEntriesByPriority(a: ShadowCacheEntry<unknown>, b: ShadowCacheEntry<unknown>): number {
  return b.priority - a.priority;
}

function clampNumber(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/**
 * Borealis debt-based local shadow face+texel budgeter and cache state tracker.
 * Pure CPU: tracks update scheduling, starvation-proof `age >= 30` priority,
 * budget debt carry-over, `keepOrDraw`, and zero-caster face refunds.
 */
export class ShadowCache<K = unknown> {
  /** Eviction timeout in seconds for lights not seen recently. */
  evictionSeconds = SHADOW_CACHE_EVICTION_SECONDS;

  /** Resident shadow memory cap in bytes (0 = unlimited). */
  maxResidentBytes = 0;

  /** Current resident shadow bytes tracked externally or via {@link setResidentBytes}. */
  residentBytes = 0;

  private budgetFaces = 0;
  private budgetTexels = 0;
  private spentFaces = 0;
  private spentTexels = 0;
  private debtFaces = 0;
  private debtTexels = 0;
  private reservedFaces = 0;
  private reservedTexels = 0;
  private frameStamp = -1;
  private scheduledCount = 0;

  private readonly map = new Map<K, ShadowCacheEntry<K>>();
  private readonly entries: ShadowCacheEntry<K>[] = [];
  private readonly schedule: ShadowCacheEntry<K>[] = [];

  /** Look up an existing entry by light key. */
  get(key: K): ShadowCacheEntry<K> | undefined {
    return this.map.get(key);
  }

  /** Number of cached light entries currently tracked. */
  get size(): number {
    return this.entries.length;
  }

  /** Whether adding `moreBytes` would exceed {@link maxResidentBytes}. */
  overBytes(moreBytes: number): boolean {
    return this.maxResidentBytes > 0 && this.residentBytes + moreBytes > this.maxResidentBytes;
  }

  /** Update the externally tracked resident shadow map byte total. */
  setResidentBytes(bytes: number): void {
    this.residentBytes = Math.max(0, bytes);
  }

  /** Read a snapshot of the current frame's budget, debt, spend, and reservation counters. */
  get stats(): ShadowCacheBudgetStats {
    return {
      budgetFaces: this.budgetFaces,
      budgetTexels: this.budgetTexels,
      spentFaces: this.spentFaces,
      spentTexels: this.spentTexels,
      debtFaces: this.debtFaces,
      debtTexels: this.debtTexels,
      reservedFaces: this.reservedFaces,
      reservedTexels: this.reservedTexels,
      entryCount: this.entries.length,
      scheduledCount: this.scheduledCount,
    };
  }

  /**
   * Advance the shadow cache once per engine frame: carry over budget debt from the previous
   * frame, evict lights unused for {@link evictionSeconds}, and schedule priority-ordered
   * updates within the remaining face and texel budgets.
   */
  beginFrame(
    frame: number,
    nowSeconds: number,
    maxUpdates = SHADOW_CACHE_DEFAULT_MAX_UPDATES,
    maxResolution = SHADOW_CACHE_DEFAULT_MAX_RESOLUTION,
    maxResidentBytes = this.maxResidentBytes,
  ): void {
    if (this.frameStamp === frame)
      return;
    this.frameStamp = frame;
    this.maxResidentBytes = maxResidentBytes;

    const newBudgetFaces = Math.max(0, maxUpdates) * 6;
    const newBudgetTexels = Math.floor((newBudgetFaces * maxResolution * maxResolution) / 2);

    // Carry over overspend from the previous frame, clamped to 3x the new budget (Borealis ShadowCache.cs:318).
    this.debtFaces = clampNumber(
      this.debtFaces + this.spentFaces - this.budgetFaces,
      0,
      SHADOW_CACHE_MAX_DEBT_MULTIPLIER * newBudgetFaces,
    );
    this.debtTexels = clampNumber(
      this.debtTexels + this.spentTexels - this.budgetTexels,
      0,
      SHADOW_CACHE_MAX_DEBT_MULTIPLIER * newBudgetTexels,
    );
    this.budgetFaces = newBudgetFaces;
    this.budgetTexels = newBudgetTexels;
    this.spentFaces = 0;
    this.spentTexels = 0;
    this.reservedFaces = 0;
    this.reservedTexels = 0;
    this.scheduledCount = 0;

    // Evict stale entries that have not been requested within evictionSeconds.
    const entries = this.entries;
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (nowSeconds - entry.lastSeenTime < this.evictionSeconds)
        continue;
      this.map.delete(entry.key);
      const last = entries.length - 1;
      if (i !== last)
        entries[i] = entries[last];
      entries.pop();
    }

    // Schedule updates for entries active on the previous frame, ordered by priority descending.
    const schedule = this.schedule;
    schedule.length = 0;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      entry.scheduled = false;
      entry.reservedFaces = 0;
      entry.reservedTexels = 0;
      entry.chargedFaces = 0;
      entry.chargedTexels = 0;
      if (entry.usedFrame !== frame - 1)
        continue;
      const age = Math.max(0, frame - entry.renderedFrame);
      entry.priority = computeShadowPriority(age, entry.screenSize);
      schedule.push(entry);
    }

    if (schedule.length > 1)
      schedule.sort(compareEntriesByPriority);

    let remainingFaces = this.budgetFaces - this.debtFaces;
    let remainingTexels = this.budgetTexels - this.debtTexels;
    let taken = 0;

    for (let i = 0; i < schedule.length; i++) {
      const entry = schedule[i];
      if (this.budgetFaces === 0)
        break;
      const costFaces = entryUpdateFaces(entry);
      const costTexels = entryUpdateTexels(entry);
      // The #1 highest-priority entry always gets a turn regardless of debt so maps never starve.
      if (taken > 0 && (costFaces > remainingFaces || costTexels > remainingTexels))
        continue;

      entry.scheduled = true;
      entry.reservedFaces = costFaces;
      entry.reservedTexels = costTexels;
      this.reservedFaces += costFaces;
      this.reservedTexels += costTexels;
      remainingFaces -= costFaces;
      remainingTexels -= costTexels;
      taken++;
    }

    this.scheduledCount = taken;
  }

  /**
   * Register or touch a light for the current frame, invalidating its static cache if its
   * transform, shape, resolution, or nearby static/settled casters changed.
   */
  registerOrTouch(key: K, desc: ShadowCacheTouchDesc): ShadowCacheEntry<K> {
    const nowStamp = desc.settledCasters ? desc.settledCasters.now : desc.frame + 1;
    let entry = this.map.get(key);
    if (!entry) {
      entry = {
        key,
        isCube: desc.isCube,
        resolution: desc.resolution,
        screenSize: desc.screenSize,
        staticLight: desc.staticLight ?? false,
        everDrawn: false,
        renderedFrame: 0,
        usedFrame: desc.frame,
        lastSeenTime: desc.nowSeconds,
        staticDrawnAt: -Infinity,
        staticRevision: desc.staticChanges?.revision ?? 0,
        settledRevision: desc.settledChanges?.revision ?? 0,
        movedStamp: nowStamp,
        settledStamp: 0,
        restlessStamp: 0,
        hasStaticCache: false,
        staticVersion: 0,
        mapVersion: 0,
        copiedStaticVersion: -1,
        copiedMapVersion: -1,
        transformVersion: desc.transformVersion,
        radius: desc.radius,
        coneOuter: desc.coneOuter ?? 0,
        scheduled: false,
        priority: 0,
        reservedFaces: 0,
        reservedTexels: 0,
        chargedFaces: 0,
        chargedTexels: 0,
        newlySettledCount: 0,
        wantsStaticCacheRedraw: false,
      };
      this.map.set(key, entry);
      this.entries.push(entry);
      return entry;
    }

    const coneOuter = desc.coneOuter ?? 0;
    const projectionChanged =
      entry.isCube !== desc.isCube
      || entry.radius !== desc.radius
      || (!desc.isCube && entry.coneOuter !== coneOuter)
      || entry.resolution !== desc.resolution;

    if (projectionChanged || entry.transformVersion !== desc.transformVersion) {
      entry.isCube = desc.isCube;
      entry.resolution = desc.resolution;
      entry.radius = desc.radius;
      entry.coneOuter = coneOuter;
      entry.transformVersion = desc.transformVersion;
      entry.movedStamp = nowStamp;
      this.dropStaticCache(entry);
    }

    // Spatial invalidation from static or settled caster AABB changes.
    if (entry.hasStaticCache && desc.lightX !== undefined && desc.lightY !== undefined && desc.lightZ !== undefined) {
      if (desc.staticChanges && entry.staticRevision !== desc.staticChanges.revision) {
        if (desc.staticChanges.touches(entry.staticRevision, desc.lightX, desc.lightY, desc.lightZ, desc.radius))
          this.dropStaticCache(entry);
        entry.staticRevision = desc.staticChanges.revision;
      }
      if (desc.settledChanges && entry.settledRevision !== desc.settledChanges.revision) {
        if (desc.settledChanges.touches(entry.settledRevision, desc.lightX, desc.lightY, desc.lightZ, desc.radius))
          this.dropStaticCache(entry);
        entry.settledRevision = desc.settledChanges.revision;
      }
    }

    entry.staticLight = desc.staticLight ?? entry.staticLight;
    entry.screenSize = desc.screenSize;
    entry.usedFrame = desc.frame;
    entry.lastSeenTime = desc.nowSeconds;
    return entry;
  }

  /** Drop an entry's static cache and force its shadow map to re-render. */
  dropStaticCache(entry: ShadowCacheEntry<K>): void {
    entry.hasStaticCache = false;
    entry.copiedStaticVersion = -1;
    entry.copiedMapVersion = -1;
    entry.renderedFrame = 0;
  }

  /**
   * Whether a new or resized light fits in the remaining frame budget after spend and reservations.
   * The first draw of an idle frame always fits to guarantee forward progress.
   */
  hasRoomFor(faces: number, texels: number): boolean {
    if (this.budgetFaces === 0 || (this.spentFaces === 0 && this.reservedFaces === 0))
      return true;
    return (
      this.spentFaces + this.reservedFaces + faces <= this.budgetFaces - this.debtFaces
      && this.spentTexels + this.reservedTexels + texels <= this.budgetTexels - this.debtTexels
    );
  }

  /**
   * Decide whether `entry` should render this frame, keep its cached shadow map, or wait
   * for next frame's budget (Borealis `ShadowMapper.Waits` + scheduled time-slicing).
   */
  shouldDrawLight(entry: ShadowCacheEntry<K>, frame: number): ShadowDrawDecision {
    if (entry.renderedFrame === frame)
      return { draw: false, reason: "cached" };

    if (!entry.everDrawn) {
      if (entry.screenSize >= 1)
        return { draw: true, reason: "fullscreen" };
      if (entry.scheduled || this.hasRoomFor(entryUpdateFaces(entry), entryUpdateTexels(entry)))
        return { draw: true, reason: "new" };
      return { draw: false, reason: "waiting" };
    }

    if (entry.renderedFrame === 0)
      return { draw: true, reason: "invalidated" };

    if (entry.scheduled)
      return { draw: true, reason: "scheduled" };

    return { draw: false, reason: "cached" };
  }

  /** Release any budget reservation held by `entry`. */
  unreserve(entry: ShadowCacheEntry<K>): void {
    if (entry.reservedFaces === 0 && entry.reservedTexels === 0)
      return;
    this.reservedFaces = Math.max(0, this.reservedFaces - entry.reservedFaces);
    this.reservedTexels = Math.max(0, this.reservedTexels - entry.reservedTexels);
    entry.reservedFaces = 0;
    entry.reservedTexels = 0;
  }

  /** Account for faces and texels drawn (or refunded when negative) this frame. */
  spend(faces: number, texels: number): void {
    this.spentFaces += faces;
    this.spentTexels += texels;
  }

  /**
   * Record that `entry` drew `faces` faces this frame, releasing its reservation and charging
   * the frame budget.
   */
  markDrawn(entry: ShadowCacheEntry<K>, faces: number, frame: number): void {
    const texels = faces * entry.resolution * entry.resolution;
    this.unreserve(entry);
    this.spend(faces, texels);
    entry.chargedFaces += faces;
    entry.chargedTexels += texels;
    entry.everDrawn = true;
    entry.renderedFrame = frame;
    entry.scheduled = false;
  }

  /** Record that `entry` built or refreshed its static caster cache. */
  markStaticCacheDrawn(
    entry: ShadowCacheEntry<K>,
    nowSeconds: number,
    settledStamp = 0,
    restlessStamp = 0,
    staticRevision = entry.staticRevision,
    settledRevision = entry.settledRevision,
  ): void {
    entry.hasStaticCache = true;
    entry.staticVersion++;
    entry.staticDrawnAt = nowSeconds;
    entry.settledStamp = settledStamp;
    entry.restlessStamp = restlessStamp;
    entry.staticRevision = staticRevision;
    entry.settledRevision = settledRevision;
    entry.newlySettledCount = 0;
    entry.wantsStaticCacheRedraw = false;
    entry.copiedStaticVersion = -1;
    entry.copiedMapVersion = -1;
  }

  /**
   * Refund budget for `faces` that turned out to have zero casters and were skipped
   * (Borealis `ShadowMapper.Refund`). Clamped to what was charged to `entry` this frame.
   */
  refund(keyOrEntry: K | ShadowCacheEntry<K>, faces: number): number {
    const entry = this.isEntry(keyOrEntry) ? keyOrEntry : this.map.get(keyOrEntry);
    if (!entry || faces <= 0 || entry.chargedFaces <= 0)
      return 0;

    const refundable = Math.min(faces, entry.chargedFaces);
    const texels = refundable * entry.resolution * entry.resolution;
    this.spend(-refundable, -texels);
    entry.chargedFaces -= refundable;
    entry.chargedTexels = Math.max(0, entry.chargedTexels - texels);
    return refundable;
  }

  /**
   * Borealis `ShadowSystem.KeepOrDraw`: for a light drawing dynamic casters on top of a
   * cached static shadow map (or checking empty faces), skips faces with zero casters and
   * refunds their budget. When all faces have zero dynamic casters and the live map already
   * holds a clean copy of the current static cache, skips all faces and refunds the full light.
   */
  keepOrDraw(entry: ShadowCacheEntry<K>, faceHasCasters: readonly boolean[]): KeepOrDrawResult {
    const faceCount = faceHasCasters.length;
    if (faceCount === 0)
      return { drawFaceMask: 0, copyStaticCache: false, refundedFaces: 0 };

    let plain = true;
    for (let i = 0; i < faceCount; i++) {
      if (faceHasCasters[i]) {
        plain = false;
        break;
      }
    }

    if (
      plain
      && entry.hasStaticCache
      && entry.copiedStaticVersion === entry.staticVersion
      && entry.copiedMapVersion === entry.mapVersion
    ) {
      const refundedFaces = this.refund(entry, faceCount);
      return { drawFaceMask: 0, copyStaticCache: false, refundedFaces };
    }

    let drawFaceMask = 0;
    let refundedFaces = 0;

    if (entry.hasStaticCache) {
      // Face 0 copies the static cache for all faces; subsequent faces only run when they have casters.
      drawFaceMask |= 1;
      entry.mapVersion++;
      for (let i = 1; i < faceCount; i++) {
        if (!faceHasCasters[i]) {
          refundedFaces += this.refund(entry, 1);
          continue;
        }
        drawFaceMask |= 1 << i;
        entry.mapVersion++;
      }

      if (plain) {
        entry.copiedStaticVersion = entry.staticVersion;
        entry.copiedMapVersion = entry.mapVersion;
      } else {
        entry.copiedStaticVersion = -1;
        entry.copiedMapVersion = -1;
      }

      return { drawFaceMask, copyStaticCache: true, refundedFaces };
    }

    // Without a static cache: any face with zero casters that was already cleared can be refunded
    // when the caller tracks clear state; here we report all faces that actually have casters,
    // refunding empty faces.
    for (let i = 0; i < faceCount; i++) {
      if (!faceHasCasters[i]) {
        refundedFaces += this.refund(entry, 1);
        continue;
      }
      drawFaceMask |= 1 << i;
      entry.mapVersion++;
    }
    return { drawFaceMask, copyStaticCache: false, refundedFaces };
  }

  /** Remove a light from the cache (e.g. when destroyed or disabled). */
  remove(key: K): boolean {
    const entry = this.map.get(key);
    if (!entry)
      return false;
    this.unreserve(entry);
    this.map.delete(key);
    const idx = this.entries.indexOf(entry);
    if (idx >= 0) {
      const last = this.entries.length - 1;
      if (idx !== last)
        this.entries[idx] = this.entries[last];
      this.entries.pop();
    }
    return true;
  }

  /** Clear every cached entry and reset all budget/debt counters. */
  clear(): void {
    this.map.clear();
    this.entries.length = 0;
    this.schedule.length = 0;
    this.frameStamp = -1;
    this.budgetFaces = 0;
    this.budgetTexels = 0;
    this.spentFaces = 0;
    this.spentTexels = 0;
    this.debtFaces = 0;
    this.debtTexels = 0;
    this.reservedFaces = 0;
    this.reservedTexels = 0;
    this.scheduledCount = 0;
  }

  private isEntry(value: K | ShadowCacheEntry<K>): value is ShadowCacheEntry<K> {
    return typeof value === "object" && value !== null && "key" in value && "renderedFrame" in value && "mapVersion" in value;
  }
}

/** Ring buffer of `(stamp, time)` frame buckets, grouping frames within {@link SETTLED_GRANULARITY}. */
class FrameTimeRing {
  private stamps: Float64Array;
  private times: Float64Array;
  private first = 0;
  private count = 0;

  constructor(initialCapacity: number) {
    this.stamps = new Float64Array(initialCapacity);
    this.times = new Float64Array(initialCapacity);
  }

  get length(): number {
    return this.count;
  }

  get oldestStamp(): number {
    return this.stamps[this.first];
  }

  get oldestTime(): number {
    return this.times[this.first];
  }

  add(stamp: number, time: number): void {
    const cap = this.stamps.length;
    if (this.count > 0) {
      const newestIdx = (this.first + this.count - 1) % cap;
      if (time - this.times[newestIdx] < SETTLED_GRANULARITY) {
        this.stamps[newestIdx] = stamp;
        return;
      }
    }

    if (this.count === cap) {
      const newCap = cap * 2;
      const newStamps = new Float64Array(newCap);
      const newTimes = new Float64Array(newCap);
      for (let i = 0; i < this.count; i++) {
        const src = (this.first + i) % cap;
        newStamps[i] = this.stamps[src];
        newTimes[i] = this.times[src];
      }
      this.stamps = newStamps;
      this.times = newTimes;
      this.first = 0;
    }

    const dst = (this.first + this.count) % this.stamps.length;
    this.stamps[dst] = stamp;
    this.times[dst] = time;
    this.count++;
  }

  takeStamp(): number {
    const stamp = this.stamps[this.first];
    this.first = (this.first + 1) % this.stamps.length;
    this.count--;
    return stamp;
  }

  clear(): void {
    this.first = 0;
    this.count = 0;
  }
}

/** Per-caster settle tracking entry stored inside {@link SettledCasters}. */
interface CasterSettleRecord {
  /** Positive tick when last moved; negative tick when marked restless. */
  movedStamp: number;
  /** How many times this caster has moved after previously settling. */
  settleCount: number;
}

/**
 * Tracks when stationary dynamic casters settle enough to enter static shadow caches
 * (Borealis `SettledCasters.cs`).
 *
 * Uses a 2-second settle window by default. Dynamic casters that move again after settling
 * more than {@link maxSettles} times (oscillating doors, patrols, turrets) are marked restless
 * and require a 30-second stationary window so they stop thrashing shadow caches.
 *
 * Stamps are encoded as signed integers: positive = normal caster, negative = restless caster,
 * 0 = never moved (always settled).
 */
export class SettledCasters<Id = number> {
  /** Seconds a normal dynamic caster must stay stationary to settle. */
  seconds = SETTLED_DEFAULT_SECONDS;

  /** Seconds a restless dynamic caster must stay stationary to settle. */
  restlessSeconds = SETTLED_DEFAULT_RESTLESS_SECONDS;

  /** Moves-after-settle threshold before a caster becomes restless. */
  maxSettles = SETTLED_MAX_SETTLES;

  private ticks = 1;
  private _stamp = 0;
  private _restlessStamp = 0;
  private readonly frames = new FrameTimeRing(256);
  private readonly restlessFrames = new FrameTimeRing(2048);
  private readonly casters = new Map<Id, CasterSettleRecord>();

  /** Current frame stamp (monotonically increasing from 1). */
  get now(): number {
    return this.ticks;
  }

  /** Latest movement stamp that counts as settled for normal casters. */
  get stamp(): number {
    return this._stamp;
  }

  /** Latest movement stamp that counts as settled for restless casters. */
  get restlessStamp(): number {
    return this._restlessStamp;
  }

  /** Advance the settle clock once per engine frame with monotonically increasing time in seconds. */
  tick(nowSeconds: number): void {
    this.ticks++;
    const current = this.ticks;
    this.frames.add(current, nowSeconds);
    this.restlessFrames.add(current, nowSeconds);

    while (this.frames.length > 0 && nowSeconds - this.frames.oldestTime >= this.seconds)
      this._stamp = this.frames.takeStamp();
    while (this.restlessFrames.length > 0 && nowSeconds - this.restlessFrames.oldestTime >= this.restlessSeconds)
      this._restlessStamp = this.restlessFrames.takeStamp();
  }

  /** Check whether a signed movement stamp counted as settled given `(stamp, restlessStamp)` cutoffs. */
  static settledBy(movedStamp: number, stamp: number, restlessStamp: number): boolean {
    if (movedStamp === 0)
      return true;
    return movedStamp < 0 ? -movedStamp <= restlessStamp : movedStamp <= stamp;
  }

  /** Check whether a signed movement stamp counts as settled right now. */
  isStampSettled(movedStamp: number): boolean {
    return SettledCasters.settledBy(movedStamp, this._stamp, this._restlessStamp);
  }

  /** Whether a signed movement stamp carries the restless flag. */
  static isStampRestless(movedStamp: number): boolean {
    return movedStamp < 0;
  }

  /**
   * Record that caster `id` moved on the current frame. If it had already settled before moving,
   * increments its settle-break counter and marks it restless once `settleCount >= maxSettles`.
   * Returns its new signed movement stamp.
   */
  recordMove(id: Id): number {
    let record = this.casters.get(id);
    const now = this.now;
    if (!record) {
      record = { movedStamp: now, settleCount: 0 };
      this.casters.set(id, record);
      return now;
    }

    const wasRestless = record.movedStamp < 0;
    if (!wasRestless && this.isStampSettled(record.movedStamp))
      record.settleCount++;

    const restless = wasRestless || record.settleCount >= this.maxSettles;
    record.movedStamp = restless ? -now : now;
    return record.movedStamp;
  }

  /** Return the signed movement stamp for caster `id` (0 if never recorded as moving). */
  getStamp(id: Id): number {
    return this.casters.get(id)?.movedStamp ?? 0;
  }

  /** Whether caster `id` currently counts as settled. */
  isSettled(id: Id): boolean {
    const record = this.casters.get(id);
    return !record || this.isStampSettled(record.movedStamp);
  }

  /** Whether caster `id` has been promoted to restless (oscillating). */
  isRestless(id: Id): boolean {
    const record = this.casters.get(id);
    return record !== undefined && record.movedStamp < 0;
  }

  /** Forget tracking state for a destroyed caster. */
  remove(id: Id): void {
    this.casters.delete(id);
  }

  /** Reset the settle clock (and optionally mark everything prior to `now` settled). */
  reset(settled = false): void {
    this.frames.clear();
    this.restlessFrames.clear();
    const cutoff = settled ? this.now - 1 : 0;
    this._stamp = cutoff;
    this._restlessStamp = cutoff;
    if (!settled)
      this.casters.clear();
  }
}

/** One AABB recorded in {@link StaticCasterChanges}. */
export interface CasterChangeBox {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

/**
 * 256-entry ring buffer of AABBs where static or settled shadow casters changed
 * (Borealis `StaticCasterChanges.cs`). Local light caches check {@link touches} against
 * their last seen {@link revision} so distant edits never invalidate unrelated lights.
 */
export class StaticCasterChanges {
  readonly capacity: number;
  private readonly mins: Float64Array;
  private readonly maxs: Float64Array;
  private _revision = 0;

  constructor(capacity = STATIC_CASTER_CHANGES_CAPACITY) {
    this.capacity = Math.max(1, Math.trunc(capacity));
    this.mins = new Float64Array(this.capacity * 3);
    this.maxs = new Float64Array(this.capacity * 3);
  }

  /** Total number of changes recorded so far. */
  get revision(): number {
    return this._revision;
  }

  /** Record a change within an AABB given by center and half-extents. */
  add(cx: number, cy: number, cz: number, ex: number, ey: number, ez: number): void {
    const ax = Math.abs(ex);
    const ay = Math.abs(ey);
    const az = Math.abs(ez);
    this.addBounds(cx - ax, cy - ay, cz - az, cx + ax, cy + ay, cz + az);
  }

  /** Record a change within an explicit `[min, max]` AABB. */
  addBounds(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): void {
    const slot = (this._revision % this.capacity) * 3;
    this.mins[slot] = minX;
    this.mins[slot + 1] = minY;
    this.mins[slot + 2] = minZ;
    this.maxs[slot] = maxX;
    this.maxs[slot + 1] = maxY;
    this.maxs[slot + 2] = maxZ;
    this._revision++;
  }

  /**
   * Whether any change after `since` intersects the sphere `(cx, cy, cz, radius)`.
   * Returns `true` conservatively if more than {@link capacity} changes occurred since `since`.
   */
  touches(since: number, cx: number, cy: number, cz: number, radius: number): boolean {
    if (this._revision <= since)
      return false;
    if (this._revision - since > this.capacity)
      return true;

    const rSq = radius * radius;
    const mins = this.mins;
    const maxs = this.maxs;
    const cap = this.capacity;
    for (let rev = since; rev < this._revision; rev++) {
      const slot = (rev % cap) * 3;
      const px = cx < mins[slot] ? mins[slot] : cx > maxs[slot] ? maxs[slot] : cx;
      const py = cy < mins[slot + 1] ? mins[slot + 1] : cy > maxs[slot + 1] ? maxs[slot + 1] : cy;
      const pz = cz < mins[slot + 2] ? mins[slot + 2] : cz > maxs[slot + 2] ? maxs[slot + 2] : cz;
      const dx = px - cx;
      const dy = py - cy;
      const dz = pz - cz;
      if (dx * dx + dy * dy + dz * dz <= rSq)
        return true;
    }

    return false;
  }

  /**
   * Populate `out` with all AABBs recorded after `since`. Returns `false` (leaving `out` empty)
   * when the ring overflowed and older changes were overwritten.
   */
  changesSince(since: number, out: CasterChangeBox[]): boolean {
    out.length = 0;
    if (this._revision - since > this.capacity)
      return false;

    const mins = this.mins;
    const maxs = this.maxs;
    const cap = this.capacity;
    for (let rev = since; rev < this._revision; rev++) {
      const slot = (rev % cap) * 3;
      out.push({
        minX: mins[slot],
        minY: mins[slot + 1],
        minZ: mins[slot + 2],
        maxX: maxs[slot],
        maxY: maxs[slot + 1],
        maxZ: maxs[slot + 2],
      });
    }
    return true;
  }

  /** Clear revision history. */
  clear(): void {
    this._revision = 0;
  }
}

/** Write an inward-facing plane through `(a, b, c)` facing `inside`, pushed outward by `margin`. */
function writePlane(
  out: Float64Array,
  offset: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
  ix: number, iy: number, iz: number,
  margin: number,
): void {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  let nx = aby * acz - abz * acy;
  let ny = abz * acx - abx * acz;
  let nz = abx * acy - aby * acx;
  const len = Math.hypot(nx, ny, nz) || 1;
  nx /= len;
  ny /= len;
  nz /= len;
  let d = -(nx * ax + ny * ay + nz * az);
  if (nx * ix + ny * iy + nz * iz + d < 0) {
    nx = -nx;
    ny = -ny;
    nz = -nz;
    d = -d;
  }
  out[offset] = nx;
  out[offset + 1] = ny;
  out[offset + 2] = nz;
  out[offset + 3] = d + margin;
}

/**
 * Swept light-space shadow receiver volume for a directional cascade (Borealis `ShadowReceivers.cs`).
 *
 * Represents the intersection of the camera frustum with the cascade's selection sphere (plus
 * the previous cascade's sphere when blending), widened by a texel margin (default 12 texels).
 * Any caster whose bounds swept along the light travel direction miss this volume cannot cast
 * a visible shadow through the cascade.
 */
export class ShadowReceivers {
  /** Four inward-facing frustum side planes (left, bottom, right, top), 4 doubles each (nx, ny, nz, d). */
  readonly planes = new Float64Array(16);
  /** Near frustum corners at the minimum receiver depth (4 * 3 doubles). */
  readonly nearCorners = new Float64Array(12);
  /** Far frustum corners at the maximum receiver depth (4 * 3 doubles). */
  readonly farCorners = new Float64Array(12);

  /** Unit light travel direction. */
  dirX = 0;
  dirY = 0;
  dirZ = -1;

  /** Primary selection sphere center and margin-widened radius. */
  sphere0X = 0;
  sphere0Y = 0;
  sphere0Z = 0;
  radius0 = 0;

  /** Previous cascade selection sphere center and margin-widened radius (same as sphere0 for cascade 0). */
  sphere1X = 0;
  sphere1Y = 0;
  sphere1Z = 0;
  radius1 = 0;

  /** Margin applied to frustum planes and spheres (in world units). */
  margin = 0;

  /** When true, treat spheres as infinite cylinders along the light direction (extra suns). */
  cylinders = false;

  /**
   * Build (or update in-place) a {@link ShadowReceivers} volume for a directional cascade.
   * All coordinates (`view.position`, `sphere0`, `sphere1`) must be in the same space
   * (either world space or camera-relative with `view.position = (0, 0, 0)`).
   */
  static fromCamera(
    view: CascadeView,
    lightDirection: Direction,
    sphere0: Direction,
    radius0: number,
    sphere1: Direction,
    radius1: number,
    margin: number,
    cylinders = false,
    out: ShadowReceivers = new ShadowReceivers(),
  ): ShadowReceivers {
    const px = view.position.x, py = view.position.y, pz = view.position.z;
    const fx = view.forward.x, fy = view.forward.y, fz = view.forward.z;
    const lx = view.left.x, ly = view.left.y, lz = view.left.z;
    const ux = view.up.x, uy = view.up.y, uz = view.up.z;

    const zNear = Math.max(view.zNear, 1e-3);
    const rx = -lx, ry = -ly, rz = -lz; // right = -left

    // Depth span of the selection spheres along camera forward.
    const s0Depth = (sphere0.x - px) * fx + (sphere0.y - py) * fy + (sphere0.z - pz) * fz;
    const s1Depth = (sphere1.x - px) * fx + (sphere1.y - py) * fy + (sphere1.z - pz) * fz;
    let depth0 = Math.min(s0Depth - radius0, s1Depth - radius1) - margin;
    let depth1 = Math.max(s0Depth + radius0, s1Depth + radius1) + margin;
    depth0 = Math.max(depth0, zNear);
    if (cylinders) {
      depth0 = zNear;
      depth1 = 1e6;
    }
    depth1 = Math.max(depth1, depth0 + 1e-3);

    // Corner order matching Borealis: tl (-x, +y), bl (-x, -y), br (+x, -y), tr (+x, +y).
    const sxArr = [-1, -1, 1, 1];
    const syArr = [1, -1, -1, 1];
    const tanX = view.tanHalfX;
    const tanY = view.tanHalfY;

    const nearC = out.nearCorners;
    const farC = out.farCorners;
    let ix = 0, iy = 0, iz = 0;

    for (let i = 0; i < 4; i++) {
      const dx = fx + rx * (sxArr[i] * tanX) + ux * (syArr[i] * tanY);
      const dy = fy + ry * (sxArr[i] * tanX) + uy * (syArr[i] * tanY);
      const dz = fz + rz * (sxArr[i] * tanX) + uz * (syArr[i] * tanY);

      const n0x = px + dx * depth0, n0y = py + dy * depth0, n0z = pz + dz * depth0;
      const f0x = px + dx * depth1, f0y = py + dy * depth1, f0z = pz + dz * depth1;
      const o = i * 3;
      nearC[o] = n0x; nearC[o + 1] = n0y; nearC[o + 2] = n0z;
      farC[o] = f0x; farC[o + 1] = f0y; farC[o + 2] = f0z;
      ix += n0x + f0x;
      iy += n0y + f0y;
      iz += n0z + f0z;
    }

    ix *= 0.125;
    iy *= 0.125;
    iz *= 0.125;

    // Four side planes: left (0,1), bottom (1,2), right (2,3), top (3,0).
    const planes = out.planes;
    for (let side = 0; side < 4; side++) {
      const a = side * 3;
      const b = ((side + 1) % 4) * 3;
      writePlane(
        planes, side * 4,
        nearC[a], nearC[a + 1], nearC[a + 2],
        nearC[b], nearC[b + 1], nearC[b + 2],
        farC[a], farC[a + 1], farC[a + 2],
        ix, iy, iz,
        margin,
      );
    }

    const dLen = Math.hypot(lightDirection.x, lightDirection.y, lightDirection.z) || 1;
    out.dirX = lightDirection.x / dLen;
    out.dirY = lightDirection.y / dLen;
    out.dirZ = lightDirection.z / dLen;
    out.sphere0X = sphere0.x;
    out.sphere0Y = sphere0.y;
    out.sphere0Z = sphere0.z;
    out.radius0 = radius0 + margin;
    out.sphere1X = sphere1.x;
    out.sphere1Y = sphere1.y;
    out.sphere1Z = sphere1.z;
    out.radius1 = radius1 + margin;
    out.margin = margin;
    out.cylinders = cylinders;
    return out;
  }

  /** Whether an AABB (center + half-extents) swept along the light direction can shade any receiver. */
  mayShadow(cx: number, cy: number, cz: number, ex: number, ey: number, ez: number): boolean {
    const planes = this.planes;
    const dx = this.dirX, dy = this.dirY, dz = this.dirZ;

    for (let i = 0; i < 16; i += 4) {
      const nx = planes[i], ny = planes[i + 1], nz = planes[i + 2], d = planes[i + 3];
      // If light travels into the frustum across this plane, a caster outside it can still cast in.
      if (nx * dx + ny * dy + nz * dz > 0)
        continue;
      const reach = Math.abs(nx * ex) + Math.abs(ny * ey) + Math.abs(nz * ez);
      if (nx * cx + ny * cy + nz * cz + d + reach < 0)
        return false;
    }

    return (
      this.reachesBox(this.sphere0X, this.sphere0Y, this.sphere0Z, this.radius0, cx, cy, cz, ex, ey, ez)
      || this.reachesBox(this.sphere1X, this.sphere1Y, this.sphere1Z, this.radius1, cx, cy, cz, ex, ey, ez)
    );
  }

  /** Whether a bounding sphere swept along the light direction can shade any receiver. */
  mayShadowSphere(cx: number, cy: number, cz: number, radius: number): boolean {
    const planes = this.planes;
    const dx = this.dirX, dy = this.dirY, dz = this.dirZ;

    for (let i = 0; i < 16; i += 4) {
      const nx = planes[i], ny = planes[i + 1], nz = planes[i + 2], d = planes[i + 3];
      if (nx * dx + ny * dy + nz * dz > 0)
        continue;
      if (nx * cx + ny * cy + nz * cz + d + radius < 0)
        return false;
    }

    return (
      this.reachesSphere(this.sphere0X, this.sphere0Y, this.sphere0Z, this.radius0, cx, cy, cz, radius)
      || this.reachesSphere(this.sphere1X, this.sphere1Y, this.sphere1Z, this.radius1, cx, cy, cz, radius)
    );
  }

  /**
   * Compute the clip-space rectangle `[x0, x1, y0, y1]` inside `[-1, 1]` of an orthographic
   * cascade view outside which no caster's shadow can reach a receiver.
   * Returns `true` when the rectangle is strictly tighter than the full `[-1, 1]` view.
   */
  clipRect(worldToProjection: ArrayLike<number>, width: number, out: Float32Array | number[]): boolean {
    let x0 = Infinity, y0 = Infinity;
    let x1 = -Infinity, y1 = -Infinity;

    const bound = (px: number, py: number, pz: number) => {
      const cx = worldToProjection[0] * px + worldToProjection[4] * py + worldToProjection[8] * pz + worldToProjection[12];
      const cy = worldToProjection[1] * px + worldToProjection[5] * py + worldToProjection[9] * pz + worldToProjection[13];
      const cw = worldToProjection[3] * px + worldToProjection[7] * py + worldToProjection[11] * pz + worldToProjection[15];
      const invW = cw !== 0 ? 1 / cw : 0;
      const x = cx * invW;
      const y = cy * invW;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    };

    const nearC = this.nearCorners;
    const farC = this.farCorners;
    for (let i = 0; i < 12; i += 3) {
      bound(nearC[i], nearC[i + 1], nearC[i + 2]);
      bound(farC[i], farC[i + 1], farC[i + 2]);
    }

    const scale = 2 / Math.max(width, 1);
    const project = (px: number, py: number, pz: number): [number, number] => {
      const cx = worldToProjection[0] * px + worldToProjection[4] * py + worldToProjection[8] * pz + worldToProjection[12];
      const cy = worldToProjection[1] * px + worldToProjection[5] * py + worldToProjection[9] * pz + worldToProjection[13];
      const cw = worldToProjection[3] * px + worldToProjection[7] * py + worldToProjection[11] * pz + worldToProjection[15];
      const invW = cw !== 0 ? 1 / cw : 0;
      return [cx * invW, cy * invW];
    };

    const [s0x, s0y] = project(this.sphere0X, this.sphere0Y, this.sphere0Z);
    const [s1x, s1y] = project(this.sphere1X, this.sphere1Y, this.sphere1Z);
    const r0 = this.radius0 * scale;
    const r1 = this.radius1 * scale;
    const m = this.margin * scale;

    x0 = Math.max(x0 - m, Math.min(s0x - r0, s1x - r1));
    x1 = Math.min(x1 + m, Math.max(s0x + r0, s1x + r1));
    y0 = Math.max(y0 - m, Math.min(s0y - r0, s1y - r1));
    y1 = Math.min(y1 + m, Math.max(s0y + r0, s1y + r1));

    if (!Number.isFinite(x0) || !Number.isFinite(x1) || !Number.isFinite(y0) || !Number.isFinite(y1)) {
      out[0] = -1; out[1] = 1; out[2] = -1; out[3] = 1;
      return false;
    }

    x0 = clampNumber(x0, -1, 1);
    x1 = clampNumber(x1, x0, 1);
    y0 = clampNumber(y0, -1, 1);
    y1 = clampNumber(y1, y0, 1);
    out[0] = x0;
    out[1] = x1;
    out[2] = y0;
    out[3] = y1;
    return x0 > -1 || x1 < 1 || y0 > -1 || y1 < 1;
  }

  private reachesBox(
    sx: number, sy: number, sz: number, sr: number,
    cx: number, cy: number, cz: number,
    ex: number, ey: number, ez: number,
  ): boolean {
    const dx = this.dirX, dy = this.dirY, dz = this.dirZ;
    const tx = sx - cx, ty = sy - cy, tz = sz - cz;
    const along = tx * dx + ty * dy + tz * dz;
    const alongReach = Math.abs(dx * ex) + Math.abs(dy * ey) + Math.abs(dz * ez);
    if (!this.cylinders && along + alongReach < -sr)
      return false;

    const ax = tx - dx * along;
    const ay = ty - dy * along;
    const az = tz - dz * along;
    const reach = sr + Math.hypot(ex, ey, ez);
    return ax * ax + ay * ay + az * az <= reach * reach;
  }

  private reachesSphere(
    sx: number, sy: number, sz: number, sr: number,
    cx: number, cy: number, cz: number,
    radius: number,
  ): boolean {
    const dx = this.dirX, dy = this.dirY, dz = this.dirZ;
    const tx = sx - cx, ty = sy - cy, tz = sz - cz;
    const along = tx * dx + ty * dy + tz * dz;
    if (!this.cylinders && along + radius < -sr)
      return false;

    const ax = tx - dx * along;
    const ay = ty - dy * along;
    const az = tz - dz * along;
    const reach = sr + radius;
    return ax * ax + ay * ay + az * az <= reach * reach;
  }
}

/**
 * Borealis `CullGroup` for a single caster against a point light's 6 cube faces:
 * tests the caster sphere against the light's bounding sphere once, then computes a
 * 6-bit mask of intersected cube faces (bit `f` = face `f`, 0..5).
 */
export function cullPointLightGroup(
  lightX: number,
  lightY: number,
  lightZ: number,
  lightRadius: number,
  facePlanes: readonly Float64Array[],
  cx: number,
  cy: number,
  cz: number,
  radius: number,
): number {
  const dx = cx - lightX;
  const dy = cy - lightY;
  const dz = cz - lightZ;
  const maxDist = lightRadius + radius;
  if (dx * dx + dy * dy + dz * dz > maxDist * maxDist)
    return 0;

  let mask = 0;
  const count = Math.min(facePlanes.length, 6);
  for (let f = 0; f < count; f++) {
    if (sphereInPlanes(facePlanes[f], cx, cy, cz, radius))
      mask |= 1 << f;
  }
  return mask;
}

/** Minimal bounding-sphere caster interface for {@link cullPointLightCasters}. */
export interface ShadowCasterSphere {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly radius: number;
}

/**
 * Cull a batch of shadow casters against a point light's 6 cube faces in one pass
 * instead of 6 separate full-caster loops (Borealis `RenderSystem.Culling.CullGroup`).
 * Appends caster indices (from `casterIndices`) into `outPerFace[0..5]` and returns
 * a 6-bit mask of faces that received at least one caster.
 */
export function cullPointLightCasters(
  lightX: number,
  lightY: number,
  lightZ: number,
  lightRadius: number,
  facePlanes: readonly Float64Array[],
  casterIndices: readonly number[],
  items: readonly ShadowCasterSphere[],
  outPerFace: readonly number[][],
  resolution = 0,
  minTexels = DEFAULT_MIN_SHADOW_CASTER_TEXELS,
): number {
  for (let f = 0; f < 6; f++)
    outPerFace[f].length = 0;

  const doTexelCull = resolution > 0 && minTexels > 0;
  // Cube faces have 90 degree FOV (tanHalfFov = 1), so texelSize = 2 * dist / resolution.
  const texelFactor = doTexelCull ? (minTexels * 2) / resolution : 0;
  const texelFactorSq = texelFactor * texelFactor;

  let activeFaces = 0;
  for (let k = 0; k < casterIndices.length; k++) {
    const idx = casterIndices[k];
    const item = items[idx];
    const r = item.radius;
    const dx = item.cx - lightX;
    const dy = item.cy - lightY;
    const dz = item.cz - lightZ;
    const distSq = dx * dx + dy * dy + dz * dz;
    const maxDist = lightRadius + r;
    if (distSq > maxDist * maxDist)
      continue;

    if (doTexelCull && distSq > r * r && r * r < texelFactorSq * distSq)
      continue;

    for (let f = 0; f < 6; f++) {
      if (sphereInPlanes(facePlanes[f], item.cx, item.cy, item.cz, r)) {
        outPerFace[f].push(idx);
        activeFaces |= 1 << f;
      }
    }
  }

  return activeFaces;
}

/**
 * Texel-size caster culling for orthographic directional cascades:
 * returns `true` when the caster should be culled (`radius < minTexels * cascadeTexelSize`).
 */
export function cullByCascadeTexelSize(
  radius: number,
  cascadeTexelSize: number,
  minTexels = DEFAULT_MIN_SHADOW_CASTER_TEXELS,
): boolean {
  if (minTexels <= 0 || cascadeTexelSize <= 0)
    return false;
  return radius < minTexels * cascadeTexelSize;
}

/**
 * Squared-distance texel-size caster culling for perspective local shadows (zero `sqrt`).
 * Returns `true` when the caster's projected radius is smaller than `minTexels` texels.
 */
export function cullByLocalTexelSize(
  distSq: number,
  radius: number,
  tanHalfFov: number,
  resolution: number,
  minTexels = DEFAULT_MIN_SHADOW_CASTER_TEXELS,
): boolean {
  if (minTexels <= 0 || resolution <= 0 || tanHalfFov <= 0)
    return false;
  const rSq = radius * radius;
  if (distSq <= rSq)
    return false;
  const k = (minTexels * 2 * tanHalfFov) / resolution;
  return rSq < k * k * distSq;
}
