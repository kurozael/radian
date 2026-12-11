// Keeps lowered class fields as named stores in TypeScript run through tsx: a module load hook passes the
// JavaScript tsx compiled through inlineLoweredFields (class-fields.mjs), so tsx-run code (the dev server,
// benchmarks, tools) gets the same object layout as the Vite client and the server bundle. Import it after tsx,
// since the hook registered last runs first and so sees tsx's output:
//
//   node --import tsx --import @radianengine/build/register file.ts
//   tsx --import @radianengine/build/register file.ts
//
// tsx registers in-thread hooks (module.registerHooks) where Node has them, so this does too; on older Node both
// fall back to module.register's off-thread hooks (field-hooks.mjs).
import * as nodeModule from "node:module";
import { inlineLoweredFieldsWith, loadFieldParser } from "./class-fields.mjs";
import { rewriteLoadedSource } from "./field-hooks.mjs";

if (typeof nodeModule.registerHooks === "function") {
  const parse = await loadFieldParser();
  nodeModule.registerHooks({
    load(url, context, nextLoad) {
      return rewriteLoadedSource(url, nextLoad(url, context), (code) => inlineLoweredFieldsWith(code, parse));
    },
  });
} else {
  nodeModule.register("./field-hooks.mjs", import.meta.url);
}
