import { describe, expect, it } from "vitest";
import { property, register } from "./type-library.ts";
import { ProjectSettings, projectSettings, type SettingsValidationContext } from "./project-settings.ts";
import { PhysicsSettings, RenderingSettings } from "./engine-settings.ts";

/** Test group with one of each storage class. */
@projectSettings("Test Service", { file: "ProjectSettings/test-service.json", category: "Tests", order: 5, tests: [{ label: "Ping", url: "https://example.test/{endpoint}" }] })
@register("Tests.ServiceSettings")
class ServiceSettings {
  /** Public endpoint. */
  @property({ serializedName: "Endpoint", pattern: /^[a-z]+$/, patternMessage: "lowercase letters", env: { api: "SERVICE_ENDPOINT", "api:local": "SERVICE_ENDPOINT_LOCAL" } })
  endpoint = "prod";

  /** A credential. */
  @property({ serializedName: "ApiKey", secret: true, env: { api: ["SERVICE_KEY", "OTHER_KEY"] }, badges: [{ pattern: /^live_/, label: "Live", tone: "danger" }], generate: { bytes: 32, encoding: "hex" } })
  apiKey = "never-a-real-default";

  /** Nested key. */
  @property({ serializedName: "Limits.Max", kind: "int" })
  max = 10;

  /** Display only. */
  @property({ readOnly: true, noSerialize: true })
  note = "fixed";

  /** Flags an empty endpoint. */
  static validate(context: SettingsValidationContext): Array<{ level: "warning"; message: string }> {
    return context.secrets.apiKey?.set ? [] : [{ level: "warning", message: "No key" }];
  }
}

describe("ProjectSettings", () => {
  it("describes a declared group as JSON with secrets, env mappings and patterns", () => {
    const schema = ProjectSettings.describe();
    const group = schema.groups.find((g) => g.type === "Tests.ServiceSettings")!;
    expect(group.title).toBe("Test Service");
    expect(group.file).toBe("ProjectSettings/test-service.json");
    expect(group.tests[0].url).toBe("https://example.test/{endpoint}");

    const key = group.fields.find((f) => f.name === "apiKey")!;
    expect(key.secret).toBe(true);
    expect(key.default).toBe("");
    expect(JSON.stringify(schema)).not.toContain("never-a-real-default");
    expect(key.env).toEqual({ api: ["SERVICE_KEY", "OTHER_KEY"] });
    expect(key.generate).toEqual({ bytes: 32, encoding: "hex" });

    const endpoint = group.fields.find((f) => f.name === "endpoint")!;
    expect(endpoint).toMatchObject({ kind: "string", default: "prod", secret: false, pattern: { source: "^[a-z]+$" }, env: { api: ["SERVICE_ENDPOINT"], "api:local": ["SERVICE_ENDPOINT_LOCAL"] } });
    expect(group.fields.find((f) => f.name === "note")).toMatchObject({ readOnly: true, transient: true });
  });

  it("lists engine groups first and declares the engine's export targets", () => {
    const schema = ProjectSettings.describe();
    expect(schema.groups[0].category).toBe("Engine");
    expect(schema.groups.map((g) => g.type)).toEqual(expect.arrayContaining(["Engine.ProjectInfoSettings", "Engine.PhysicsSettings", "Engine.RenderingSettings", "Engine.DedicatedServerSettings"]));
    const server = schema.groups.find((g) => g.type === "Engine.DedicatedServerSettings")!;
    expect(server.fields.flatMap((f) => f.env.server ?? [])).toEqual(expect.arrayContaining(["VAST_PORT", "VAST_ICE_PORT_RANGE", "VAST_PUBLIC_IP", "VAST_ALLOWED_ORIGINS"]));
    expect(schema.targets.find((t) => t.id === "client")?.secrets).toBe(false);
    expect(schema.targets.find((t) => t.id === "server")?.fileName).toBe("server.env");
  });

  it("reads stored JSON, nested keys included, and never fills a secret from a file", () => {
    const settings = ProjectSettings.fromJson(ServiceSettings, { Endpoint: "staging", ApiKey: "leaked", Limits: { Max: 3 } });
    expect(settings.endpoint).toBe("staging");
    expect(settings.max).toBe(3);
    expect(settings.apiKey).toBe("never-a-real-default");
  });

  it("validates patterns and runs the class's own rules", () => {
    const group = ProjectSettings.describe().groups.find((g) => g.type === "Tests.ServiceSettings")!;
    const issues = ProjectSettings.validate(group, { values: { endpoint: "Bad Value" }, secrets: { apiKey: { set: false, masked: "" } }, group: () => null });
    expect(issues.map((i) => i.message)).toEqual(["Endpoint: lowercase letters", "No key"]);
    expect(ProjectSettings.badgeFor(group.fields.find((f) => f.name === "apiKey")!, "live_123")?.label).toBe("Live");
  });

  it("keeps engine defaults when no settings file is loaded", () => {
    expect(ProjectSettings.get(PhysicsSettings).subSteps).toBe(1);
    expect(ProjectSettings.get(RenderingSettings).msaaSamples).toBe(4);
    expect(ProjectSettings.assetPath(PhysicsSettings)).toBe("config/physics.json");
  });

  it("replaces a group re-registered by hotload instead of listing it twice", () => {
    @projectSettings("Test Service", { file: "ProjectSettings/test-service.json", category: "Tests" })
    @register("Tests.ServiceSettings")
    class ServiceSettingsReloaded {
      /** Changed default. */
      @property({ serializedName: "Endpoint" })
      endpoint = "reloaded";
    }

    const groups = ProjectSettings.describe().groups.filter((g) => g.type === "Tests.ServiceSettings");
    expect(groups).toHaveLength(1);
    expect(groups[0].fields.map((f) => f.default)).toEqual(["reloaded"]);
    expect(ProjectSettings.declaration("Tests.ServiceSettings")?.ctor).toBe(ServiceSettingsReloaded);
  });
});
