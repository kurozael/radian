import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BOOT_CONFIG_ELEMENT, bootScreenHtml, finalizeClientBuild, readProject, rewriteBootConfig, REPO_ROOT } from "./index.mjs";

function makeFixtureProject() {
  const dir = mkdtempSync(join(tmpdir(), "radian-boot-proj-"));
  const assets = join(dir, "assets");
  mkdirSync(join(assets, "ui/loading"), { recursive: true });
  mkdirSync(join(assets, "fonts"), { recursive: true });
  mkdirSync(join(assets, "localization/en"), { recursive: true });
  mkdirSync(join(assets, "localization/de"), { recursive: true });
  mkdirSync(join(assets, "localization/ru"), { recursive: true });

  writeFileSync(join(assets, "ui/demo_logo.png"), "png-logo");
  writeFileSync(join(assets, "ui/loading/backdrop.jpg"), "jpg-bg");
  copyFileSync(join(REPO_ROOT, "packages/engine/src/ui/fonts/Roboto-Regular.ttf"), join(assets, "fonts/roboto-regular.ttf"));
  writeFileSync(join(assets, "localization/en/boot.json"), JSON.stringify({ "boot.status.code": "Downloading Game Code", "ui.early_access.tag": "EARLY ACCESS" }));
  writeFileSync(join(assets, "localization/de/boot.json"), JSON.stringify({ "boot.status.code": "Spielcode wird geladen", "ui.early_access.tag": "FRÜHZUGANG" }));
  writeFileSync(join(assets, "localization/ru/boot.json"), JSON.stringify({ "boot.status.code": "Загрузка кода игры", "ui.early_access.tag": "РАННИЙ ДОСТУП" }));

  const projFile = join(dir, "demo.project.json");
  writeFileSync(
    projFile,
    JSON.stringify(
      {
        Title: "Demo",
        Org: "radian",
        Ident: "demo",
        Assets: "assets",
        ServerList: { Servers: ["http://{host}:7777"], PublishedServers: ["https://game.example.com"] },
        LoadingScreen: {
          Title: "Demo",
          Logo: "ui/demo_logo.png",
          Background: "ui/loading/backdrop.jpg",
          Font: "Roboto",
          Eyebrow: "#ui.early_access.tag",
        },
        Metadata: { StartupScene: "scenes/main.scene" },
      },
      null,
      2,
    ),
  );
  return readProject(projFile);
}

const vast = makeFixtureProject();

/** The config JSON inside generated markup. */
function configOf(html: string): Record<string, any> {
  const match = new RegExp(`id="${BOOT_CONFIG_ELEMENT}">([\\s\\S]*?)</script>`).exec(html);
  return JSON.parse(match![1]);
}

