import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { projectFromEnvironment } from "@radianengine/build";
import { createEditorApi } from "./api.ts";
import { projectPaths, safeAssetPath } from "./paths.ts";

/**
 * Standalone editor host: serves the built editor UI (apps/editor/dist, which has the project's code
 * baked in), the project's assets folder at /assets/ and the editor API. Use `npm run dev:editor` during
 * development instead - it hotloads project code.
 */
const paths = projectPaths(projectFromEnvironment());
const ui = resolve(paths.root, "apps", "editor", "dist");
const api = createEditorApi(paths);
const port = Number(process.env.VAST_EDITOR_PORT ?? 5180);

const types: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".glb": "model/gltf-binary" };

createServer((req, res) => {
  void api(req, res, async () => {
    const url = new URL(req.url ?? "/", "http://localhost");

    try {
      const file = url.pathname.startsWith("/assets/")
        ? safeAssetPath(paths, decodeURIComponent(url.pathname.slice("/assets/".length)))
        : join(ui, url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname));

      if (!existsSync(file)) {
        res.statusCode = 404;
        res.end("Not found");
        return;
      }

      res.setHeader("Content-Type", types[extname(file).toLowerCase()] ?? "application/octet-stream");
      res.end(await readFile(file));
    } catch {
      res.statusCode = 400;
      res.end("Bad request");
    }
  });
}).listen(port, () => console.log(`Editor for ${paths.project.title} on http://localhost:${port}`));
