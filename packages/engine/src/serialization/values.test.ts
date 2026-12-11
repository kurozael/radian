import { describe, expect, it } from "vitest";
import { Model } from "../index.ts";
import { readValue } from "./values.ts";

/** Reads one value the way the serializer does and returns what it assigned. */
function read(json: unknown): unknown {
  let result: unknown = undefined;
  readValue(json, { kind: "resource", resource: "model" }, null, null, (value) => (result = value));
  return result;
}

describe("resource values", () => {
  it("read a plain path, as saved scene and prefab files store them", () => {
    const model = read("models/Ships/Mule.vmdl");
    expect(model).toBeInstanceOf(Model);
    expect((model as Model).path).toBe("models/ships/mule.model");
  });

  it("read the { Id, Path } object engine writes when serializing a scene at runtime", () => {
    const model = read({ Id: "537b8710-382d-4405-86c3-af701c611abd", Path: "models/Ships/Mule.vmdl" });
    expect(model).toBeInstanceOf(Model);
    expect((model as Model).path).toBe("models/ships/mule.model");
  });

  it("read null for an empty or malformed reference", () => {
    expect(read("")).toBeNull();
    expect(read({ Id: "x" })).toBeNull();
    expect(read(null)).toBeNull();
  });
});
