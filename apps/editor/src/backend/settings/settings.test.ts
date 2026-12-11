import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectSettings, projectSettings, property, register, type SettingsSchema } from "@radianengine/engine";
import { checkSecretDestination } from "./destinations.ts";
import { diffEnvKeys, parseEnvKeys, quoteEnvValue } from "./env-file.ts";
import { maskSecret } from "./secrets.ts";
import { SettingsStore } from "./store.ts";

@register("Test.DemoServiceSettings")
@projectSettings("Demo Service", { description: "Synthetic settings group for store isolation tests." })
class DemoServiceSettings {
  @property({ title: "Endpoint URL", env: { server: "DEMO_ENDPOINT_URL" } })
  endpointUrl = "https://api.example.com";

  @property({ title: "API Secret", secret: true, env: { server: "DEMO_API_SECRET" } })
  apiSecret = "";
}
void DemoServiceSettings;

let schema: SettingsSchema;
let root: string;

function filesUnder(dir: string): Array<{ path: string; text: string }> {
  if (!existsSync(dir))
    return [];

  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => ({ path: join(e.parentPath, e.name), text: readFileSync(join(e.parentPath, e.name), "utf8") }));
}

function fakeProject() {
  const dir = mkdtempSync(join(root, "project-"));
  const projectDir = join(dir, "game");
  const assetsDir = join(projectDir, "assets");
  mkdirSync(assetsDir, { recursive: true });
  const projectFile = join(projectDir, "game.project.json");
  writeFileSync(projectFile, `${JSON.stringify({ Title: "Test Game", Org: "tests", Ident: "game", Metadata: { TickRate: 60, StartupScene: "scenes/a.scene" } }, null, 2)}\n`);
  const userDir = join(dir, "user", "projects", "tests.game");
  const store = new SettingsStore({ projectDir, projectFile, assetsDir, fullIdent: "tests.game", protectedRoots: [projectDir], userDir });
  return { projectDir, projectFile, assetsDir, userDir, store };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "radian-settings-"));
  schema = ProjectSettings.describe();
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("settings store", () => {
  let project: ReturnType<typeof fakeProject>;

  beforeEach(async () => {
    project = fakeProject();
    await project.store.setSchema(schema);
  });

  it("keeps secrets out of the project folder and masked in window state", async () => {
    const { store, projectDir, userDir } = project;
    const secretVal = "sk_test_SYNTHETIC_RADIAN_SECRET_001";
    await store.save({
      "Test.DemoServiceSettings": {
        values: { endpointUrl: "https://sandbox.example.com" },
        secrets: { apiSecret: secretVal },
      },
    });

    for (const file of filesUnder(projectDir))
      expect(file.text).not.toContain(secretVal);

    const state = await store.state();
    expect(JSON.stringify(state)).not.toContain(secretVal);
    expect(state.groups["Test.DemoServiceSettings"]?.values.endpointUrl).toBe("https://sandbox.example.com");
    expect(state.groups["Test.DemoServiceSettings"]?.secrets.apiSecret?.set).toBe(true);
    expect(filesUnder(userDir).length).toBeGreaterThan(0);
  });

  it("masks secrets and rejects secret exports inside protected project roots", () => {
    expect(maskSecret("sk_test_1234567890abcdef")).not.toContain("1234567890");
    expect(quoteEnvValue("hello world")).toBe("'hello world'");
    const parsed = parseEnvKeys("FOO=bar\n# comment\nBAZ=1\n");
    expect([...parsed.entries()]).toEqual([["FOO", "bar"], ["BAZ", "1"]]);
    const diff = diffEnvKeys("FOO=bar\nBAZ=1\n", [
      { name: "FOO", value: "bar", secret: false, source: "test", section: "Test" },
      { name: "QUX", value: "2", secret: false, source: "test", section: "Test" },
    ]);
    expect(diff).toEqual({ added: ["QUX"], removed: ["BAZ"], changed: [], unchanged: ["FOO"] });

    expect(() => checkSecretDestination(join(project.projectDir, ".env"), [project.projectDir])).toThrow(/inside/);
  });
});
