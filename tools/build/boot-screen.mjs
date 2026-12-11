import { build as esbuild, transform } from "esbuild";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { REPO_ROOT, contentHash } from "./project.mjs";
import { projectFonts } from "./styles.mjs";

/** The engine's boot screen sources (inline script, stylesheet, default phrases). */
const BUILD_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ENGINE_BOOT = join(REPO_ROOT, "packages", "engine", "src", "boot");
const ENGINE_BOOT = existsSync(REPO_ENGINE_BOOT) ? REPO_ENGINE_BOOT : join(BUILD_DIR, "vendor", "boot");

/** Version of the boot config; mirrors `BOOT_CONFIG_VERSION` in packages/engine/src/boot/boot-types.ts. */
export const BOOT_CONFIG_VERSION = 1;

/** Element id of the config JSON; mirrors `BOOT_CONFIG_ELEMENT`. */
export const BOOT_CONFIG_ELEMENT = "vast-boot-config";

/**
 * The engine's defaults for the project file's `LoadingScreen` block (Project Settings > Loading Screen): the engine's
 * loading overlay colours. Image paths are relative to the assets folder; text may be a `#token`.
 */
export const LOADING_SCREEN_DEFAULTS = {
  Title: "",
  Org: "",
  Logo: "",
  Icon: "",
  Background: "",
  Eyebrow: "",
  Headline: "",
  Body: "",
  Font: "",
  PublisherName: "",
  PublisherLogo: "",
  PublisherUrl: "",
  BackgroundColor: "#08090e",
  TextColor: "#eef1f6",
  SecondaryColor: "#8b93a3",
  AccentColor: "#3fc76a",
  AccentDeepColor: "#1d7a3d",
  CardColor: "rgba(26, 29, 37, 0.92)",
  DangerColor: "#ff5d6a",
};

/**
 * The project's `LoadingScreen` settings over the engine defaults.
 * @param {import("./index.d.ts").ProjectInfo} project
 * @returns {typeof LOADING_SCREEN_DEFAULTS}
 */
export function loadingScreenSettings(project) {
  const own = project.json.LoadingScreen;
  /** @type {Record<string, string>} */
  const settings = { ...LOADING_SCREEN_DEFAULTS };
  if (own && typeof own === "object") {
    for (const [key, value] of Object.entries(own))
      if (key in settings && typeof value === "string") settings[key] = value;
  }

  return /** @type {typeof LOADING_SCREEN_DEFAULTS} */ (settings);
}

/**
 * URL of an asset for the boot screen, with `?v=<hash>` when `versioned`; null when the setting is empty or the file is
 * missing.
 * @param {import("./index.d.ts").ProjectInfo} project
 * @param {string} path Asset-relative path.
 * @param {{ assetsBase: string, versioned: boolean }} options
 */
function assetUrl(project, path, options) {
  const clean = path.trim().replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  if (!clean)
    return null;

  const file = join(project.assets, clean);
  if (!existsSync(file))
    return null;

  const url = options.assetsBase + clean.split("/").map(encodeURIComponent).join("/");
  return options.versioned ? `${url}?v=${contentHash(file)}` : url;
}

/**
 * The resolved look (`BootScreenStyle`).
 * @param {import("./index.d.ts").ProjectInfo} project
 * @param {{ assetsBase: string, versioned: boolean }} options
 */
