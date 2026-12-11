// Bundles the dedicated server for one project into a single ESM file. A generated entry imports the
// project's shared and server code and hands them to the generic host, so the bundle needs no source tree.
// esbuild lowers the TC39 decorators the engine and game rely on, and the class fields it lowers with them are then
// kept as named stores (inlineLoweredFields, as in every other path). Everything is bundled except node-datachannel,
// which ships a native binary: publishing (apps/server/src/publish) places it, its dependencies and the target
// platform's prebuilt binary in the server folder's node_modules. The build fails if anything else stays external,
// because a published server must resolve nothing outside its own folder.
//
//   node build.mjs [--project <dir|file>] [--outfile dist/main.js]
import { build } from "esbuild";
import { readFile, writeFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { parseArgs } from "node:util";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { displayPath, inlineLoweredFields, projectFromEnvironment } from "@radianengine/build";

/** Packages left external; keep in step with SERVER_EXTERNAL_PACKAGES in src/publish/package-server.ts. */
const EXTERNAL_PACKAGES = ["node-datachannel"];

const here = dirname(fileURLToPath(import.meta.url));
const { values: args } = parseArgs({ strict: false, options: { project: { type: "string" }, outfile: { type: "string" } } });
const project = projectFromEnvironment();
const outfile = resolve(typeof args.outfile === "string" ? args.outfile : resolve(here, "dist/main.js"));
const specifier = (file) => JSON.stringify(file.split("\\").join("/"));

const entry = `
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Application, ProjectConfig } from "@radianengine/engine";
import projectJson from ${specifier(project.file)} with { type: "json" };
${project.code.shared ? `import ${specifier(project.code.shared)};` : ""}
${project.code.server ? `import serverEntry from ${specifier(project.code.server)};` : "const serverEntry = null;"}
import { runServer } from "./src/host.ts";

// A published server folder's package.json carries the build version: GET /status reports it (Deploy's health check).
try {
  const pkg = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "package.json"), "utf8"));
  if (pkg.vast && typeof pkg.version === "string")
    Application.version = pkg.version;
} catch {}

// Assets sit next to the bundle in a published build: server/assets.
await runServer({
  project: ProjectConfig.parse(projectJson),
  entry: serverEntry ?? null,
  defaultAssets: resolve(dirname(fileURLToPath(import.meta.url)), "assets"),
});
`;

console.log(`Building the ${project.title} server (${displayPath(project.file)}) -> ${displayPath(outfile)}`);

const result = await build({
  stdin: { contents: entry, resolveDir: here, sourcefile: "server-entry.ts", loader: "ts" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  outfile,
  sourcemap: true,
  metafile: true,
  external: EXTERNAL_PACKAGES.flatMap((name) => [name, `${name}/*`]),
  banner: {
    // Some bundled CommonJS dependencies call require(); give ESM output one.
    js: "import { createRequire as __vastCreateRequire } from 'node:module'; const require = __vastCreateRequire(import.meta.url);",
  },
  logLevel: "info",
});

// Anything the bundle still imports that is neither a Node built-in nor a package publishing ships would only resolve
// on the build machine (by walking up into the repository's node_modules) - fail here rather than on the deployment
// host. The output's imports are what survives bundling; inputs also list type-only imports esbuild dropped.
const builtins = new Set(builtinModules);
const packageOf = (path) => (path.startsWith("@") ? path.split("/").slice(0, 2).join("/") : path.split("/")[0]);
const unexpected = new Set();
for (const output of Object.values(result.metafile.outputs))
  for (const imported of output.imports)
    if (imported.external && !imported.path.startsWith("node:") && !builtins.has(imported.path) && !builtins.has(packageOf(imported.path)) && !EXTERNAL_PACKAGES.includes(packageOf(imported.path)))
      unexpected.add(imported.path);

if (unexpected.size > 0) {
  console.error(`The server bundle leaves ${[...unexpected].join(", ")} external; bundle it or add it to the shipped packages.`);
  process.exit(1);
}

// The WebRTC peer thread (--peer-thread) runs a module of its own, loaded beside the bundle (webrtc-server.ts). It
// imports nothing but node-datachannel and the transport's own ring, so it needs no project code.
await build({
  entryPoints: [resolve(here, "../../packages/net/src/transport/webrtc-worker.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  outfile: resolve(dirname(outfile), "webrtc-worker.mjs"),
  sourcemap: true,
  external: EXTERNAL_PACKAGES.flatMap((name) => [name, `${name}/*`]),
  logLevel: "info",
});

// The fields esbuild lowered for decorated classes become named stores V8 sizes objects for (same semantics; see
// tools/build/class-fields.mjs). Lines stay where they were, so the written source map still holds.
const bundled = await readFile(outfile, "utf8");
const fields = await inlineLoweredFields(bundled);
if (fields !== null) {
  await writeFile(outfile, fields.code);
  console.log(`Kept ${fields.fields} lowered class fields as named stores`);
}
