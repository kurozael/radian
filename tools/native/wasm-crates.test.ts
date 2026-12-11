import { describe, expect, it } from "vitest";
import { relative } from "node:path";
import { REPO_ROOT, crateSourceHash, findWasmCrates, recordedSourceHash } from "./wasm-crates.ts";

describe("native kernel modules", () => {
  const crates = findWasmCrates();

  it("finds the kernel crates", () => {
    expect(crates.map((crate) => crate.name)).toContain("radian-aoi");
  });

  for (const crate of crates) {
    it(`${crate.name}'s committed module was built from its current sources`, () => {
      const module = relative(REPO_ROOT, crate.modulePath).replaceAll("\\", "/");
      expect(recordedSourceHash(crate.modulePath), `${module} is stale: run \`npm run build:wasm\` and commit it`).toBe(crateSourceHash(crate));
    });
  }
});
