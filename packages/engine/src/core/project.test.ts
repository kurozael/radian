import { describe, expect, it } from "vitest";
import { ProjectConfig } from "../index.ts";

describe("ProjectConfig", () => {
  it("reads engine-style project files with defaults", () => {
    const project = ProjectConfig.parse({ Title: "Space Game", Code: { Shared: "code/index.ts" }, Metadata: { TickRate: 30, LaunchMode: "DedicatedServerOnly" } });

    expect(project.title).toBe("Space Game");
    expect(project.ident).toBe("space-game");
    expect(project.org).toBe("local");
    expect(project.fullIdent).toBe("local.space-game");
    expect(project.assets).toBe("assets");
    expect(project.codeEntry("shared")).toBe("code/index.ts");
    expect(project.codeEntry("client")).toBeNull();
    expect(project.tickRate).toBe(30);
    expect(project.maxPlayers).toBe(64);
    expect(project.startupScene).toBeNull();
    expect(project.isDedicatedServerOnly).toBe(true);
  });

  it("keeps unknown keys and rejects invalid files", () => {
    const project = ProjectConfig.parse({ Title: "Kept", Mounts: ["x"], Metadata: { Custom: 3 } });
    expect(project.toJson().Mounts).toEqual(["x"]);
    expect(project.toJson().Schema).toBe(1);
    expect(project.meta("Custom", 0)).toBe(3);
    expect(project.meta("Custom", "text")).toBe("text");

    expect(() => ProjectConfig.parse(null)).toThrow();
    expect(() => ProjectConfig.parse({ Title: "" })).toThrow();
    expect(() => ProjectConfig.parse({ Title: "Bad", Ident: "Not Valid" })).toThrow();
  });
});
