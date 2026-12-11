import { defineConfig, type Plugin } from "vite";
import { displayPath, projectAssets, projectFromEnvironment, vastDecorators, vastProject, vastUi } from "@radianengine/build";
import { createEditorApi } from "./src/backend/api.ts";
import { projectPaths } from "./src/backend/paths.ts";

/** The project this editor opens: `--project <dir|file>`, `VAST_PROJECT`, or examples/sandbox. */
const project = projectFromEnvironment();
const paths = projectPaths(project);
const isWebHosted = process.env.VITE_EDITOR_WEB === "1";
const base = process.env.VITE_EDITOR_BASE || "/";
const outDir = process.env.VITE_EDITOR_OUT_DIR || (isWebHosted ? "dist-web" : "dist");

console.log(
  isWebHosted
    ? `[editor] building standalone web editor (local-disk mode, base=${base})`
    : `[editor] project ${project.title} (${displayPath(project.file)})`,
);

/** Sets a clean generic document title for the hosted web editor (no bundled demo project). */
function webHostedTitle(): Plugin {
  return {
    name: "radian:web-hosted-title",
    transformIndexHtml(html) {
      return isWebHosted ? html.replace(/<title>.*?<\/title>/, "<title>Radian Editor</title>") : html;
    },
  };
}

/** Mounts the editor API (files, builds, the local dedicated server) into the dev server. */
function editorBackend(): Plugin {
  return {
    name: "vast:editor-backend",
    configureServer(server) {
      const api = createEditorApi(paths);
      server.middlewares.use((req, res, next) => void api(req, res, next));
    },
  };
}

export default defineConfig({
  base,
  plugins: [
    vastDecorators(),
    // In local CLI mode, load the open project's shared and client code so its components hotload in place.
    // In hosted web mode (VITE_EDITOR_WEB=1), ship the pure generic editor with no bundled demo code or assets:
    // developers open or create projects directly on their own disk via the File System Access API.
    vastProject(project, { entries: isWebHosted ? [] : ["shared", "client"], bootScreen: false }),
    // Engine UI stylesheets (.scss with the engine dialect) and the project's fonts.
    vastUi(project),
    // no-store, so saved assets show at once (dev CLI only).
    ...(isWebHosted ? [] : [projectAssets(project.assets, { cacheControl: "no-store" }), editorBackend()]),
    webHostedTitle(),
  ],
  oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
  // IPv4 loopback, as the client's dev server: Firefox cannot join a game server over WebRTC from a page served on [::1].
  server: { host: "127.0.0.1", port: 5180, strictPort: true, fs: { allow: [import.meta.dirname, project.directory] } },
  build: { target: "es2022", outDir, emptyOutDir: true },
});