export function bootScreenStyle(project, options) {
  const s = loadingScreenSettings(project);
  return {
    title: s.Title || project.title,
    org: s.Org,
    logo: assetUrl(project, s.Logo, options),
    icon: assetUrl(project, s.Icon, options),
    background: assetUrl(project, s.Background, options),
    publisher: s.PublisherName || s.PublisherLogo ? { name: s.PublisherName, logo: assetUrl(project, s.PublisherLogo, options), url: /^https:\/\//.test(s.PublisherUrl) ? s.PublisherUrl : "" } : null,
    eyebrow: s.Eyebrow,
    headline: s.Headline,
    body: s.Body,
    font: s.Font,
    colors: {
      background: s.BackgroundColor,
      text: s.TextColor,
      secondary: s.SecondaryColor,
      accent: s.AccentColor,
      accentDeep: s.AccentDeepColor,
      card: s.CardColor,
      danger: s.DangerColor,
    },
  };
}

/**
 * Every phrase of one language folder, merged (`<assets>/localization/<code>/*.json`).
 * @param {string} folder
 * @returns {Record<string, string>}
 */
function readPhraseFolder(folder) {
  /** @type {Record<string, string>} */
  const table = {};
  if (!existsSync(folder))
    return table;

  for (const name of readdirSync(folder).sort()) {
    if (!name.endsWith(".json"))
      continue;

    try {
      const json = JSON.parse(readFileSync(join(folder, name), "utf8"));
      for (const [token, text] of Object.entries(json))
        if (typeof text === "string") table[token] = text;
    } catch {
      // A broken phrase file is the game's problem; the boot screen falls back to the engine's phrases.
    }
  }

  return table;
}

/**
 * The boot screen's phrases per language: the engine's `boot.*` defaults, the project's own `boot.*` overrides and
 * every `#token` the style uses, taken from the project's localization folders.
 * @param {import("./index.d.ts").ProjectInfo} project
 * @param {ReturnType<typeof bootScreenStyle>} style
 */
export function bootPhrases(project, style) {
  const engineFolder = join(ENGINE_BOOT, "phrases");
  const engineLanguages = readdirSync(engineFolder).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5));
  const projectFolder = join(project.assets, "localization");
  const projectLanguages = existsSync(projectFolder) ? readdirSync(projectFolder, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : [];
  const languages = projectLanguages.length > 0 ? projectLanguages : engineLanguages;
  const defaultLanguage = languages.includes("en") ? "en" : (languages[0] ?? "en");
  const used = [style.title, style.org, style.eyebrow, style.headline, style.body, style.publisher?.name ?? ""].filter((t) => typeof t === "string" && t.startsWith("#")).map((t) => t.slice(1));

  /** @type {Record<string, Record<string, string>>} */
  const phrases = {};
  for (const code of languages) {
    const engine = existsSync(join(engineFolder, `${code}.json`)) ? JSON.parse(readFileSync(join(engineFolder, `${code}.json`), "utf8")) : {};
    const own = readPhraseFolder(join(projectFolder, code));
    /** @type {Record<string, string>} */
    const table = { ...engine };
    for (const [token, text] of Object.entries(own))
      if (token.startsWith("boot.") || used.includes(token)) table[token] = text;

    phrases[code] = table;
  }

  return { languages, defaultLanguage, phrases };
}

/** The bundled inline script and minified stylesheet, rebuilt when their sources change. */
let inlineCache = { key: "", script: "", css: "" };

/** The boot script (bundled, minified IIFE) and stylesheet (minified). */
async function inlineSources() {
  const scriptFile = join(ENGINE_BOOT, "inline", "boot-inline.ts");
  const cssFile = join(ENGINE_BOOT, "inline", "boot.css");
  const typesFile = join(ENGINE_BOOT, "boot-types.ts");
  const key = [scriptFile, cssFile, typesFile].map((f) => statSync(f).mtimeMs).join("|");
  if (inlineCache.key === key)
    return inlineCache;

  const bundled = await esbuild({ entryPoints: [scriptFile], bundle: true, minify: true, format: "iife", target: "es2020", write: false, legalComments: "none" });
  const css = await transform(readFileSync(cssFile, "utf8"), { loader: "css", minify: true, target: "chrome113" });
  inlineCache = { key, script: bundled.outputFiles[0].text.trim(), css: css.code.trim() };
  return inlineCache;
}

