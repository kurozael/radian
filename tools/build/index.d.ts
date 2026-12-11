import type { Plugin } from "vite";

/** A project file resolved for the toolchain: absolute paths plus the raw JSON. */
export interface ProjectInfo {
  /** Absolute path of the `*.project.json` file. */
  file: string;
  /** Absolute project folder. */
  directory: string;
  /** The file as written. */
  json: Record<string, unknown> & { Title: string };
  /** Human-readable title. */
  title: string;
  /** Package ident. */
  ident: string;
  /** Owning organisation ident. */
  org: string;
  /** Absolute assets folder. */
  assets: string;
  /** Absolute code entry modules, null when the project has none of that kind. */
  code: { shared: string | null; client: string | null; server: string | null };
}

/** The repository root. */
export const REPO_ROOT: string;
/** Project opened when nothing else is asked for, relative to the repository root. */
export const DEFAULT_PROJECT: string;
/** Project files end in this. */
export const PROJECT_EXTENSION: string;
/** The id apps import the open project's code and settings from. */
export const PROJECT_MODULE: string;
/** Content types for files under a project's assets folder. */
export const ASSET_CONTENT_TYPES: Record<string, string>;
/** Shared resolve settings for workspace packages. */
export const vastResolve: { conditions: string[] };

/** Find the project file for a `*.project.json` path or a folder holding one. */
export function resolveProjectFile(input: string, cwd?: string): string;
/** Read a project file into absolute paths. */
export function readProject(file: string): ProjectInfo;
/** The project from `--project`, `VAST_PROJECT` or the default. */
export function projectFromEnvironment(options?: { argv?: readonly string[]; env?: Record<string, string | undefined>; cwd?: string }): ProjectInfo;
/** Repo-relative forward-slash path when inside the repository. */
export function displayPath(file: string): string;

/** Lowers TC39 decorators with esbuild before Vite's Oxc transform, keeping lowered fields as named stores. */
export function vastDecorators(): Plugin;
/** What {@link vastDecorators} does to one TypeScript file: esbuild's decorator lowering, then {@link inlineLoweredFields}. */
export function lowerDecorators(code: string, file: string): Promise<{ code: string; map: string }>;
/**
 * Rewrites esbuild's lowered instance fields (`__publicField(this, "name", value)`) in esbuild output to `this.name`
 * stores V8 can size objects for, with the helper's exact define semantics; null when there is nothing to rewrite.
 * Keeps every line in place. See `class-fields.mjs`.
 */
export function inlineLoweredFields(code: string): Promise<{ code: string; fields: number } | null>;
/** Whether `code` holds esbuild's field helpers and lowered instance fields {@link inlineLoweredFields} rewrites. */
export function hasLoweredFields(code: string): boolean;
/**
 * Loads a project's code through `virtual:vast-project`, with hotload in dev, and injects the game's boot screen into
 * index.html unless `bootScreen` is false (the editor).
 */
export function vastProject(project: ProjectInfo, options?: { entries?: Array<"shared" | "client" | "server">; bootScreen?: boolean }): Plugin;
/** Serves (and optionally copies) a project's assets folder at `/assets/`. */
export function projectAssets(dir: string, options?: { cacheControl?: string; copy?: boolean }): Plugin;
/**
 * Zero-config Vite plugin preset for standalone Radian games: discovers the local `*.project.json`,
 * lowers TC39 decorators, wires `virtual:vast-project` with hotload, compiles UI stylesheets/fonts,
 * and serves/copies `/assets/`.
 */
export function radian(options?: {
  project?: string | ProjectInfo;
  entries?: Array<"shared" | "client" | "server">;
  bootScreen?: boolean;
  copyAssets?: boolean;
  jsxImportSource?: string;
}): Plugin[];

