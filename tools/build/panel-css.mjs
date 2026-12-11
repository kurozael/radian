import { existsSync } from "node:fs";

const monorepoSource = new URL("../../packages/engine/src/ui/css/panel-css.ts", import.meta.url);
const vendorSource = new URL("./vendor/panel-css.mjs", import.meta.url);

const mod = await import(existsSync(monorepoSource) ? monorepoSource.href : vendorSource.href);

export const registerFontLineHeight = mod.registerFontLineHeight;
export const translateDeclaration = mod.translateDeclaration;
export const translateSelector = mod.translateSelector;
