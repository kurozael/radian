import { cpSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import { displayPath, projectAssets, projectFromEnvironment, vastDecorators, vastProject, vastUi } from "@radian/build";
import { createEditorApi, type AssetEntry } from "./src/backend/api.ts";
import { projectPaths, toAssetPath, type ProjectPaths } from "./src/backend/paths.ts";

/** The project this editor opens: `--project <dir|file>`, `VAST_PROJECT`, or games/vast. */
const project = projectFromEnvironment();
const paths = projectPaths(project);
const isWebSandbox = process.env.VITE_EDITOR_WEB === "1";
const base = process.env.VITE_EDITOR_BASE || "/";
const outDir = process.env.VITE_EDITOR_OUT_DIR || (isWebSandbox ? "dist-web" : "dist");

console.log(`[editor] project ${project.title} (${displayPath(project.file)})${isWebSandbox ? ` [web-sandbox base=${base}]` : ""}`);

/** Recursively build static AssetEntry[] for the bundled web sandbox. */
function buildStaticTree(p: ProjectPaths, dir: string): AssetEntry[] {
  if (!existsSync(dir))
    return [];

  const out: AssetEntry[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".import-cache")
      continue;

    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push({ path: toAssetPath(p, full), name: entry.name, type: "dir", children: buildStaticTree(p, full) });
    } else if (entry.isFile()) {
      const st = statSync(full);
      out.push({ path: toAssetPath(p, full), name: entry.name, type: "file", size: st.size, mtime: st.mtimeMs });
    }
  }
  return out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
}

/** Copies project assets + static sandbox metadata into the output dir when building the hosted web editor. */
function webSandboxAssets(): Plugin {
  let resolvedOut = resolve(process.cwd(), outDir);
  return {
    name: "radian:web-sandbox-assets",
    configResolved(cfg) {
      resolvedOut = resolve(cfg.root, cfg.build.outDir);
    },
    closeBundle() {
      if (!isWebSandbox)
        return;

      const destAssets = join(resolvedOut, "assets");
      if (existsSync(paths.assets))
        cpSync(paths.assets, destAssets, { recursive: true, filter: (src) => !src.includes(".import-cache") });

      const sandboxDir = join(resolvedOut, "sandbox");
      mkdirSync(sandboxDir, { recursive: true });

      const meta = (project.json.Metadata ?? {}) as Record<string, unknown>;
      const projectInfo = {
        title: project.title,
        ident: project.ident,
        org: project.org,
        file: displayPath(project.file),
        directory: displayPath(project.directory),
        assets: displayPath(project.assets),
        code: {
          shared: project.code.shared && displayPath(project.code.shared),
          client: project.code.client && displayPath(project.code.client),
          server: null,
        },
        startupScene: typeof meta.StartupScene === "string" ? meta.StartupScene : null,
        hasAssets: existsSync(join(paths.assets, "manifest.json")),
      };

      writeFileSync(join(sandboxDir, "project.json"), `${JSON.stringify(projectInfo, null, 2)}\n`);
      writeFileSync(join(sandboxDir, "tree.json"), `${JSON.stringify(buildStaticTree(paths, paths.assets), null, 2)}\n`);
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
    // The project's shared and client code, so its components are real types; edits hotload in place.
    // No game boot screen: the editor's page is the editor, and play mode runs the game inside its viewport.
    vastProject(project, { entries: ["shared", "client"], bootScreen: false }),
    // Engine UI stylesheets (.scss with the engine dialect) and the project's fonts.
    vastUi(project),
    // no-store, so saved assets show at once.
    projectAssets(project.assets, { cacheControl: "no-store" }),
    editorBackend(),
    webSandboxAssets(),
  ],
  oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
  // IPv4 loopback, as the client's dev server: Firefox cannot join a game server over WebRTC from a page served on [::1].
  server: { host: "127.0.0.1", port: 5180, strictPort: true },
  build: { target: "es2022", outDir, emptyOutDir: true },
});
