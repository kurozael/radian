import { describe, expect, it } from "vitest";
import { Material } from "../resources/assets.ts";
import { materialStateKey, resolveMaterialTexturePath } from "./material-values.ts";
import { ShaderRegistry, isTranslucent, testsPrepassDepth, wantsDepthPrepass, type ShaderDefinition } from "./shader-registry.ts";

/** A minimal definition under a test-only path. */
function definition(name: string, source: string, extra: Partial<ShaderDefinition> = {}): ShaderDefinition {
  return { name, params: [], textures: [], attributes: [], source, ...extra };
}

describe("ShaderRegistry hotload", () => {
  it("replaces a shader registered again under the same path, case-insensitively", () => {
    const first = ShaderRegistry.register(definition("tests/Replace.shader", "// one"));
    const version = ShaderRegistry.version;
    const second = ShaderRegistry.register(definition("tests/replace.shader", "// two"));

    expect(second).not.toBe(first);
    expect(ShaderRegistry.resolve("TESTS/replace.shader")).toBe(second);
    expect(ShaderRegistry.version).toBe(version + 1);
  });

  it("keeps the compiled shader when an identical definition registers again", () => {
    const first = ShaderRegistry.register(definition("tests/same.shader", "// same"));
    const version = ShaderRegistry.version;

    expect(ShaderRegistry.register(definition("tests/same.shader", "// same"))).toBe(first);
    expect(ShaderRegistry.version).toBe(version);
  });
});

describe("ShaderRegistry combos", () => {
  const combos: ShaderDefinition["combos"] = [
    { feature: "F_TRANSLUCENT", apply: { blend: "translucent" } },
    { feature: "F_RENDER_BACKFACES", apply: { cullMode: "none" } },
  ];

  it("compiles a variant per enabled combo set with its render state and S_ constants", () => {
    const base = ShaderRegistry.register(definition("tests/combo.shader", "// combo", { combos }));
    expect(ShaderRegistry.resolve("tests/combo.shader", {})).toBe(base);
    expect(ShaderRegistry.resolve("tests/combo.shader", { F_TRANSLUCENT: 0 })).toBe(base);
    expect(base.code).toContain("const S_TRANSLUCENT: bool = false;");

    const both = ShaderRegistry.resolve("tests/combo.shader", { F_TRANSLUCENT: 1, F_RENDER_BACKFACES: true });
    expect(both.definition.name).toBe("tests/combo.shader#S_TRANSLUCENT+S_RENDER_BACKFACES");
    expect(isTranslucent(both.definition)).toBe(true);
    expect(both.definition.cullMode).toBe("none");
    expect(both.code).toContain("const S_TRANSLUCENT: bool = true;");
    expect(both.code).toContain("const S_RENDER_BACKFACES: bool = true;");
    expect(ShaderRegistry.resolve("tests/combo.shader", { F_TRANSLUCENT: 1, F_RENDER_BACKFACES: 1 })).toBe(both);
  });

  it("drops a shader's variants when it is replaced", () => {
    ShaderRegistry.register(definition("tests/combo-replace.shader", "// a", { combos }));
    const before = ShaderRegistry.resolve("tests/combo-replace.shader", { F_TRANSLUCENT: 1 });
    ShaderRegistry.register(definition("tests/combo-replace.shader", "// b", { combos }));
    const after = ShaderRegistry.resolve("tests/combo-replace.shader", { F_TRANSLUCENT: 1 });

    expect(after).not.toBe(before);
    expect(after.code).toContain("// b");
  });

  it("declares instanceIds binding and indirection in mesh shaders but not sky shaders", () => {
    const mesh = ShaderRegistry.register(definition("tests/mesh-ids.shader", "@fragment fn fs(in: VertexOut) -> @location(0) vec4f { return vec4f(1.0); }"));
    expect(mesh.code).toContain("@group(0) @binding(2) var<storage, read> instanceIds: array<u32>;");
    expect(mesh.code).toContain("let slot = instanceIds[ii];");
    expect(mesh.code).toContain("out.instance = slot;");

    const sky = ShaderRegistry.register(definition("tests/sky-no-ids.shader", "@fragment fn fs(in: SkyVertexOut) -> @location(0) vec4f { return vec4f(0.0); }", { kind: "sky" }));
    expect(sky.code).not.toContain("instanceIds");
  });

  it("marks both vs and vsDepth clip-space outputs @invariant to prevent depth-prepass z-fighting", () => {
    const mesh = ShaderRegistry.register(definition("tests/invariant-depth.shader", "@fragment fn fs(in: VertexOut) -> @location(0) vec4f { return vec4f(1.0); }"));
    expect(mesh.code).toContain("@invariant @builtin(position) position: vec4f,");
    expect(mesh.code).toContain("fn vsDepth(@location(0) position: vec3f, @builtin(instance_index) ii: u32) -> @invariant @builtin(position) vec4f");
  });

  it("preserves mrtFragment flag on ShaderDefinition", () => {
    const mrt = ShaderRegistry.register(definition("tests/mrt.shader", "// mrt", { mrtFragment: true }));
    expect(mrt.definition.mrtFragment).toBe(true);
  });

  it("keeps materialStateKey stable across numeric param edits and changes on texture or combo edits", () => {
    const def = definition("tests/state-key.shader", "// state", {
      params: [{ name: "g_flRoughness", default: 0.5 }],
      textures: [{ name: "TextureColor", colorSpace: "srgb", fallback: "white", aliases: ["Albedo"] }],
    });
    const mat = Material.create("state-key-mat", "tests/state-key.shader");
    mat.params.g_flRoughness = 0.25;
    mat.textures.TextureColor = "textures/hull_a.png";
    const k1 = materialStateKey(def, mat);

    mat.set("g_flRoughness", 0.9);
    expect(materialStateKey(def, mat)).toBe(k1);

    mat.textures.TextureColor = "textures/hull_b.png";
    expect(materialStateKey(def, mat)).not.toBe(k1);
    expect(resolveMaterialTexturePath(def.textures[0], mat)).toBe("textures/hull_b.png");
  });
});

describe("opaque MRT depth writes", () => {
  it("leaves depth to the prepass for opaque depth-writing shaders, discarding or not", () => {
    const opaque = definition("tests/opaque.shader", "// opaque");
    expect(wantsDepthPrepass(opaque)).toBe(true);
    expect(testsPrepassDepth(opaque)).toBe(true);
  });

  it("keeps writing depth where the prepass does not reproduce it", () => {
    // Alpha to coverage: the prepass's discard does not give the same sample coverage.
    expect(testsPrepassDepth(definition("tests/cutout.shader", "// cutout", { blend: "alphatest" }))).toBe(false);
    // Not in the prepass at all.
    expect(testsPrepassDepth(definition("tests/glass.shader", "// glass", { blend: "translucent" }))).toBe(false);
    expect(testsPrepassDepth(definition("tests/overlay.shader", "// overlay", { depthTest: false }))).toBe(false);
    expect(wantsDepthPrepass(definition("tests/nodepth.shader", "// no depth", { depthWrite: false }))).toBe(false);
    expect(testsPrepassDepth(definition("tests/nodepth.shader", "// no depth", { depthWrite: false }))).toBe(false);
  });
});
