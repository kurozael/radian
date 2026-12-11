import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { contentHash } from "./project.mjs";
// Node strips this module's types natively (it sticks to erasable TypeScript), so the runtime and the build share
// one translator.
import { registerFontLineHeight, translateDeclaration, translateSelector } from "../../packages/engine/src/ui/css/panel-css.ts";

/** Sass deprecations engine stylesheets trip on purpose (`@import`, global colour functions, `/` division). */
const SILENCED = ["import", "global-builtin", "color-functions", "slash-div"];

/** The id apps import to register the project's fonts. */
export const FONTS_MODULE = "virtual:vast-ui-fonts";

/**
 * Sass importer for the engine's absolute stylesheet paths: `@import "/ui/theme.scss"` resolves against the project's
 * code folder (where ported `Code/` lives), then its assets. Also tries the lowercase and kebab-case spellings the
 * port uses for file names.
 * @param {string[]} roots Absolute folders "/" can mean, first match wins.
 */
export function panelImporter(roots) {
  return {
    findFileUrl(url) {
      if (!url.startsWith("/") || url.startsWith("//"))
        return null;

      const relativePath = url.slice(1);
      for (const root of roots) {
        for (const candidate of spellings(relativePath)) {
          const file = resolve(root, candidate);
          if (existsSync(file) && statSync(file).isFile())
            return pathToFileURL(file);
        }
      }

      return null;
    },
  };
}

/** A path as written, lowercased, and with a kebab-case file name (the ported layout), with and without `.scss`. */
function spellings(path) {
  const dir = dirname(path);
  const file = basename(path);
  const kebab = file.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/_/g, "-").toLowerCase();
  const names = [...new Set([file, file.toLowerCase(), kebab])];
  const out = [];
  for (const name of names) {
    const base = dir === "." ? name : `${dir}/${name}`;
    out.push(base, base.toLowerCase());
    if (!/\.s?css$/i.test(name))
      out.push(`${base}.scss`, `${base.toLowerCase()}.scss`);
  }

  return [...new Set(out)];
}

/**
 * The panel a stylesheet belongs to by the engine's naming rule, or null: `X.razor.scss` is loaded onto panel `X` (its class
 * file location plus `.scss`), whose element name is the class name lowercased. Ported sheets keep the rule in
 * kebab-case (`setting-slider.razor.scss` styles `settingslider`).
 * @param {string} file
 * @returns {string | null}
 */
export function panelScope(file) {
  const match = /([^/\\?]+)\.razor\.scss(\?|$)/i.exec(file);
  return match ? match[1].replace(/[-_]/g, "").toLowerCase() : null;
}

/**
 * The indexes of the characters of a selector that `isSeparator` accepts outside parentheses, brackets and strings.
 * @param {string} text
 * @param {(c: string) => boolean} isSeparator
 * @returns {number[]}
 */
function topLevel(text, isSeparator) {
  const found = [];
  let depth = 0;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\")
        i++;
      else if (c === quote)
        quote = "";
      continue;
    }

    if (c === "\"" || c === "'")
      quote = c;
    else if (c === "(" || c === "[")
      depth++;
    else if (c === ")" || c === "]")
      depth--;
    else if (depth === 0 && isSeparator(c))
      found.push(i);
  }

  return found;
}

/**
 * Restrict a selector to elements inside panel `tag` (or the panel itself), as the engine applies a panel's stylesheet:
 * `:where(tag, tag *)` joins the subject compound of each selector (before a pseudo-element), so specificity and
 * source order are unchanged and ancestors outside the panel may still match (`.dark .title` themes from outside).
 * @param {string} selector A translated selector list.
 * @param {string} tag The panel's element name.
 */
export function scopeSelector(selector, tag) {
  const where = `:where(${tag}, ${tag} *)`;
  const commas = topLevel(selector, (c) => c === ",");
  const pieces = [];
  let start = 0;
  for (const end of [...commas, selector.length]) {
    const complex = selector.slice(start, end).trim();
    start = end + 1;
    if (!complex)
      continue;

    const combinators = topLevel(complex, (c) => c === " " || c === ">" || c === "+" || c === "~");
    const subject = combinators.length > 0 ? combinators[combinators.length - 1] + 1 : 0;
    const compound = complex.slice(subject);
    const pseudo = topLevel(compound, (c) => c === ":").find((i) => compound[i + 1] === ":");
    const at = pseudo === undefined ? compound.length : pseudo;
    pieces.push(complex.slice(0, subject) + compound.slice(0, at) + where + compound.slice(at));
  }

  return pieces.join(", ");
}

