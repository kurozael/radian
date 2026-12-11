import { transform, version as esbuildVersion } from "esbuild";
import { cpSync, createReadStream, existsSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { REPO_ROOT, contentHash, projectFromEnvironment, readProject, resolveProjectFile } from "./project.mjs";
import { bootScreenHtml } from "./boot-screen.mjs";
import { inlineLoweredFields } from "./class-fields.mjs";
import { vastUi } from "./styles.mjs";

export { REPO_ROOT, DEFAULT_PROJECT, PROJECT_EXTENSION, resolveProjectFile, readProject, projectFromEnvironment, displayPath, contentHash } from "./project.mjs";
export { vastUi, panelCss, panelImporter, readFontInfo, projectFontFaces, FONTS_MODULE } from "./styles.mjs";
export { bootScreenHtml, bootScreenStyle, bootPhrases, loadingScreenSettings, rewriteBootConfig, LOADING_SCREEN_DEFAULTS, BOOT_CONFIG_ELEMENT } from "./boot-screen.mjs";
export { finalizeClientBuild } from "./publish-client.mjs";
export { clientContentSecurityPolicy, clientSecurityHeaders, connectSources, inlineScriptHashes, projectServers } from "./csp.mjs";
export { inlineLoweredFields, hasLoweredFields } from "./class-fields.mjs";

/**
 * Vite 8 compiles TypeScript with Oxc, which leaves TC39 decorators unlowered. Every engine and game
 * type relies on them (@property, @replicated, @Entity.host), so decorated files are lowered by esbuild
 * first and Oxc only ever sees plain JavaScript. The lowered fields are then turned back into named stores
 * V8 can size objects for ({@link inlineLoweredFields}, same semantics).
 * @returns {import("vite").Plugin}
 */
export function vastDecorators() {
  return {
    name: "vast:decorators",
    enforce: "pre",
    async transform(code, id) {
      const file = id.split("?")[0];
      if (!/\.tsx?$/.test(file) || file.includes("/node_modules/") || !code.includes("@"))
        return null;

      return lowerDecorators(code, file);
    },
    // Vitest's on-disk module cache keys on plugin names and config files, not on this package's code, so a change to
    // the lowering would keep serving old transforms: make the lowering's own sources and esbuild's version part of it.
    configureVitest({ defineCacheKeyGenerator }) {
      const key = `vast:decorators:${esbuildVersion}:${contentHash(fileURLToPath(import.meta.url))}:${contentHash(fileURLToPath(new URL("./class-fields.mjs", import.meta.url)))}`;
      defineCacheKeyGenerator(() => key);
    },
  };
}

/**
 * What {@link vastDecorators} does to one TypeScript file: esbuild lowers its decorators (and compiles the rest to
 * ES2022), then {@link inlineLoweredFields} keeps the lowered fields as named stores.
 * @param {string} code TypeScript source.
 * @param {string} file Its path (`.tsx` compiles JSX).
 * @returns {Promise<{ code: string, map: string }>} JavaScript and its source map.
 */
export async function lowerDecorators(code, file) {
  const result = await transform(code, {
    loader: file.endsWith("x") ? "tsx" : "ts",
    target: "es2022",
    sourcemap: true,
    sourcefile: file,
    jsx: "automatic",
    jsxImportSource: "preact",
    tsconfigRaw: { compilerOptions: { useDefineForClassFields: true, verbatimModuleSyntax: true } },
  });

  // The rewrite keeps every line in place, so esbuild's map still holds for the output.
  const fields = await inlineLoweredFields(result.code);
  return { code: fields?.code ?? result.code, map: result.map };
}

/** Shared alias-free resolve settings so every app treats workspace packages as source. */
export const vastResolve = {
  conditions: ["source", "import", "module", "browser", "default"],
};

/** The id apps import the open project's code and settings from. */
export const PROJECT_MODULE = "virtual:vast-project";

/** Content types for files under a project's assets folder. */
export const ASSET_CONTENT_TYPES = {
  ".json": "application/json",
  ".prefab": "application/json",
  ".scene": "application/json",
  ".model": "application/json",
  ".mat": "application/json",
  ".sound": "application/json",
  ".item": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".glb": "model/gltf-binary",
  ".ktx2": "image/ktx2",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".ttf": "font/ttf",
  ".woff2": "font/woff2",
};

/** Forward-slash absolute path, the form Vite accepts as an import specifier on every platform. */
function importPath(file) {
  return file.split(sep).join("/");
}

/**
 * Loads a project's code into a Vite app (the editor or the browser client), engine style:
 *
 * - `import { project, code } from "virtual:vast-project"` gives the parsed {@link ProjectConfig} and the
 *   evaluated code entry modules (`shared` and `client` by default; never `server`).
 * - In dev, the virtual module is the HMR boundary for project code. Editing any file under the project's
 *   code re-evaluates the changed modules and their importers, which re-registers their classes, then
 *   `Hotload.apply()` moves live instances onto the new classes - no page reload.
 * - `%VAST_PROJECT_TITLE%` in index.html becomes the project title.
 * - The game's boot screen is injected into index.html unless `bootScreen` is false (the editor, whose page is not
 *   the game and never signals the game's first view).
 * @param {import("./index.d.ts").ProjectInfo} project
 * @param {{ entries?: Array<"shared" | "client" | "server">, bootScreen?: boolean }} [options]
 * @returns {import("vite").Plugin}
 */
export function vastProject(project, options = {}) {
  const resolvedId = `\0${PROJECT_MODULE}`;
  const entries = (options.entries ?? ["shared", "client"]).map((kind) => [kind, project.code[kind]]).filter(([, file]) => !!file);

  return {
    name: "vast:project",
    config() {
      return { server: { fs: { allow: [REPO_ROOT, project.directory] } } };
    },
    resolveId(id) {
      return id === PROJECT_MODULE ? resolvedId : null;
    },
    load(id) {
      if (id !== resolvedId)
        return null;

      const specifiers = entries.map(([, file]) => JSON.stringify(importPath(file)));
      const imports = entries.map(([kind], i) => `import * as __${kind} from ${specifiers[i]};`).join("\n");
      // The load-order barrels the porting tool writes beside the entries (modules.ts), loaded only on request.
      const barrels = entries.map(([kind, file]) => [kind, join(dirname(file), "modules.ts")]).filter(([, file]) => existsSync(file));
      const barrelLoaders = barrels.map(([kind, file]) => `${kind}: () => import(${JSON.stringify(importPath(file))})`).join(", ");
      const codeObject = ["shared", "client", "server"].map((kind) => `${kind}: ${entries.some(([k]) => k === kind) ? `__${kind}` : "null"}`).join(", ");
      const reassign = entries.map(([kind], i) => `    if (modules[${i}]) code.${kind} = modules[${i}];`).join("\n");

      return `import { Hotload, Log, Project, ProjectConfig } from "@radianengine/engine";
${imports}

/** The open project's settings (${importPath(relative(REPO_ROOT, project.file))}). */
export const project = ProjectConfig.parse(${JSON.stringify(project.json)}, ${JSON.stringify(importPath(project.directory))});
Project.current = project;

/** The project's evaluated code entry modules; replaced in place when hotload swaps them. */
export const code = { ${codeObject} };

/**
 * Load every module of the project's code groups (the porting tool's modules.ts barrels beside the entries) on
 * request, by group: tools such as the UI gallery reach ported code through this instead of importing project paths.
 */
export const modules = { ${barrelLoaders} };

// What just loaded is the starting point; only later re-evaluations count as hotloads.
Hotload.baseline();

if (import.meta.hot) {
  const self = new URL(import.meta.url).pathname;
  let expecting = false;
  let timer = 0;

  // One save can re-evaluate several accepted entries (shared and client); apply once after all of them.
  import.meta.hot.accept([${specifiers.join(", ")}], (modules) => {
    expecting = false;
${reassign}
    clearTimeout(timer);
    timer = setTimeout(() => {
      const result = Hotload.apply();
      if (Hotload.changed(result))
        Log.info("Hotload: " + Hotload.describe(result));
    }, 0);
  });

  import.meta.hot.on("vite:beforeUpdate", (payload) => {
    if (payload.updates.some((update) => update.path === self))
      expecting = true;
  });

  import.meta.hot.on("vite:afterUpdate", () => {
    if (expecting)
      Log.error("Hotload failed: the changed code threw while evaluating (see the browser console). Fix it and save again.");

    expecting = false;
  });

  import.meta.hot.on("vite:error", (payload) => Log.error("Code error: " + (payload?.err?.message ?? "unknown")));
}
`;
    },
    generateBundle(_options, bundle) {
      // Stylesheet URLs of project assets (`url("/assets/ui/x.png")`, fonts) carry the file's content hash in a build,
      // like every other published asset URL, so hosts and the service worker can cache them forever.
      for (const output of Object.values(bundle)) {
        if (output.type !== "asset" || !output.fileName.endsWith(".css"))
          continue;

        const css = typeof output.source === "string" ? output.source : Buffer.from(output.source).toString("utf8");
        output.source = css.replace(/url\((["']?)\/assets\/([^"')?#]+)\1\)/g, (match, quote, path) => {
          let file;
          try {
            file = resolve(project.assets, decodeURIComponent(path));
          } catch {
            return match;
          }

          if (!file.startsWith(project.assets + sep) || !existsSync(file) || !statSync(file).isFile())
            return match;

          return `url(${quote}/assets/${path}?v=${contentHash(file)}${quote})`;
        });
      }
    },
    transformIndexHtml: {
      // After Vite has added the bundle's tags, so a build can hand them to the boot loader.
      order: "post",
      async handler(html, ctx) {
        const title = project.title.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
        const titled = html.replaceAll("%VAST_PROJECT_TITLE%", title);
        return options.bootScreen === false ? titled : injectBootScreen(titled, project, ctx.bundle ?? null);
      },
    },
  };
}

/**
 * Put the engine's boot screen into index.html: its stylesheet and font rules in the head, its config and inline
 * script first in the body, so it paints before anything else loads. In a build the bundle's own script, preload and
 * stylesheet tags are taken out and listed in the config instead, and the boot loader fetches them with progress.
 * @param {string} html
 * @param {import("./index.d.ts").ProjectInfo} project
 * @param {Record<string, any> | null} bundle Vite's output bundle in a build, null in dev.
 */
async function injectBootScreen(html, project, bundle) {
  /** @type {import("./index.d.ts").BootScriptRef[] | null} */
  let scripts = null;
  if (bundle) {
    scripts = [];
    const sizeOf = (url) => {
      const output = bundle[url.replace(/^\/+/, "")];
      if (!output)
        return -1;

      const content = output.type === "chunk" ? output.code : output.source;
      return typeof content === "string" ? Buffer.byteLength(content) : content.byteLength;
    };

    html = html.replace(/<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"[^>]*><\/script>\s*/g, (tag, url) => {
      const bytes = sizeOf(url);
      if (bytes < 0)
        return tag;

      scripts.push({ url, bytes, kind: "entry" });
      return "";
    });
    html = html.replace(/<link\b[^>]*\brel="(modulepreload|stylesheet)"[^>]*\bhref="([^"]+)"[^>]*>\s*/g, (tag, rel, url) => {
      const bytes = sizeOf(url);
      if (bytes < 0)
        return tag;

      scripts.push({ url, bytes, kind: rel === "stylesheet" ? "style" : "chunk" });
      return "";
    });
  }

  // The dev server reads the project file again, so Loading Screen settings show on the next page load.
  if (!bundle) {
    try {
      project = readProject(project.file);
    } catch {
      // A project file mid-save keeps the settings the server started with.
    }
  }

  const boot = await bootScreenHtml(project, { build: bundle ? (process.env.VAST_BUILD_VERSION ?? "build") : "dev", scripts, versioned: !!bundle });
  return html.replace("</head>", `${boot.head}</head>`).replace(/<body[^>]*>/, (open) => open + boot.body);
}