/** The id apps import to register the project's fonts under their internal family names. */
export const FONTS_MODULE: string;
/** Engine UI stylesheets: Sass with absolute `@import` paths, the engine dialect on `.scss`, and project fonts. */
export function vastUi(project: ProjectInfo): Plugin;
/** PostCSS plugin applying the engine stylesheet dialect to `.scss` files (or those `include` accepts). */
export function panelCss(options?: { assetBase?: string; include?: (file: string) => boolean }): { postcssPlugin: string; Once(root: unknown, helpers: unknown): void };
/** Sass importer resolving the engine's absolute stylesheet paths against `roots`. */
export function panelImporter(roots: string[]): { findFileUrl(url: string): URL | null };
/** A font file's internal family name, weight, style and natural line height (a multiple of the font size). */
export function readFontInfo(data: Uint8Array): { family: string; weight: number; italic: boolean; lineHeight: number | null } | null;
/** `@font-face` rules for every font under a project's assets folder. */
export function projectFontFaces(assets: string, base?: string, options?: { versioned?: boolean }): string;

/** A file's content hash (12 hex digits of SHA-256), the version published asset URLs carry. */
export function contentHash(file: string): string;

/** A script or stylesheet of the bundle, for the boot loader. Mirrors `BootScriptRef` in the engine. */
export interface BootScriptRef {
  /** URL. */
  url: string;
  /** Bytes. */
  bytes: number;
  /** What it is. */
  kind: "entry" | "chunk" | "style";
}

/** The engine defaults of the project file's `LoadingScreen` block. */
export const LOADING_SCREEN_DEFAULTS: Record<string, string>;
/** Element id of the boot config JSON in index.html. */
export const BOOT_CONFIG_ELEMENT: string;
/** The project's `LoadingScreen` settings over the engine defaults. */
export function loadingScreenSettings(project: ProjectInfo): Record<string, string>;
/** The boot screen's resolved look (`BootScreenStyle`). */
export function bootScreenStyle(project: ProjectInfo, options: { assetsBase: string; versioned: boolean }): Record<string, unknown>;
/** The boot screen's phrases per language. */
export function bootPhrases(project: ProjectInfo, style: Record<string, unknown>): { languages: string[]; defaultLanguage: string; phrases: Record<string, Record<string, string>> };
/** The boot screen's head and body markup for index.html, and its config. */
export function bootScreenHtml(project: ProjectInfo, options?: { build?: string; scripts?: BootScriptRef[] | null; assetsBase?: string; versioned?: boolean }): Promise<{ head: string; body: string; config: Record<string, unknown> }>;
/** Change the boot config inside a built index.html. */
export function rewriteBootConfig(html: string, change: (config: Record<string, any>) => void): string;
/**
 * Publish-time steps for a client build: hashed manifest, packs, trimming what the client never fetches, the content
 * install list, boot config, service worker, cache rules, desktop manifest, precompression.
 */
export function finalizeClientBuild(options: { clientDir: string; project: ProjectInfo; version: string; log?: (line: string) => void; compress?: boolean; serviceWorker?: boolean; trimSources?: boolean; install?: boolean; connect?: readonly string[] }): Promise<{ bootPack: { file: string; bytes: number; files: number }; languagePacks: Record<string, { url: string; bytes: number }>; assets: number; install: { file: string; bytes: number; files: number; totalBytes: number; cache: string } | null; desktopManifest: { file: string; files: number; totalBytes: number } }>;

/**
 * The published client's Content-Security-Policy (`csp.mjs`): `html` is the final index.html (its inline loader is
 * hashed), `connect` the origins the client fetches from besides its own (the account backend, the game servers).
 */
export function clientContentSecurityPolicy(options?: { html?: string; connect?: readonly string[] }): string;
/** The security headers every published file gets, and the policy its HTML document gets on top. */
export function clientSecurityHeaders(csp: string): { every: string[]; document: string[] };
/** The http(s) origins among URLs or origins; a `{host}` server entry contributes its scheme instead. */
export function connectSources(values: readonly string[]): string[];
/** `'sha256-...'` sources for the inline scripts of a built index.html. */
export function inlineScriptHashes(html: string): string[];
/** A project's `ServerList.PublishedServers` when it names any, else `Servers`. */
export function projectServers(projectJson: Record<string, unknown> | null | undefined): string[];
