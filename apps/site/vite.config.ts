import { defineConfig, type Plugin } from "vite";
import { brand } from "./src/brand.ts";

function injectBrandHtml(): Plugin {
  return {
    name: "engine-site:brand-html",
    transformIndexHtml(html) {
      return html
        .replace(/__BRAND_NAME__/g, brand.name)
        .replace(/__BRAND_TAGLINE__/g, brand.tagline);
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [injectBrandHtml()],
  oxc: {
    jsx: {
      runtime: "automatic",
      importSource: "preact",
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5185,
    strictPort: true,
  },
  build: {
    target: "es2022",
    outDir: "dist",
    emptyOutDir: true,
  },
});