/**
 * `@font-face` rules and preload links for the weights of the screen's font the screen uses, with the same URLs as
 * the game's own font rules so the files are fetched once.
 * @param {import("./index.d.ts").ProjectInfo} project
 * @param {string} family
 * @param {{ assetsBase: string, versioned: boolean }} options
 */
function bootFonts(project, family, options) {
  if (!family)
    return { faces: "", preloads: "" };

  const wanted = [400, 600, 700];
  const fonts = projectFonts(project.assets).filter((f) => f.info.family.toLowerCase() === family.toLowerCase() && !f.info.italic && wanted.includes(f.info.weight));
  let faces = "";
  let preloads = "";
  for (const font of fonts) {
    const url = options.assetsBase + font.url + (options.versioned ? `?v=${contentHash(font.file)}` : "");
    const format = font.file.toLowerCase().endsWith(".otf") ? "opentype" : "truetype";
    faces += `@font-face{font-family:${JSON.stringify(font.info.family)};font-weight:${font.info.weight};font-style:normal;font-display:swap;src:url(${JSON.stringify(url)}) format("${format}")}`;
    preloads += `<link rel="preload" href="${url}" as="font" type="font/${format === "opentype" ? "otf" : "ttf"}" crossorigin>`;
  }

  return { faces, preloads };
}

/** JSON safe inside a `<script>` element. */
function scriptJson(value) {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

/**
 * The boot screen's markup for index.html: `head` (its stylesheet, the font rules and preloads) and `body` (the config
 * JSON and the inline boot script), plus the config itself.
 * @param {import("./index.d.ts").ProjectInfo} project
 * @param {{ build?: string, scripts?: import("./index.d.ts").BootScriptRef[] | null, assetsBase?: string, versioned?: boolean }} [options]
 */
export async function bootScreenHtml(project, options = {}) {
  const assetsBase = options.assetsBase ?? "/assets/";
  const versioned = options.versioned ?? false;
  const style = bootScreenStyle(project, { assetsBase, versioned });
  const { languages, defaultLanguage, phrases } = bootPhrases(project, style);
  const { script, css } = await inlineSources();
  const fonts = bootFonts(project, style.font, { assetsBase, versioned });
  const config = {
    version: BOOT_CONFIG_VERSION,
    build: options.build ?? "dev",
    project: { title: project.title, ident: project.ident, fullIdent: `${project.org}.${project.ident}` },
    screen: style,
    phrases,
    languages,
    defaultLanguage,
    assets: assetsBase,
    packs: null,
    scripts: options.scripts ?? null,
    serviceWorker: null,
  };

  const background = style.background ? `<link rel="preload" href="${style.background}" as="image" fetchpriority="high">` : "";
  // The tab icon: Project Settings > Loading Screen > Icon, else an empty one so browsers do not ask for /favicon.ico.
  const icon = `<link rel="icon" href="${style.icon ? style.icon.replace(/"/g, "&quot;") : "data:,"}">`;
  const head = `${icon}<meta name="theme-color" content="${style.colors.background}"><style id="vast-boot-style">html,body{background:${style.colors.background}}${fonts.faces}${css}</style>${fonts.preloads}${background}`;
  const body = `<script type="application/json" id="${BOOT_CONFIG_ELEMENT}">${scriptJson(config)}</script><script>${script}</script>`;
  return { head, body, config };
}

/**
 * Replace the boot config in a built index.html (the publish step fills in packs, the service worker and the version).
 * @param {string} html
 * @param {(config: Record<string, any>) => void} change
 */
export function rewriteBootConfig(html, change) {
  const pattern = new RegExp(`(<script type="application/json" id="${BOOT_CONFIG_ELEMENT}">)([\\s\\S]*?)(</script>)`);
  const match = pattern.exec(html);
  if (!match)
    throw new Error("index.html has no boot config");

  const config = JSON.parse(match[2]);
  change(config);
  return html.slice(0, match.index) + match[1] + scriptJson(config) + match[3] + html.slice(match.index + match[0].length);
}