/**
 * PostCSS plugin applying the engine dialect to compiled `.scss` stylesheets (see the engine's `ui/css/panel-css.ts`):
 * selectors lowercased with runtime pseudo-classes, engine properties translated, absolute asset URLs pointed at the
 * asset server, and `background-image-tint` turned into a mask of the rule's image over the tint colour. A panel's
 * own sheet (`X.razor.scss`, see {@link panelScope}) is scoped to that panel and its descendants, as the engine loads it
 * onto the panel; other sheets (themes, sheets loaded on the root) stay global. Plain `.css` files (the editor, the
 * engine's own base sheet) are left alone.
 * @param {{ assetBase?: string, include?: (file: string) => boolean, scopePanels?: boolean }} [options]
 */
export function panelCss(options = {}) {
  const assetBase = options.assetBase ?? "/assets/";
  const include = options.include ?? ((file) => /\.scss(\?|$)/i.test(file));
  const scopePanels = options.scopePanels ?? true;

  return {
    postcssPlugin: "vast-panel-css",
    Once(root, { result }) {
      const file = root.source?.input?.file ?? result.opts.from ?? "";
      if (!include(file))
        return;

      const fileId = createHash("sha1").update(file).digest("hex").slice(0, 6);
      const scope = scopePanels ? panelScope(file) : null;
      let rule = 0;
      const assetUrl = (path) => assetBase + path;

      root.walkRules((node) => {
        const parent = node.parent;
        if (parent && parent.type === "atrule" && /keyframes$/i.test(parent.name))
          return;

        node.selector = translateSelector(node.selector);
        if (scope)
          node.selector = scopeSelector(node.selector, scope);
        const ruleId = `${fileId}${(rule++).toString(36)}`;

        let tinted = false;
        node.each((child) => {
          if (child.type !== "decl")
            return;

          const pairs = translateDeclaration(child.prop.toLowerCase(), child.important ? `${child.value} !important` : child.value, { assetUrl, ruleId });
          if (pairs.length === 1 && pairs[0][0] === child.prop && pairs[0][1] === child.value)
            return;

          if (child.prop.toLowerCase() === "background-image-tint" || child.prop.toLowerCase() === "background-tint")
            tinted = true;

          for (const [prop, value] of pairs) {
            const important = / !important$/.test(value);
            child.cloneBefore({ prop, value: important ? value.slice(0, -" !important".length) : value, important });
          }

          child.remove();
        });

        if (tinted)
          maskTintedImage(node);
      });
    },
  };
}

panelCss.postcss = true;

/**
 * A rule with `background-image-tint` and its own `background-image: url(...)`: draw the image as a mask over the
 * tint colour (exact for white images, which is what engine UIs tint), copying the image's size, position and repeat.
 */
