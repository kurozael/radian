#!/usr/bin/env node
import { createServer } from "vite";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const editorDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);

if (argv.includes("--help") || argv.includes("-h")) {
  console.log(`
radian-editor — Local WebGPU Editor for Radian projects

Usage:
  radian-editor [--project <dir|file>] [--port <number>] [--host <addr>] [--open]

Options:
  --project <path>  Path to a project folder or *.project.json (defaults to current directory)
  --port <number>   Port to serve the editor on (default: 5180)
  --host <addr>     Host interface to bind (default: 127.0.0.1)
  --open            Open the editor in your default browser
  --help, -h        Show this help message
`.trim());
  process.exit(0);
}

const getArg = (flag) => {
  const idx = argv.findIndex((a) => a === flag || a.startsWith(`${flag}=`));
  if (idx < 0) return undefined;
  const eq = argv[idx].indexOf("=");
  return eq >= 0 ? argv[idx].slice(eq + 1) : argv[idx + 1];
};

const projectArg = getArg("--project");
const port = Number(getArg("--port") ?? process.env.RADIAN_EDITOR_PORT ?? "5180");
const host = getArg("--host") ?? "127.0.0.1";
const open = argv.includes("--open");

// Point the editor config at the caller's project folder unless explicitly overridden.
if (projectArg)
  process.env.VAST_PROJECT = resolve(process.cwd(), projectArg);
else if (!process.env.VAST_PROJECT)
  process.env.VAST_PROJECT = process.cwd();

const server = await createServer({
  root: editorDir,
  configFile: resolve(editorDir, "vite.config.ts"),
  server: { host, port, strictPort: false, open },
});

await server.listen();
server.printUrls();
