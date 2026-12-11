// Off-thread module customization hooks (module.register) for Node versions without module.registerHooks; see
// register.mjs. Also holds the source filter both hook kinds share.
import { inlineLoweredFieldsWith, loadFieldParser } from "./class-fields.mjs";

/** Sources the hooks rewrite: TypeScript outside node_modules. */
const TYPESCRIPT = /\.[cm]?tsx?$/;

/**
 * A loaded module's result with its lowered fields rewritten, or the result unchanged when it is not compiled
 * TypeScript of this repository or holds none.
 * @template {{ source?: string | ArrayBuffer | ArrayBufferView | null }} R
 * @param {string} url The module's URL.
 * @param {R} result What the next hook returned.
 * @param {(code: string) => { code: string } | null} rewrite
 * @returns {R}
 */
export function rewriteLoadedSource(url, result, rewrite) {
  const path = url.split("?")[0];
  if (result.source == null || !TYPESCRIPT.test(path) || path.includes("/node_modules/"))
    return result;

  const source = typeof result.source === "string" ? result.source : new TextDecoder().decode(result.source);
  const fields = rewrite(source);
  return fields === null ? result : { ...result, source: fields.code };
}

/**
 * Node's off-thread `load` hook.
 * @param {string} url
 * @param {object} context
 * @param {(url: string, context?: object) => Promise<{ format?: string, source?: string | ArrayBuffer | ArrayBufferView | null }>} nextLoad
 */
export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  const parse = await loadFieldParser();
  return rewriteLoadedSource(url, result, (code) => inlineLoweredFieldsWith(code, parse));
}
