import { render } from "preact";
import { Log, Physics, ResourceLibrary } from "@radianengine/engine";
import { App } from "./ui/App.tsx";
import { editor } from "./state/editor.ts";
import { EDITOR_BASE_URL, IS_WEB_SANDBOX, sandboxAssetUrl, sandboxReadBinary, sandboxReadText } from "./state/sandbox-api.ts";
import "./ui/editor.css";
// The project's fonts, so game UI previews in the editor use them.
import "virtual:vast-ui-fonts";

/** Assets are fetched from the sandbox virtual FS (when web-hosted) or from `<base>assets/` locally. */
ResourceLibrary.setProvider(
  IS_WEB_SANDBOX
    ? {
        readText: sandboxReadText,
        readBinary: sandboxReadBinary,
        url: sandboxAssetUrl,
      }
    : {
        readText: async (path) => {
          const response = await fetch(`${EDITOR_BASE_URL}assets/${path}`, { cache: "no-store" });
          if (!response.ok)
            throw new Error(`${response.status} ${path}`);

          return response.text();
        },
        readBinary: async (path) => {
          const response = await fetch(`${EDITOR_BASE_URL}assets/${path}`, { cache: "no-store" });
          if (!response.ok)
            throw new Error(`${response.status} ${path}`);

          return response.arrayBuffer();
        },
        url: (path) => `${EDITOR_BASE_URL}assets/${path}`,
      },
);

render(<App />, document.getElementById("app")!);

// Dev-only handle for inspecting editor state from the browser console.
if (import.meta.env.DEV)
  (window as unknown as { vastEditor: typeof editor }).vastEditor = editor;

// Box3D's WASM compiles in the background; play mode awaits it, and physics components enabled earlier wait for it.
Physics.init().catch((error) => Log.error("Physics failed to initialise", error));

editor.init().catch((error) => Log.error("Editor failed to start", error));