describe("boot screen markup", () => {
  it("writes the project look, its phrases in every language and the inline script", async () => {
    const { head, body, config } = await bootScreenHtml(vast, { versioned: true });
    expect(head).toContain("vast-boot-style");
    // No Icon set: an empty tab icon, so the browser never asks for a /favicon.ico the build does not have.
    expect(head).toContain(`<link rel="icon" href="data:,">`);
    expect(head).toMatch(/@font-face\{font-family:"Roboto";font-weight:400/);
    expect(body).toContain("<script>");
    expect(body).not.toMatch(/<\/script>[\s\S]*<\/script>[\s\S]*<\/script>/);
    const screen = config.screen as Record<string, any>;
    expect(screen.logo).toMatch(/^\/assets\/ui\/demo_logo\.png\?v=[0-9a-f]{12}$/);
    expect(screen.background).toMatch(/^\/assets\/ui\/loading\/backdrop\.jpg\?v=/);
    const phrases = config.phrases as Record<string, Record<string, string>>;
    expect(Object.keys(phrases)).toEqual(expect.arrayContaining(["en", "de", "ru"]));
    expect(phrases.en["boot.status.code"]).toBe("Downloading Game Code");
    expect(phrases.de["ui.early_access.tag"]).toBeTruthy();
    expect(configOf(body).screen.title).toBe("Demo");
  });

  it("rewrites the config inside built markup", () => {
    const html = `<body><script type="application/json" id="${BOOT_CONFIG_ELEMENT}">{"build":"build","packs":null}</script></body>`;
    const out = rewriteBootConfig(html, (config) => (config.build = "1.2.3"));
    expect(configOf(out).build).toBe("1.2.3");
  });
});

describe("publish step", () => {
  it("hashes the manifest, packs text assets per language and writes the service worker and cache rules", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vast-publish-"));
    const assets = join(dir, "assets");
    const files: Record<string, string> = {
      "prefabs/ship.prefab": "{\"RootObject\":{}}",
      "models/ship.model": "{\"mesh\":\"models/ship.glb\"}",
      "data/galaxy.json": "{\"systems\":[]}",
      "localization/en/ui.json": "{\"a\":\"A\"}",
      "localization/de/ui.json": "{\"a\":\"Ä\"}",
      "ui/icon.png": "png-bytes",
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(assets, path, ".."), { recursive: true });
      writeFileSync(join(assets, path), text);
    }
    writeFileSync(join(assets, "manifest.json"), JSON.stringify({ assets: Object.keys(files).map((path) => ({ path, type: "x", source: "s" })) }));
    const { body } = await bootScreenHtml(vast, { build: "build", scripts: [{ url: "/static/index-abc.js", bytes: 10, kind: "entry" }] });
    writeFileSync(join(dir, "index.html"), `<html><head></head><body>${body}</body></html>`);

    const result = await finalizeClientBuild({ clientDir: dir, project: vast, version: "2026.01.01-000000", log: () => {}, compress: false, connect: ["https://vastmmo.test", "not-a-url"] });
    const manifest = JSON.parse(readFileSync(join(assets, "manifest.json"), "utf8"));
    expect(manifest.assets[0]).toEqual({ path: "prefabs/ship.prefab", size: 17, hash: expect.stringMatching(/^[0-9a-f]{12}$/) });

    const packs = readdirSync(join(assets, "_packs"));
    const boot = JSON.parse(readFileSync(join(assets, result.bootPack.file), "utf8"));
    expect(Object.keys(boot.files).sort()).toEqual(["data/galaxy.json", "localization/en/ui.json", "manifest.json", "models/ship.model", "prefabs/ship.prefab"]);
    expect(packs.some((p) => p.startsWith("localization-de."))).toBe(true);

    const config = configOf(readFileSync(join(dir, "index.html"), "utf8"));
    expect(config.build).toBe("2026.01.01-000000");
    expect(config.packs.boot.url).toBe(`assets/${result.bootPack.file}`);
    expect(config.serviceWorker).toBe("sw.js");
    const sw = readFileSync(join(dir, "sw.js"), "utf8");
    expect(sw).toContain("static/index-abc.js");
    expect(sw).toContain(result.bootPack.file);
    expect(existsSync(join(dir, "_headers"))).toBe(true);
    // The Content-Security-Policy: on the document only, with the inline loader hashed and the backend and the
    // project's published servers in connect-src.
    const headers = readFileSync(join(dir, "_headers"), "utf8");
    const rules = headers.split("\n").reduce<Record<string, string[]>>((out, line) => {
      if (line.startsWith("/")) out[line] = [];
      else if (/^\s/.test(line)) out[Object.keys(out).at(-1)!].push(line.trim());
      return out;
    }, {});
    const policy = rules["/index.html"].find((line) => line.startsWith("Content-Security-Policy: "))!.slice("Content-Security-Policy: ".length);
    expect(rules["/"].some((line) => line.startsWith("Content-Security-Policy: "))).toBe(true);
    expect(rules["/*"].some((line) => line.startsWith("Content-Security-Policy"))).toBe(false);
    expect(rules["/static/*"].some((line) => line.startsWith("Content-Security-Policy"))).toBe(false);
    expect(policy).toMatch(/script-src 'self' 'wasm-unsafe-eval' 'sha256-[A-Za-z0-9+/=]+'/);
    expect(policy).toContain("connect-src 'self' https://vastmmo.test https://game.example.com");
    expect(policy).toContain("frame-ancestors 'none'");
    const html = readFileSync(join(dir, "index.html"), "utf8");
    const loader = /<script>([\s\S]*?)<\/script>/.exec(html)![1];
    expect(policy).toContain(`'sha256-${createHash("sha256").update(loader).digest("base64")}'`);
    expect(existsSync(join(dir, "desktop-manifest.json"))).toBe(true);
    const desktopManifest = JSON.parse(readFileSync(join(dir, "desktop-manifest.json"), "utf8"));
    expect(desktopManifest.version).toBe(1);
    expect(desktopManifest.build).toBe("2026.01.01-000000");
    expect(desktopManifest.ident).toBe("radian.demo");
    expect(desktopManifest.title).toBe("Demo");
    const desktopPaths = desktopManifest.files.map((f: { path: string }) => f.path);
    expect(desktopPaths).toContain("index.html");
    expect(desktopPaths).toContain(`assets/${result.bootPack.file}`);
    expect(desktopPaths).not.toContain("sw.js");
    expect(desktopPaths).not.toContain("_headers");
    expect(desktopPaths).not.toContain("desktop-manifest.json");
    expect(desktopManifest.files[0].sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("drops what the client never fetches and lists every file it can for the content install", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vast-install-"));
    const assets = join(dir, "assets");
    const files: Record<string, string> = {
      "prefabs/ship.prefab": "{}",
      "models/ship.model": "{}",
      "models/ship.glb": "source-mesh",
      "models/ship_color.png": "source-texture",
      "shaders/complex.shader": "shader source",
      "sound/hit.mp3": "mp3-bytes",
      "ui/items/gun.png": "big-icon",
      "ui/logo.png": "logo",
      "localization/en/ui.json": "{}",
      "_compiled/t/abc.ktx2": "ktx2",
      "_compiled/m/def.glb": "glb",
      "_compiled/i/123.png": "icon",
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(assets, path, ".."), { recursive: true });
      writeFileSync(join(assets, path), text);
    }
    writeFileSync(join(assets, "_compiled/manifest.json"), JSON.stringify({
      version: 1,
      textures: { "models/ship_color.png": { file: "_compiled/t/abc.ktx2", bytes: 4 } },
      meshes: { "models/ship.glb": { file: "_compiled/m/def.glb", bytes: 3 } },
      images: { "ui/items/gun.png": { file: "_compiled/i/123.png", width: 1, height: 1, bytes: 4 } },
    }));
    const listed = Object.keys(files).filter((path) => !path.startsWith("_compiled/"));
    writeFileSync(join(assets, "manifest.json"), JSON.stringify({ assets: listed.map((path) => ({ path })) }));
    mkdirSync(join(dir, "static"));
    writeFileSync(join(dir, "static/index-abc.js"), "entry");
    writeFileSync(join(dir, "static/lazy-def.js"), "chunk");
    writeFileSync(join(dir, "static/lazy-def.js.map"), "map");
    const { body } = await bootScreenHtml(vast, { build: "build", scripts: [{ url: "/static/index-abc.js", bytes: 5, kind: "entry" }] });
    writeFileSync(join(dir, "index.html"), `<html><head></head><body>${body}</body></html>`);

    const result = await finalizeClientBuild({ clientDir: dir, project: vast, version: "2026.01.01-000000", log: () => {}, compress: false });

    // Sources replaced by compiled variants and shader sources are gone; UI sources stay (code may name them).
    expect(existsSync(join(assets, "models/ship.glb"))).toBe(false);
    expect(existsSync(join(assets, "models/ship_color.png"))).toBe(false);
    expect(existsSync(join(assets, "shaders/complex.shader"))).toBe(false);
    expect(existsSync(join(assets, "ui/items/gun.png"))).toBe(true);

    const list = JSON.parse(readFileSync(join(assets, result.install!.file), "utf8"));
    expect(list.cache).toBe("vast-radian.demo-assets");
    expect(list.assets.map(([path]: [string]) => path)).toEqual(["_compiled/i/123.png", "_compiled/m/def.glb", "_compiled/t/abc.ktx2", "sound/hit.mp3", "ui/logo.png"]);
    expect(list.assets.find(([path]: [string]) => path === "sound/hit.mp3")[1]).toBe(9);
    expect(list.static).toEqual([["static/lazy-def.js", 5]]);
    expect(result.install!.totalBytes).toBe(4 + 3 + 4 + 9 + 4 + 5);

    const config = configOf(readFileSync(join(dir, "index.html"), "utf8"));
    expect(config.install).toEqual({ url: `assets/${result.install!.file}`, bytes: result.install!.bytes, files: 6, totalBytes: result.install!.totalBytes, cache: "vast-radian.demo-assets" });
    const sw = readFileSync(join(dir, "sw.js"), "utf8");
    expect(sw).toContain(`request.headers.has("x-vast-install")`);
    expect(sw).toContain("/assets/_compiled/i/");
    expect(() => new Function(sw)).not.toThrow();
  });

  it("installs a UI source the stylesheets name by URL even when it has a compiled variant", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vast-install-css-"));
    const assets = join(dir, "assets");
    const files: Record<string, string> = { "ui/reticle.png": "reticle", "ui/items/gun.png": "big-icon", "_compiled/i/1.png": "r", "_compiled/i/2.png": "g" };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(assets, path, ".."), { recursive: true });
      writeFileSync(join(assets, path), text);
    }
    writeFileSync(join(assets, "_compiled/manifest.json"), JSON.stringify({ version: 1, textures: {}, meshes: {}, images: { "ui/reticle.png": { file: "_compiled/i/1.png", bytes: 1 }, "ui/items/gun.png": { file: "_compiled/i/2.png", bytes: 1 } } }));
    writeFileSync(join(assets, "manifest.json"), JSON.stringify({ assets: [{ path: "ui/reticle.png" }, { path: "ui/items/gun.png" }] }));
    mkdirSync(join(dir, "static"));
    // A panel's stylesheet: `background-image: url( "/ui/reticle.png" )` compiles to the source URL with its hash.
    writeFileSync(join(dir, "static/index-abc.css"), ".reticle{mask-image:url(/assets/ui/reticle.png?v=0123456789ab)}");
    const { body } = await bootScreenHtml(vast, { build: "build", scripts: [{ url: "/static/index-abc.css", bytes: 5, kind: "style" }] });
    writeFileSync(join(dir, "index.html"), `<html><head></head><body>${body}</body></html>`);

    const result = await finalizeClientBuild({ clientDir: dir, project: vast, version: "2026.01.01-000000", log: () => {}, compress: false });
    const list = JSON.parse(readFileSync(join(assets, result.install!.file), "utf8"));
    const paths = list.assets.map(([path]: [string]) => path);
    expect(paths).toContain("ui/reticle.png");
    expect(paths).not.toContain("ui/items/gun.png");
  });
});
