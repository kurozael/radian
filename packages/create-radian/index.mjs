#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

const RADIAN_VERSION = "^0.1.0";
const TEMPLATES = ["basic", "multiplayer"];

function slugify(name) {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "radian-game"
  );
}

function titleize(name) {
  return name
    .trim()
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase()) || "My Radian Game";
}

function parseArgs(argv) {
  let dir = "";
  let template = "";
  let force = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "-f" || arg === "--force") {
      force = true;
    } else if (arg === "-t" || arg === "--template") {
      template = argv[++i] ?? "";
    } else if (arg.startsWith("--template=")) {
      template = arg.slice("--template=".length);
    } else if (!arg.startsWith("-") && !dir) {
      dir = arg;
    }
  }
  return { dir, template, force, help };
}

function writeFiles(root, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(root, relPath);
    mkdirSync(resolve(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

function buildStarterScene(title) {
  return JSON.stringify(
    {
      __guid: randomUUID(),
      Title: title,
      ResourceVersion: 3,
      __version: 3,
      SceneProperties: {},
      GameObjects: [
        {
          __guid: randomUUID(),
          __version: 2,
          Flags: 0,
          Name: "Main Camera",
          Position: "-260,-180,120",
          Rotation: "-0.12,0.14,0.34,0.92",
          Scale: "1,1,1",
          Tags: "maincamera",
          Enabled: true,
          Components: [
            {
              __type: "Sandbox.CameraComponent",
              __guid: randomUUID(),
              __enabled: true,
              FieldOfView: 60,
              IsMainCamera: true,
              BackgroundColor: "0.043,0.047,0.063,1",
              ZNear: 1,
              ZFar: 5000,
            },
          ],
          Children: [],
        },
        {
          __guid: randomUUID(),
          __version: 2,
          Flags: 0,
          Name: "Key Sun",
          Position: "120,80,180",
          Rotation: "-0.38,-0.16,0.52,0.75",
          Scale: "1,1,1",
          Tags: "light_directional,light",
          Enabled: true,
          Components: [
            {
              __type: "Sandbox.DirectionalLight",
              __guid: randomUUID(),
              __enabled: true,
              LightColor: "2.4,2.1,1.8,1",
              SkyColor: "0.12,0.16,0.24,1",
              Shadows: true,
            },
          ],
          Children: [],
        },
        {
          __guid: randomUUID(),
          __version: 2,
          Flags: 0,
          Name: "Radian Beacon",
          Position: "0,0,48",
          Rotation: "0,0,0,1",
          Scale: "1,1,1",
          Tags: "",
          Enabled: true,
          Components: [
            {
              __type: "Game.BeaconSpinner",
              __guid: randomUUID(),
              __enabled: true,
              speed: 35,
            },
          ],
          Children: [],
        },
      ],
    },
    null,
    2,
  );
}

function buildTemplateFiles({ title, slug, template }) {
  const isMultiplayer = template === "multiplayer";

  const pkg = {
    name: slug,
    version: "0.1.0",
    private: true,
    type: "module",
    scripts: {
      dev: "vite",
      editor: "radian-editor --open",
      build: "vite build",
      preview: "vite preview",
      typecheck: "tsc --noEmit",
      ...(isMultiplayer ? { server: "tsx code/src/server/index.ts" } : {}),
    },
    dependencies: {
      "@radianengine/engine": RADIAN_VERSION,
      ...(isMultiplayer ? { "@radianengine/net": RADIAN_VERSION } : {}),
    },
    devDependencies: {
      "@radianengine/build": RADIAN_VERSION,
      "@radianengine/editor": RADIAN_VERSION,
      "@webgpu/types": "^0.1.74",
      typescript: "^5.8.0",
      vite: "^8.0.0",
      ...(isMultiplayer ? { "@types/node": "^22.0.0", tsx: "^4.19.0" } : {}),
    },
  };

  const projectJson = {
    Title: title,
    Type: "game",
    Org: "local",
    Ident: slug,
    Schema: 1,
    Assets: "assets",
    Code: {
      Shared: "code/src/index.ts",
      Client: "code/src/client/index.ts",
      ...(isMultiplayer ? { Server: "code/src/server/index.ts" } : {}),
    },
    Resources: "/scenes/*\n/prefabs/*",
    Metadata: {
      TickRate: 60,
      StartupScene: "scenes/main.scene",
    },
  };

  const tsconfig = {
    compilerOptions: {
      target: "ES2023",
      module: "ESNext",
      moduleResolution: "Bundler",
      lib: ["ES2023", "ESNext.Decorators", "DOM", "DOM.Iterable"],
      strict: true,
      skipLibCheck: true,
      useDefineForClassFields: true,
      verbatimModuleSyntax: true,
      allowImportingTsExtensions: true,
      resolveJsonModule: true,
      noEmit: true,
      jsx: "react-jsx",
      jsxImportSource: "@radianengine/engine",
      types: isMultiplayer ? ["@webgpu/types", "vite/client", "node"] : ["@webgpu/types", "vite/client"],
    },
    include: ["src/**/*", "code/src/**/*"],
  };

  const files = {
    "package.json": `${JSON.stringify(pkg, null, 2)}\n`,
    [`${slug}.project.json`]: `${JSON.stringify(projectJson, null, 2)}\n`,
    "tsconfig.json": `${JSON.stringify(tsconfig, null, 2)}\n`,
    ".gitignore": "node_modules/\ndist/\nbuilds/\n*.log\n.env\n.env.*\n",
    "vite.config.ts": `import { defineConfig } from "vite";
import { radian } from "@radianengine/build";

export default defineConfig({
  plugins: [radian()],
});
`,
    "index.html": `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${title}</title>
    <style>
      html, body, #app { margin: 0; width: 100%; height: 100%; overflow: hidden; background: #0b0c10; }
      canvas { display: block; width: 100%; height: 100%; }
      .hud {
        position: fixed; left: 16px; bottom: 16px; padding: 10px 14px;
        font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
        color: #d6dbe6; background: rgba(18, 20, 26, 0.85);
        border: 1px solid rgba(255, 255, 255, 0.12); border-radius: 6px;
        pointer-events: none;
      }
      .hud strong { color: #e5a340; }
    </style>
  </head>
  <body>
    <canvas id="game"></canvas>
    <div class="hud"><strong>${title}</strong> · Powered by Radian WebGPU · Run <code>npm run editor</code> to author scenes</div>
    <script type="module" src="/src/main.ts"></script>
  </body>
</html>
`,
    "src/env.d.ts": `declare module "virtual:vast-project" {
  import type { ProjectConfig } from "@radianengine/engine";
  export const project: ProjectConfig;
  export const code: { shared: unknown; client: unknown; server: unknown };
  export const modules: Record<string, () => Promise<unknown>>;
}

declare module "virtual:vast-ui-fonts" {}
`,
    "src/main.ts": `import "virtual:vast-ui-fonts";
import "virtual:vast-project";
import {
  AmbientLight,
  Angles,
  Bloom,
  CameraComponent,
  Color,
  DirectionalLight,
  GameObject,
  ModelRenderer,
  PointLight,
  ProceduralModels,
  Renderer,
  Rotation,
  Scene,
  Tonemapping,
  TonemappingMode,
  Vector3,
} from "@radianengine/engine/client";
import { BeaconSpinner } from "../code/src/index.ts";

async function boot() {
  const canvas = document.getElementById("game") as HTMLCanvasElement;
  const renderer = await Renderer.create(canvas);

  const scene = new Scene();

  // Main Camera with ACES HDR tonemapping + bloom
  const camGo = new GameObject(true, "Main Camera", scene);
  camGo.worldPosition = new Vector3(-280, -210, 140);
  camGo.worldRotation = Rotation.lookAt(Vector3.zero.sub(camGo.worldPosition), Vector3.up);
  const cam = camGo.addComponent(CameraComponent);
  cam.fieldOfView = 58;
  cam.backgroundColor = new Color(0.043, 0.047, 0.063, 1);
  const tone = camGo.addComponent(Tonemapping);
  tone.mode = TonemappingMode.ACES;
  const bloom = camGo.addComponent(Bloom);
  bloom.threshold = 1.1;
  bloom.strength = 0.35;

  // Lighting
  const sun = new GameObject(true, "Sun", scene);
  sun.worldRotation = Rotation.from(new Angles(42, 130, 0));
  sun.addComponent(DirectionalLight).lightColor = new Color(2.4, 2.1, 1.75, 1);
  new GameObject(true, "Ambient", scene).addComponent(AmbientLight).color = new Color(0.08, 0.1, 0.15, 1);

  const rim = new GameObject(true, "Accent Light", scene);
  rim.worldPosition = new Vector3(120, -140, 110);
  const pt = rim.addComponent(PointLight);
  pt.lightColor = new Color(0.9, 0.64, 0.25, 1);
  pt.radius = 650;

  // Studio floor
  const floor = new GameObject(true, "Floor", scene);
  floor.worldPosition = new Vector3(0, 0, -4);
  floor.worldScale = new Vector3(8, 8, 0.15);
  const floorMr = floor.addComponent(ModelRenderer);
  floorMr.model = ProceduralModels.cube;
  floorMr.tint = new Color(0.14, 0.16, 0.21, 1);

  // Hero spinning beacon using our registered @property component
  const beacon = new GameObject(true, "Radian Beacon", scene);
  beacon.worldPosition = new Vector3(0, 0, 52);
  beacon.worldScale = Vector3.all(1.1);
  const mr = beacon.addComponent(ModelRenderer);
  mr.model = ProceduralModels.cube;
  mr.tint = new Color(0.9, 0.64, 0.25, 1);
  const spinner = beacon.addComponent(BeaconSpinner);
  spinner.speed = 35;

  let last = performance.now();
  const frame = (now: number) => {
    const dt = Math.min((now - last) / 1000, 0.1);
    last = now;
    scene.tick(dt);
    renderer.render(scene);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

boot().catch((err) => {
  console.error(err);
  document.body.innerHTML = \`<pre style="color:#f56565;padding:24px;font-family:monospace">WebGPU startup failed:\\n\${String(err)}</pre>\`;
});
`,
    "code/src/index.ts": `import { Component, Rotation, Time, property, register } from "@radianengine/engine";

/** Rotates its GameObject around the vertical Z axis. Editable live in the Radian Editor inspector. */
@register("Game.BeaconSpinner", { title: "Beacon Spinner", category: "Gameplay", icon: "autorenew" })
export class BeaconSpinner extends Component {
  @property({ title: "Degrees / Sec" })
  speed = 35;

  protected override onUpdate(): void {
    this.localRotation = this.localRotation.mul(Rotation.fromYaw(this.speed * Time.delta));
  }
}
`,
    "code/src/client/index.ts": `// Client-only components and custom editor addons go here.
export {};
`,
    "assets/scenes/main.scene": `${buildStarterScene(title)}\n`,
    "assets/prefabs/.gitkeep": "",
    "assets/manifest.json": `${JSON.stringify({ version: 1, files: {} }, null, 2)}\n`,
    "README.md": `# ${title}

Built with [Radian Engine](https://radianengine.com) (TypeScript + WebGPU).

## Scripts

- \`npm run dev\` — Start the live WebGPU dev server
- \`npm run editor\` — Launch the local Radian 3D Editor for this project
- \`npm run build\` — Build for production (\`dist/\`)
- \`npm run typecheck\` — Typecheck with TypeScript${isMultiplayer ? "\n- `npm run server` — Start the authoritative Node multiplayer server" : ""}

You can also open this folder directly in the zero-install browser editor at https://radianengine.com/editor/.
`,
  };

  if (isMultiplayer) {
    files["code/src/shared/net-actions.ts"] = `import { Log, register } from "@radianengine/engine";
import { Connection, Rpc } from "@radianengine/net";

/** Typed authoritative RPCs shared between browser clients and the Node host. */
@register("Game.NetActions")
export class NetActions {
  @Rpc.host()
  static sendPing(message: string): void {
    const caller = Rpc.caller?.displayName ?? "Unknown";
    Log.info(\`[Server] Ping from \${caller}: \${message}\`);
    NetActions.announce(\`\${caller} says: \${message}\`);
  }

  @Rpc.broadcast()
  static announce(text: string): void {
    Log.info(\`[Broadcast] \${text}\`);
  }

  static connectedCount(): number {
    return Connection.all.length;
  }
}
`;
    files["code/src/index.ts"] += `\nexport * from "./shared/net-actions.ts";\n`;
    files["code/src/server/index.ts"] = `import { Log, Scene } from "@radianengine/engine";
import { NetworkHost, WebRtcServerTransport } from "@radianengine/net/server";
import "../index.ts";

const port = Number(process.env.PORT ?? "7777");
const scene = new Scene();
const transport = new WebRtcServerTransport({ port, allowedOrigins: "*" });
const host = await NetworkHost.start(transport);

Log.info(\`[${title}] Authoritative server listening on port \${port}\`);

setInterval(() => {
  host.poll();
  scene.tick(1 / 30);
}, 1000 / 30);
`;
  }

  return files;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`
create-radian — Create a new Radian Engine WebGPU project

Usage:
  npx create-radian@latest [project-dir] [--template basic|multiplayer] [--force]
`.trim());
    return;
  }

  let dir = args.dir;
  let template = args.template;

  if (!dir || !template) {
    const rl = createInterface({ input, output });
    try {
      if (!dir) {
        const answer = (await rl.question("Project directory (my-game): ")).trim();
        dir = answer || "my-game";
      }
      if (!template) {
        const answer = (await rl.question(`Template (${TEMPLATES.join(" / ")}) [basic]: `)).trim().toLowerCase();
        template = answer || "basic";
      }
    } finally {
      rl.close();
    }
  }

  if (!TEMPLATES.includes(template)) {
    console.error(`Unknown template "${template}". Available templates: ${TEMPLATES.join(", ")}`);
    process.exit(1);
  }

  const targetDir = resolve(process.cwd(), dir);
  if (existsSync(targetDir) && readdirSync(targetDir).length > 0 && !args.force) {
    console.error(`Directory "${dir}" already exists and is not empty. Pass --force to overwrite.`);
    process.exit(1);
  }

  const rawName = basename(targetDir);
  const slug = slugify(rawName);
  const title = titleize(rawName);

  mkdirSync(targetDir, { recursive: true });
  writeFiles(targetDir, buildTemplateFiles({ title, slug, template }));

  console.log(`\nCreated Radian project "${title}" in ${targetDir} (${template} template)\n`);
  console.log("Next steps:");
  console.log(`  cd ${dir}`);
  console.log("  npm install");
  console.log("  npm run dev       # run the WebGPU game");
  console.log("  npm run editor    # open the local Radian 3D Editor");
  console.log("");
}

main().catch((err) => {
  console.error("create-radian failed:", err);
  process.exit(1);
});
