import { afterEach, describe, expect, it } from "vitest";
import { Language, Physics, RealTime, ResourceLibrary, Sound, SoundHandle, type AssetProvider } from "@radianengine/engine/client";
import { editor } from "./editor.ts";
import type { EditorDocument } from "./document.ts";

/** Save and restore global ResourceLibrary, Sound, and editor state around each test. */
const originalProvider = ResourceLibrary.provider;
const originalManifest = ResourceLibrary.manifest;
const originalBackend = Sound.backend;

afterEach(() => {
  SoundHandle._shutdown();
  Sound.backend = originalBackend;
  ResourceLibrary.manifest = originalManifest;
  if (originalProvider)
    ResourceLibrary.setProvider(originalProvider);
  else
    ResourceLibrary.provider = null;
  editor.playing.value = null;
  editor.active.value = null;
  editor.documents.value = [];
  editor.tree.value = [];
  (editor as unknown as { playDataReady: Promise<void> | null }).playDataReady = null;
});

describe("editor play mode localization and audio cleanup", () => {
  it("loads localization files from both manifest.json and the live asset tree before play starts", async () => {
    const files: Record<string, string> = {
      "manifest.json": JSON.stringify({ assets: [{ path: "localization/en/common.json" }] }),
      "localization/en/common.json": JSON.stringify({ "ui.play": "Play Game" }),
      "localization/en/ui-extra.json": JSON.stringify({ "ui.extra": "Extra Label" }),
    };

    const provider: AssetProvider = {
      readText: async (path) => {
        const text = files[path];
        if (text === undefined)
          throw new Error(`Missing ${path}`);
        return text;
      },
      readBinary: async () => new ArrayBuffer(0),
    };

    ResourceLibrary.manifest = [];
    ResourceLibrary.setProvider(provider);
    Language.setPhrases("en", {});
    editor.tree.value = [
      {
        name: "localization",
        path: "localization",
        type: "dir",
        children: [
          {
            name: "en",
            path: "localization/en",
            type: "dir",
            children: [
              { name: "common.json", path: "localization/en/common.json", type: "file" },
              { name: "ui-extra.json", path: "localization/en/ui-extra.json", type: "file" },
            ],
          },
        ],
      },
    ];

    // Trigger the internal play-data loader directly (what init() and play() await).
    await (editor as unknown as { loadPlayData(): Promise<void> }).loadPlayData();

    expect(Language.getPhrase("#ui.play")).toBe("Play Game");
    expect(Language.getPhrase("#ui.extra")).toBe("Extra Label");
  });

  it("stops and disposes all active sounds (including 2D listenLocal loops and fading sounds) when stopPlay runs", () => {
    const released: SoundHandle[] = [];
    Sound.backend = {
      start: () => {},
      release: (handle) => released.push(handle),
      getTime: () => 0,
      setTime: () => {},
      preload: () => {},
      update: () => {
        for (const handle of SoundHandle._active)
          handle._preTick(RealTime.now);
        SoundHandle._compact();
      },
    };

    let disposed = false;
    const source = {
      title: "test.scene",
      selectIds: () => {},
    } as unknown as EditorDocument;
    const session = {
      playSource: source,
      selection: { value: [] },
      dispose: () => {
        disposed = true;
      },
    } as unknown as EditorDocument;

    editor.documents.value = [source];
    editor.playing.value = session;
    editor.active.value = session;

    // Simulate a 2D looping music track and a fading-out UI/ambient handle started in play mode.
    const music = new SoundHandle();
    music.listenLocal = true;
    const fading = new SoundHandle();
    fading.listenLocal = true;
    fading.stop(3);

    editor.stopPlay();

    expect(disposed).toBe(true);
    expect(music.isStopped).toBe(true);
    expect(fading.isStopped).toBe(true);
    expect(released).toContain(music);
    expect(released).toContain(fading);
    expect(SoundHandle._active).toHaveLength(0);
    // Keep Physics imported check referenced for strict unused-import linting.
    expect(typeof Physics.init).toBe("function");
  });
});