function maskTintedImage(rule) {
  let image = null;
  rule.each((child) => {
    if (child.type === "decl" && child.prop === "background-image" && /url\(/i.test(child.value))
      image = child;
  });

  if (!image)
    return;

  const copies = { "background-size": "mask-size", "background-position": "mask-position", "background-repeat": "mask-repeat" };
  rule.each((child) => {
    if (child.type === "decl" && copies[child.prop])
      rule.append({ prop: copies[child.prop], value: child.value });
  });

  rule.append({ prop: "mask-image", value: image.value });
  image.value = "none";
}

/**
 * Read a TrueType/OpenType file's family name, weight and style from its `name` and `OS/2` tables, the way engine
 * registers fonts by their internal family name, and its natural line height as a multiple of the font size (what
 * the engine's text layout reads through Skia on DirectWrite: the OS/2 typographic ascent, descent and gap when the font
 * sets USE_TYPO_METRICS, else the Windows ascent and descent plus whatever gap the hhea metrics add; null when the
 * tables are missing).
 * @param {Buffer} data
 * @returns {{ family: string, weight: number, italic: boolean, lineHeight: number | null } | null}
 */
export function readFontInfo(data) {
  if (data.length < 12)
    return null;

  const tables = data.readUInt16BE(4);
  let nameTable = -1;
  let os2Table = -1;
  let headTable = -1;
  let hheaTable = -1;
  for (let i = 0; i < tables; i++) {
    const record = 12 + i * 16;
    if (record + 16 > data.length)
      return null;

    const tag = data.toString("latin1", record, record + 4);
    const offset = data.readUInt32BE(record + 8);
    if (tag === "name")
      nameTable = offset;
    else if (tag === "OS/2")
      os2Table = offset;
    else if (tag === "head")
      headTable = offset;
    else if (tag === "hhea")
      hheaTable = offset;
  }

  if (nameTable < 0)
    return null;

  const count = data.readUInt16BE(nameTable + 2);
  const stringBase = nameTable + data.readUInt16BE(nameTable + 4);
  /** @type {Record<number, string>} */
  const names = {};
  for (let i = 0; i < count; i++) {
    const record = nameTable + 6 + i * 12;
    const platform = data.readUInt16BE(record);
    const nameId = data.readUInt16BE(record + 6);
    const length = data.readUInt16BE(record + 8);
    const offset = stringBase + data.readUInt16BE(record + 10);
    if (nameId !== 1 && nameId !== 16)
      continue;

    let text;
    if (platform === 3 || platform === 0) {
      text = "";
      for (let j = 0; j + 1 < length; j += 2)
        text += String.fromCharCode(data.readUInt16BE(offset + j));
    } else if (platform === 1) {
      text = data.toString("latin1", offset, offset + length);
    } else {
      continue;
    }

    if (!names[nameId] || platform === 3)
      names[nameId] = text;
  }

  const family = names[16] ?? names[1];
  if (!family)
    return null;

  let weight = 400;
  let italic = false;
  if (os2Table >= 0) {
    weight = data.readUInt16BE(os2Table + 4);
    italic = (data.readUInt16BE(os2Table + 62) & 1) !== 0;
  }

  return { family, weight, italic, lineHeight: fontLineHeightOf(data, headTable, hheaTable, os2Table) };
}

/**
 * A font's natural line height over its units per em, from the `head`, `hhea` and `OS/2` tables (see
 * {@link readFontInfo}), rounded to four decimals.
 * @param {Buffer} data
 * @param {number} head
 * @param {number} hhea
 * @param {number} os2
 * @returns {number | null}
 */
function fontLineHeightOf(data, head, hhea, os2) {
  if (head < 0 || hhea < 0 || os2 < 0 || os2 + 78 > data.length)
    return null;

  const unitsPerEm = data.readUInt16BE(head + 18);
  if (!unitsPerEm)
    return null;

  const useTypoMetrics = (data.readUInt16BE(os2 + 62) & 0x80) !== 0;
  let height;
  if (useTypoMetrics) {
    height = data.readInt16BE(os2 + 68) - data.readInt16BE(os2 + 70) + data.readInt16BE(os2 + 72);
  } else {
    const win = data.readUInt16BE(os2 + 74) + data.readUInt16BE(os2 + 76);
    const hheaHeight = data.readInt16BE(hhea + 4) - data.readInt16BE(hhea + 6) + data.readInt16BE(hhea + 8);
    height = win + Math.max(0, hheaHeight - win);
  }

  return height > 0 ? Math.round((height / unitsPerEm) * 10000) / 10000 : null;
}

/**
 * Every font file under the project's assets with its {@link readFontInfo} and lowercase asset path (files differing
 * only in case are listed once).
 * @param {string} assets Absolute assets folder.
 * @returns {Array<{ file: string, url: string, info: { family: string, weight: number, italic: boolean, lineHeight: number | null } }>}
 */
export function projectFonts(assets) {
  const files = [];
  const walk = (dir) => {
    if (!existsSync(dir))
      return;

    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith("."))
        continue;

      const path = join(dir, entry.name);
      if (entry.isDirectory())
        walk(path);
      else if (/\.(ttf|otf)$/i.test(entry.name))
        files.push(path);
    }
  };

  walk(assets);
  const seen = new Set();
  const fonts = [];
  for (const file of files.sort((a, b) => (a === a.toLowerCase() ? -1 : 0) - (b === b.toLowerCase() ? -1 : 0))) {
    const url = relative(assets, file).split(sep).join("/");
    if (seen.has(url.toLowerCase()))
      continue;

    seen.add(url.toLowerCase());
    let info = null;
    try {
      info = readFontInfo(readFileSync(file));
    } catch {
      info = null;
    }

    if (info)
      fonts.push({ file, url: url.toLowerCase(), info });
  }

  return fonts;
}

