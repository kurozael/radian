export interface BrandConfig {
  id: string;
  name: string;
  wordmark: string;
  tagline: string;
  shortDesc: string;
  npmScope: string;
  enginePkg: string;
  netPkg: string;
  entitiesPkg: string;
  editorPkg: string;
  cliCommand: string;
  githubOrg: string;
  githubRepo: string;
  githubUrl: string;
  siteUrl: string;
  editorUrl: string;
  docsUrl: string;
  license: string;
  accentPrimary: string;
  accentSecondary: string;
}

/**
 * Brand configuration presets.
 * Radian is the active engine brand, styled directly to match apps/editor/src/ui/editor.css.
 */
export const BRAND_PRESETS = {
  radian: {
    id: "radian",
    name: "Radian",
    wordmark: "RADIAN",
    tagline: "Native WebGPU 3D Engine & Browser Editor",
    shortDesc:
      "Open-source TypeScript & WebGPU engine with Forward+ HDR lighting, a zero-install browser editor, authoritative WebRTC multiplayer, and one-click multi-platform publishing.",
    npmScope: "@radianengine",
    enginePkg: "@radianengine/engine",
    netPkg: "@radianengine/net",
    entitiesPkg: "@radianengine/entities",
    editorPkg: "@radianengine/editor",
    cliCommand: "npx create-radian@latest my-game",
    githubOrg: "kurozael",
    githubRepo: "kurozael/radian",
    githubUrl: "https://github.com/kurozael/radian",
    siteUrl: "https://radianengine.com",
    editorUrl: "/editor/",
    docsUrl: "/docs",
    license: "MIT",
    accentPrimary: "#e5a340",
    accentSecondary: "#3dd68c",
  },
  helios: {
    id: "helios",
    name: "Helios",
    wordmark: "HELIOS",
    tagline: "HDR WebGPU Engine & Live Browser Editor",
    shortDesc:
      "Open-source TypeScript & WebGPU engine built for high-dynamic-range worlds, browser-native scene authoring, and authoritative multiplayer.",
    npmScope: "@helios",
    enginePkg: "@helios/engine",
    netPkg: "@helios/net",
    entitiesPkg: "@helios/entities",
    editorPkg: "@helios/editor",
    cliCommand: "npx create-helios@latest my-game",
    githubOrg: "helios-engine",
    githubRepo: "helios-engine/helios",
    githubUrl: "https://github.com/helios-engine/helios",
    siteUrl: "https://heliosengine.dev",
    editorUrl: "/editor/",
    docsUrl: "#docs",
    license: "MIT",
    accentPrimary: "#e5a340",
    accentSecondary: "#3dd68c",
  },
  verge: {
    id: "verge",
    name: "Verge",
    wordmark: "VERGE",
    tagline: "WebGPU Game Engine for Persistent 3D Worlds",
    shortDesc:
      "Open-source TypeScript & WebGPU engine with a zero-install browser editor, clustered HDR lighting, and authoritative WebRTC netcode.",
    npmScope: "@verge",
    enginePkg: "@verge/engine",
    netPkg: "@verge/net",
    entitiesPkg: "@verge/entities",
    editorPkg: "@verge/editor",
    cliCommand: "npx create-verge@latest my-game",
    githubOrg: "verge-engine",
    githubRepo: "verge-engine/verge",
    githubUrl: "https://github.com/verge-engine/verge",
    siteUrl: "https://vergeengine.dev",
    editorUrl: "/editor/",
    docsUrl: "#docs",
    license: "MIT",
    accentPrimary: "#e5a340",
    accentSecondary: "#3dd68c",
  },
} as const satisfies Record<string, BrandConfig>;

export type BrandId = keyof typeof BRAND_PRESETS;

export const ACTIVE_BRAND_ID: BrandId = "radian";

export const brand: BrandConfig = BRAND_PRESETS[ACTIVE_BRAND_ID];
