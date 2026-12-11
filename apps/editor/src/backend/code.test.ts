import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectInfo } from "@radianengine/build";
import { codeRoot, createScript, entryFor, exportLine, projectNamespace, safeCodePath, scriptNames, scriptTemplate } from "./code.ts";

/** Temporary project folders made by {@link fakeProject}, removed after each test. */
const temps: string[] = [];

/** A project on disk with shared, client and server entries under `code/src`, like Vast. */
function fakeProject(): ProjectInfo {
  const dir = mkdtempSync(join(tmpdir(), "vast-editor-code-"));
  temps.push(dir);
  const src = join(dir, "code", "src");
  mkdirSync(join(src, "client"), { recursive: true });
  mkdirSync(join(src, "server"), { recursive: true });
  writeFileSync(join(src, "index.ts"), 'export { Lang } from "./lang.ts";\n');
  writeFileSync(join(src, "client", "index.ts"), "export {};");
  writeFileSync(join(src, "server", "index.ts"), "export {};\n");

  return {
    file: join(dir, "test.project.json"),
    directory: dir,
    json: { Title: "My Game" },
    title: "My Game",
    ident: "my-game",
    org: "local",
    assets: join(dir, "assets"),
    code: { shared: join(src, "index.ts"), client: join(src, "client", "index.ts"), server: join(src, "server", "index.ts") },
  };
}

afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("editor New Script", () => {
  it("derives class, file and title names from what was typed", () => {
    expect(scriptNames("spinning light")).toEqual({ className: "SpinningLight", fileName: "spinning-light.ts", title: "Spinning Light" });
    expect(scriptNames("rotate-to-target.ts")).toEqual({ className: "RotateToTarget", fileName: "rotate-to-target.ts", title: "Rotate To Target" });
    expect(scriptNames("HTTPServer").fileName).toBe("http-server.ts");
    expect(() => scriptNames("3d thing")).toThrow();
    expect(() => scriptNames("  ")).toThrow();
    expect(projectNamespace("My Game")).toBe("MyGame");
  });

  it("writes a registered component template", () => {
    const source = scriptTemplate(scriptNames("spinner"), "MyGame", "My Game");
    expect(source).toContain('@register("MyGame.Spinner"');
    expect(source).toContain("export class Spinner extends Component");
    expect(source).toContain('from "@radianengine/engine"');
  });

  it("finds the code folder and the entry that owns a file", () => {
    const project = fakeProject();
    const root = codeRoot(project)!;
    expect(root).toBe(join(project.directory, "code", "src"));
    expect(entryFor(project, join(root, "core", "a.ts"))?.kind).toBe("shared");
    expect(entryFor(project, join(root, "client", "ui", "b.ts"))?.kind).toBe("client");
    expect(exportLine(project.code.shared!, join(root, "core", "a.ts"), "A")).toBe('export { A } from "./core/a.ts";\n');
    expect(() => safeCodePath(root, "../outside.ts")).toThrow();
    expect(() => safeCodePath(root, "node_modules/x.ts")).toThrow();
  });

  it("creates the script and exports it from the owning entry", async () => {
    const project = fakeProject();
    const created = await createScript(project, "", "Spinner");
    expect(created).toMatchObject({ path: "spinner.ts", className: "Spinner", typeName: "MyGame.Spinner", entry: "shared", entryPath: "index.ts" });
    expect(readFileSync(project.code.shared!, "utf8")).toBe('export { Lang } from "./lang.ts";\nexport { Spinner } from "./spinner.ts";\n');

    const client = await createScript(project, "client/effects", "glow pulse");
    expect(client).toMatchObject({ path: "client/effects/glow-pulse.ts", entry: "client", entryPath: "client/index.ts" });
    expect(readFileSync(project.code.client!, "utf8")).toBe('export {};\nexport { GlowPulse } from "./effects/glow-pulse.ts";\n');

    writeFileSync(project.code.server!, "export {};\r\n");
    await createScript(project, "server", "Tick Counter");
    expect(readFileSync(project.code.server!, "utf8")).toBe('export {};\r\nexport { TickCounter } from "./tick-counter.ts";\r\n');

    await expect(createScript(project, "", "Spinner")).rejects.toThrow(/already exists/);
    await expect(createScript(project, "../..", "Escape")).rejects.toThrow(/escapes/);
  });
});