/**
 * `@font-face` rules for every font file under the project's assets, named by each font's internal family (engine
 * registers any .ttf/.otf under Assets this way).
 * @param {string} assets Absolute assets folder.
 * @param {string} base URL the assets are served from.
 * @param {{ versioned?: boolean }} [options] `versioned` adds each file's content hash (`?v=`), as published builds do.
 */
export function projectFontFaces(assets, base = "/assets/", options = {}) {
  return projectFonts(assets).map(({ file, url, info }) => {
    const format = extname(file).toLowerCase() === ".otf" ? "opentype" : "truetype";
    const src = base + url + (options.versioned ? `?v=${contentHash(file)}` : "");
    return `@font-face { font-family: ${JSON.stringify(info.family)}; font-weight: ${info.weight}; font-style: ${info.italic ? "italic" : "normal"}; font-display: swap; src: url(${JSON.stringify(src)}) format("${format}"); }`;
  }).join("\n");
}

/**
 * Each project font family's natural line height (see {@link readFontInfo}), taken from its regular upright file
 * when it has one and registered with the stylesheet translator, so `font-family` declarations carry it.
 * @param {string} assets Absolute assets folder.
 * @returns {Record<string, number>}
 */
export function registerProjectFontLineHeights(assets) {
  /** @type {Record<string, number>} */
  const ratios = {};
  const distance = (/** @type {{ weight: number, italic: boolean }} */ info) => Math.abs(info.weight - 400) + (info.italic ? 1000 : 0);
  const fonts = projectFonts(assets).sort((a, b) => distance(a.info) - distance(b.info));
  for (const { info } of fonts) {
    if (info.lineHeight === null || Object.hasOwn(ratios, info.family))
      continue;

    ratios[info.family] = info.lineHeight;
    registerFontLineHeight(info.family, info.lineHeight);
  }

  return ratios;
}

/**
 * Engine UI stylesheets for a project: Sass with the engine's absolute `@import` paths, the dialect translation (see
 * {@link panelCss}) on `.scss` files, and `virtual:vast-ui-fonts`, which registers every font in the project's
 * assets under its internal family name. The project's font line heights are registered with the translator when
 * the plugin is created (for the stylesheets) and again by the fonts module (for inline styles at runtime).
 * @param {import("./index.d.ts").ProjectInfo} project
 * @returns {import("vite").Plugin}
 */
export function vastUi(project) {
  const codeRoots = [...new Set(Object.values(project.code).filter(Boolean).map((file) => dirname(file)))];
  const roots = [...codeRoots, project.directory, project.assets];
  const resolved = `\0${FONTS_MODULE}`;
  const lineHeights = registerProjectFontLineHeights(project.assets);
  // Builds version the font URLs by content, like every published asset URL, so hosts can cache them forever.
  let versioned = false;

  return {
    name: "vast:ui",
    configResolved(config) {
      versioned = config.command === "build";
    },
    config() {
      return {
        css: {
          preprocessorOptions: {
            scss: { api: "modern-compiler", importers: [panelImporter(roots)], silenceDeprecations: SILENCED },
          },
          postcss: { plugins: [panelCss()] },
        },
      };
    },
    resolveId(id) {
      return id === FONTS_MODULE ? resolved : null;
    },
    load(id) {
      if (id !== resolved)
        return null;

      const css = projectFontFaces(project.assets, "/assets/", { versioned });
      return `import { registerFontLineHeight } from "@radian/engine/client";
const style = document.createElement("style");
style.dataset.vastFonts = "";
style.textContent = ${JSON.stringify(css)};
document.head.appendChild(style);
for (const [family, ratio] of Object.entries(${JSON.stringify(lineHeights)}))
  registerFontLineHeight(family, ratio);
export default ${JSON.stringify(css)};
`;
    },
  };
}
