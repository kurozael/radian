import { describe, expect, it } from "vitest";
import { defaultAssetWorkerCount, detectMobileProfile } from "./device-profile.ts";

describe("device-profile", () => {
  it("detects iPhone, iPadOS (MacIntel + touch), Android mobile, and desktop cleanly", () => {
    expect(detectMobileProfile({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15" })).toEqual({
      isMobile: true,
      isIOS: true,
    });

    expect(detectMobileProfile({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel", maxTouchPoints: 5 })).toEqual({
      isMobile: true,
      isIOS: true,
    });

    expect(detectMobileProfile({ userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36" })).toEqual({
      isMobile: true,
      isIOS: false,
    });

    expect(detectMobileProfile({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/134.0.0.0", platform: "Win32", maxTouchPoints: 0 })).toEqual({
      isMobile: false,
      isIOS: false,
    });
  });

  it("caps AssetWorker pool to 1 on iOS, 2 on Android mobile, and up to 4 on desktop", () => {
    expect(defaultAssetWorkerCount({ userAgent: "iPhone", hardwareConcurrency: 6 })).toBe(1);
    expect(defaultAssetWorkerCount({ userAgent: "Macintosh", platform: "MacIntel", maxTouchPoints: 5, hardwareConcurrency: 8 })).toBe(1);
    expect(defaultAssetWorkerCount({ userAgent: "Android Mobile", hardwareConcurrency: 8 })).toBe(2);
    expect(defaultAssetWorkerCount({ userAgent: "Windows NT 10.0", hardwareConcurrency: 16 })).toBe(4);
  });
});
