import { describe, expect, it } from "vitest";
import "../components/rendering.ts";
import { deserializeObject, serializeComponent } from "./serializer.ts";

/** the engine's SceneInformation as saved in games/vast/assets/scenes/minimal.scene. */
const SAVED = {
  __type: "Sandbox.SceneInformation",
  __guid: "36c7aa09-36f1-47ed-82bb-81bdb76dae81",
  __enabled: true,
  Flags: 0,
  Author: null,
  Changes: "",
  Description: "",
  Group: null,
  OnComponentDestroy: null,
  OnComponentDisabled: null,
  OnComponentEnabled: null,
  OnComponentFixedUpdate: null,
  OnComponentStart: null,
  OnComponentUpdate: null,
  SceneTags: "",
  Title: "minimal",
  Version: null,
};

describe("engine component fields", () => {
  it("knows every SceneInformation field and the Action Graph hooks, and re-saves them exactly", () => {
    const go = deserializeObject({ __guid: "00000000-0000-0000-0000-000000000001", Name: "Scene", Components: [SAVED], Children: [] } as never, null);
    const component = go.components[0];
    expect(component.extraJson).toBeUndefined();
    expect(component.actionHooks).toEqual({ OnComponentDestroy: null, OnComponentDisabled: null, OnComponentEnabled: null, OnComponentFixedUpdate: null, OnComponentStart: null, OnComponentUpdate: null });
    expect(JSON.stringify(serializeComponent(component))).toBe(JSON.stringify(SAVED));
  });

  it("keeps an attached Action Graph as written, though it never runs", () => {
    const graph = { __version: 9, Nodes: { 0: { Type: "input" } } };
    const go = deserializeObject({ __guid: "00000000-0000-0000-0000-000000000002", Name: "Scene", Components: [{ ...SAVED, OnComponentStart: graph }], Children: [] } as never, null);
    expect(serializeComponent(go.components[0]).OnComponentStart).toEqual(graph);
  });
});
