import { beforeAll, describe, expect, it } from "vitest";
import { Language } from "./language.ts";
import { ResourceLibrary, type AssetProvider } from "../resources/resource-library.ts";

/** A provider serving a manifest and two languages' phrase files from memory. */
const files: Record<string, string> = {
  "manifest.json": JSON.stringify({ assets: ["localization/en/ui.json", "localization/de/ui.json"] }),
  "localization/en/ui.json": JSON.stringify({ greeting: "Hello", only_en: "English only", named: "Hi {Name}" }),
  "localization/de/ui.json": JSON.stringify({ greeting: "Hallo", named: "Hallo {Name}" }),
};

const provider: AssetProvider = {
  async readText(path) {
    const text = files[path];
    if (text === undefined)
      throw new Error(`missing ${path}`);
    return text;
  },
  async readBinary() {
    throw new Error("not used");
  },
};

beforeAll(async () => {
  ResourceLibrary.setProvider(provider);
  await Language.load("en");
});

describe("Language.preload and Language.using", () => {
  it("resolves phrases in a preloaded language inside using, with the English fallback", async () => {
    await Language.preload(["de"]);
    expect(Language.isPreloaded("de")).toBe(true);
    const inGerman = Language.using("de", () => [Language.getPhrase("greeting"), Language.getPhrase("only_en"), Language.getPhrase("named", { Name: "Ada" }), Language.code]);
    expect(inGerman).toEqual(["Hallo", "English only", "Hallo Ada", "de"]);
  });

  it("restores the active language afterwards, also when the function throws, without notifying listeners", async () => {
    await Language.preload(["de"]);
    let notified = 0;
    const unsubscribe = Language.onChanged(() => notified++);
    expect(() => Language.using("de", () => {
      throw new Error("boom");
    })).toThrow("boom");
    expect(Language.code).toBe("en");
    expect(Language.getPhrase("greeting")).toBe("Hello");
    Language.using("de", () => Language.getPhrase("greeting"));
    expect(notified).toBe(0);
    unsubscribe();
  });

  it("refuses a language that was not preloaded", () => {
    Language.releasePreloaded();
    expect(() => Language.using("de", () => 1)).toThrow(/not preloaded/);
  });
});
