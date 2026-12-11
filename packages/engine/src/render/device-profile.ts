/** Lightweight browser platform flags used to size WebGPU render targets, texture budgets, and worker pools. */
export interface MobileDeviceProfile {
  /** True on mobile/tablet browsers (iOS, iPadOS, Android) with tighter unified RAM / Jetsam budgets. */
  readonly isMobile: boolean;
  /** True on iOS / iPadOS (WebKit WebContent process enforces strict ~1-1.5 GB Jetsam kill limits). */
  readonly isIOS: boolean;
}

/** Minimal navigator shape accepted by {@link detectMobileProfile} for deterministic unit testing. */
export interface NavigatorLike {
  readonly userAgent?: string;
  readonly platform?: string;
  readonly maxTouchPoints?: number;
  readonly hardwareConcurrency?: number;
}

/**
 * Detect whether the current runtime is a mobile or iOS/iPadOS browser.
 * Returns `{ isMobile: false, isIOS: false }` in Node/server/desktop environments.
 */
export function detectMobileProfile(nav?: NavigatorLike | null): MobileDeviceProfile {
  const source = nav ?? (typeof navigator !== "undefined" ? (navigator as NavigatorLike) : null);
  if (!source)
    return { isMobile: false, isIOS: false };

  const ua = source.userAgent ?? "";
  const platform = source.platform ?? "";
  const touchPoints = source.maxTouchPoints ?? 0;

  const isIOS = /iPhone|iPad|iPod/i.test(ua) || (platform === "MacIntel" && touchPoints > 1);
  const isMobile = isIOS || /Android|Mobile/i.test(ua);
  return { isMobile, isIOS };
}

/**
 * Choose how many parallel AssetWorker threads to spawn. Each worker instantiates its own Basis Universal and
 * meshoptimizer WASM heaps (~40-60 MB), so iOS caps at 1 worker and Android mobile at 2 to stay well under
 * browser tab memory limits while desktop keeps up to 4.
 */
export function defaultAssetWorkerCount(nav?: NavigatorLike | null): number {
  const profile = detectMobileProfile(nav);
  if (profile.isIOS)
    return 1;
  const source = nav ?? (typeof navigator !== "undefined" ? (navigator as NavigatorLike) : null);
  const cores = source?.hardwareConcurrency || 4;
  if (profile.isMobile)
    return Math.max(1, Math.min(2, cores - 2));
  return Math.max(1, Math.min(4, cores - 2));
}
