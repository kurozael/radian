import { Game } from "@radianengine/engine";
import "../index.ts";
import { registerDemoShaders } from "./demo-shader.ts";
import { registerDemoEditorAddon } from "./demo-addon.ts";

registerDemoShaders();

if (Game.isEditor)
  registerDemoEditorAddon();
