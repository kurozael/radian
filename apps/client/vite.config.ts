import { defineConfig, type Plugin } from "vite";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { displayPath, projectAssets, projectFromEnvironment, vastDecorators, vastProject, vastUi } from "@radianengine/build";

const root = fileURLToPath(new URL(".", import.meta.url));

/** The game this client runs: `--project`, `VAST_PROJECT`, or games/vast. */
const project = projectFromEnvironment();
console.log(`[client] project ${project.title} (${displayPath(project.file)})`);

/**
 * Dev-only `POST /__capture?name=<name>`: saves the request body (a PNG of the canvas) to `.cache/captures/<name>.png`
 * at the repo root, so renders can be compared against the engine references in reference captures.
 */
function captureEndpoint(): Plugin {
  const folder = fileURLToPath(new URL("../../.cache/captures/", import.meta.url));
  return {
    name: "vast:capture",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use("/__capture", (req, res) => {
        const name = new URL(req.url ?? "", "http://localhost").searchParams.get("name") ?? "";
        if (req.method !== "POST" || !/^[a-z0-9_.-]+$/i.test(name)) {
          res.statusCode = 400;
          res.end("POST /__capture?name=<letters, digits, _ . ->");
          return;
        }

        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          mkdirSync(folder, { recursive: true });
          const file = join(folder, `${name}.png`);
          writeFileSync(file, Buffer.concat(chunks));
          res.end(file);
        });
      });
    },
  };
}

/**
 * Dev-only compiled assets (`npm run compile:assets` fills `.cache/compiled`): serves `/assets/_compiled/manifest.json`,
 * built from the project's last compile record, and the content-addressed KTX2 / GLB files it lists. Entries whose
 * source changed since (size or modification time) are left out, so the client loads that source instead.
 * `VAST_COMPILED=0` turns it off; the client's `?compiled=0` ignores it per page. With `VAST_COMPILE_ON_DEMAND=1`
 * each manifest request also starts a background `compile:assets` (two encoders, one run at a time), which compiles
 * whatever is missing or stale for the next page load. Mirrors tools/importer/src/compile/cache.ts (cache layout,
 * record id) and the engine's compiled-assets.ts (manifest).
 */
function compiledAssets(assets: string, projectFile: string): Plugin {
  const repo = fileURLToPath(new URL("../../", import.meta.url));
  const cache = fileURLToPath(new URL("../../.cache/compiled/", import.meta.url));
  let compiling = false;
  let lastCompile = 0;
  const compileOnDemand = (log: (line: string) => void) => {
    if (process.env.VAST_COMPILE_ON_DEMAND !== "1" || compiling || Date.now() - lastCompile < 30000)
      return;

    compiling = true;
    log("[compiled-assets] compiling missing assets in the background");
    const child = spawn("npm", ["run", "compile:assets", "--", "--jobs", "2"], { cwd: repo, shell: process.platform === "win32", stdio: "ignore", env: { ...process.env, VAST_PROJECT: projectFile } });
    child.on("close", (code) => {
      compiling = false;
      lastCompile = Date.now();
      log(`[compiled-assets] background compile finished (exit ${code}); reload to use it`);
    });
  };
  const recordId = createHash("sha1").update(resolve(assets).replace(/\\/g, "/").toLowerCase()).digest("hex").slice(0, 16);
  const record = join(cache, "projects", `${recordId}.json`);

  type Recorded = { file: string; source?: { path: string; size: number; mtimeMs: number } };
  const fresh = (entries: Record<string, Recorded> | undefined) => {
    const out: Record<string, Omit<Recorded, "source">> = {};
    for (const [path, { source, ...entry }] of Object.entries(entries ?? {})) {
      const stat = source ? statSync(join(assets, source.path), { throwIfNoEntry: false }) : undefined;
      if (stat && stat.size === source!.size && Math.floor(stat.mtimeMs) === source!.mtimeMs && existsSync(join(cache, entry.file.replace(/^_compiled\//, ""))))
        out[path] = entry;
    }

    return out;
  };

  return {
    name: "vast:compiled-assets",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use("/assets/_compiled", (req, res, next) => {
        const url = (req.url ?? "/").split("?")[0];
        if (url === "/manifest.json")
          compileOnDemand((line) => server.config.logger.info(line));

        if (process.env.VAST_COMPILED === "0" || (url === "/manifest.json" && !existsSync(record))) {
          res.statusCode = 404;
          res.end();
          return;
        }

        if (url === "/manifest.json") {
          const json = JSON.parse(readFileSync(record, "utf8")) as { textures?: Record<string, Recorded>; meshes?: Record<string, Recorded>; images?: Record<string, Recorded> };
          res.setHeader("Content-Type", "application/json");
          res.setHeader("Cache-Control", "no-store");
          res.end(JSON.stringify({ version: 1, textures: fresh(json.textures), meshes: fresh(json.meshes), images: fresh(json.images) }));
          return;
        }

        const match = /^\/([tmi])\/([0-9a-f]+\.(ktx2|glb|png|jpg))$/.exec(url);
        const file = match ? join(cache, match[1], match[2]) : null;
        if (!file || !existsSync(file)) {
          res.statusCode = 404;
          res.end();
          return;
        }

        const types: Record<string, string> = { ktx2: "image/ktx2", glb: "model/gltf-binary", png: "image/png", jpg: "image/jpeg" };
        res.setHeader("Content-Type", types[match![3]]);
        res.setHeader("Cache-Control", "no-cache");
        createReadStream(file).pipe(res).on("error", next);
      });
    },
  };
}

export default defineConfig({
  root,
  // Shared and client code from the project; editing it hotloads into the running game in dev. Compiled assets are
  // registered before the assets folder so /assets/_compiled reaches them.
  plugins: [vastDecorators(), vastProject(project, { entries: ["shared", "client"] }), vastUi(project), compiledAssets(project.assets, project.file), projectAssets(project.assets, { copy: true }), captureEndpoint()],
  // IPv4 loopback rather than Vite's default `localhost`, which resolves to [::1] on many machines: without camera or
  // microphone permission Firefox gathers WebRTC candidates only for the route to the page's own address, and for a page
  // from [::1] it looks for an IPv6 route alone, so on a machine without IPv6 it never connects to a game server.
  server: { host: "127.0.0.1", port: 5173 },
  // Vite's own hashed bundles go to /static so /assets stays the game content folder.
  build: { target: "es2022", sourcemap: true, assetsDir: "static" },
  preview: { host: "127.0.0.1", port: 5174 },
});