/**
 * Serves a project's assets folder at `/assets/` in dev and, with `copy`, copies it into the build output
 * (skipping the importer cache).
 * @param {string} dir Absolute assets folder.
 * @param {{ cacheControl?: string, copy?: boolean }} [options]
 * @returns {import("vite").Plugin}
 */
export function projectAssets(dir, options = {}) {
  let outDir = "dist";
  return {
    name: "vast:assets",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use("/assets", (req, res, next) => {
        let file;
        try {
          file = resolve(dir, "." + decodeURIComponent((req.url ?? "/").split("?")[0]));
        } catch {
          return next();
        }

        if (!file.startsWith(dir + sep) || !existsSync(file) || !statSync(file).isFile()) {
          res.statusCode = 404;
          res.end();
          return;
        }

        res.setHeader("Content-Type", ASSET_CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream");
        res.setHeader("Cache-Control", options.cacheControl ?? "no-cache");
        createReadStream(file).pipe(res).on("error", next);
      });
    },
    closeBundle() {
      if (options.copy && existsSync(dir))
        cpSync(dir, join(outDir, "assets"), { recursive: true, filter: (src) => !src.includes(`${sep}.import-cache`) });
    },
  };
}

/**
 * Zero-config Vite plugin preset for standalone Radian games.
 * Discovers the local `*.project.json`, lowers TC39 decorators (`@property`, `@replicated`),
 * wires `virtual:vast-project` with hotload, compiles UI stylesheets/fonts, and serves/copies `/assets/`.
 * @param {{
 *   project?: string | import("./index.d.ts").ProjectInfo,
 *   entries?: Array<"shared" | "client" | "server">,
 *   bootScreen?: boolean,
 *   copyAssets?: boolean,
 *   jsxImportSource?: string,
 * }} [options]
 * @returns {import("vite").Plugin[]}
 */
export function radian(options = {}) {
  const project =
    typeof options.project === "string"
      ? readProject(resolveProjectFile(options.project, process.cwd()))
      : options.project ?? projectFromEnvironment();

  const defaults = {
    name: "radian:defaults",
    config(userConfig) {
      return {
        oxc: userConfig.oxc ?? {
          jsx: {
            runtime: "automatic",
            importSource: options.jsxImportSource ?? "@radianengine/engine",
          },
        },
        build: {
          target: userConfig.build?.target ?? "es2022",
        },
      };
    },
  };

  return [
    defaults,
    vastDecorators(),
    vastProject(project, {
      entries: options.entries ?? ["shared", "client"],
      bootScreen: options.bootScreen ?? false,
    }),
    vastUi(project),
    projectAssets(project.assets, { copy: options.copyAssets ?? true }),
  ];
}
