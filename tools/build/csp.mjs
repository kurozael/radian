// The published client's Content-Security-Policy (security audit WD-14). The game needs: its own scripts plus
// WebAssembly (`'wasm-unsafe-eval'`: Box3D and the Rust kernels) and the boot screen's inline loader (hashed, so no
// `'unsafe-inline'` for scripts); asset workers from its own origin; inline styles (the UI runtime writes element
// styles, the boot screen has a `<style>` block); images from its assets, `data:` (inline SVG icons) and `blob:`;
// fonts and audio from its assets; and `connect-src` for its own files, the account backend and the game servers'
// signaling hosts (`GET /status`, `POST /rtc/offer`, the join queue). WebRTC itself is not governed by CSP, Stripe
// Checkout opens in a tab of its own, and nothing is ever framed.
//
// The policy is delivered on the HTML document only (`/` and `/index.html` in `_headers`), never on `/static/*`: a
// dedicated worker takes its policy from its own script's response, and the asset worker builds the Basis transcoder
// with `new Function`, which `script-src` without `'unsafe-eval'` would refuse. With no policy of its own the worker
// runs unrestricted, which is what the page had before.
import { createHash } from "node:crypto";

/** Scripts whose `type` runs as JavaScript; data blocks (`application/json`) are never executed and need no hash. */
const SCRIPT_TYPES = new Set(["", "module", "text/javascript", "application/javascript"]);

/**
 * `'sha256-...'` sources for the inline scripts of a built index.html (the boot screen's loader), in document order.
 * The hash covers the exact text between the tags, as browsers compute it.
 * @param {string} html
 * @returns {string[]}
 */
export function inlineScriptHashes(html) {
  /** @type {string[]} */
  const out = [];
  for (const match of String(html).matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attributes = match[1];
    if (/\bsrc\s*=/i.test(attributes))
      continue;

    const type = (/\btype\s*=\s*["']([^"']*)["']/i.exec(attributes)?.[1] ?? "").trim().toLowerCase();
    if (!SCRIPT_TYPES.has(type))
      continue;

    out.push(`'sha256-${createHash("sha256").update(match[2], "utf8").digest("base64")}'`);
  }

  return out;
}

/**
 * The http(s) origins among `values` (URLs or origins; anything else is ignored), without duplicates, in order. A
 * server entry with `{host}` (the page's own host name on another port, so not `'self'`) contributes its scheme as a
 * source instead, since the host is only known on the page.
 * @param {readonly string[]} values
 * @returns {string[]}
 */
export function connectSources(values) {
  /** @type {string[]} */
  const out = [];
  const add = (source) => {
    if (!out.includes(source))
      out.push(source);
  };

  for (const value of values) {
    const text = String(value ?? "").trim();
    if (!text)
      continue;

    if (text.includes("{host}")) {
      const scheme = /^(https?):/i.exec(text)?.[1]?.toLowerCase();
      if (scheme)
        add(`${scheme}:`);
      continue;
    }

    try {
      const url = new URL(text);
      if (url.protocol === "http:" || url.protocol === "https:")
        add(url.origin);
    } catch {
      // Not a URL: a label, a key, a path.
    }
  }

  return out;
}

/**
 * The game servers a project's clients talk to: `ServerList.PublishedServers` when it names any, else `Servers`
 * (the same rule as the client's `ServerList.addresses`).
 * @param {Record<string, unknown> | null | undefined} projectJson
 * @returns {string[]}
 */
export function projectServers(projectJson) {
  const block = /** @type {{ Servers?: unknown, PublishedServers?: unknown } | undefined} */ (projectJson?.ServerList);
  const strings = (value) => (Array.isArray(value) ? value.filter((s) => typeof s === "string") : []);
  const published = strings(block?.PublishedServers);
  return published.length > 0 ? published : strings(block?.Servers);
}

/**
 * The policy for a built client.
 * @param {{ html?: string, connect?: readonly string[] }} [options] `html` is the final index.html (for the inline
 *   loader's hash); `connect` the origins the client fetches from besides its own: the account backend (every http(s)
 *   URL among the build's `VITE_*` values) and the project's game servers.
 * @returns {string}
 */
export function clientContentSecurityPolicy(options = {}) {
  const directives = [
    ["default-src", ["'self'"]],
    ["script-src", ["'self'", "'wasm-unsafe-eval'", ...inlineScriptHashes(options.html ?? "")]],
    ["worker-src", ["'self'"]],
    ["style-src", ["'self'", "'unsafe-inline'"]],
    ["img-src", ["'self'", "data:", "blob:"]],
    ["font-src", ["'self'"]],
    ["media-src", ["'self'"]],
    ["connect-src", ["'self'", ...connectSources(options.connect ?? [])]],
    ["object-src", ["'none'"]],
    ["base-uri", ["'self'"]],
    ["form-action", ["'self'"]],
    ["frame-src", ["'none'"]],
    ["frame-ancestors", ["'none'"]],
  ];
  return directives.map(([name, sources]) => `${name} ${sources.join(" ")}`).join("; ");
}

/**
 * The security headers every file of a published client gets, and the ones its HTML document gets on top (the policy).
 * Both `_headers` writers (the publish step and Deploy) put these in the same places.
 * @param {string} csp
 * @returns {{ every: string[], document: string[] }} `Name: value` lines
 */
export function clientSecurityHeaders(csp) {
  return {
    every: [
      "X-Content-Type-Options: nosniff",
      "Referrer-Policy: strict-origin-when-cross-origin",
      // The game is never framed: a framed copy could be clickjacked into sign-in or checkout clicks.
      "X-Frame-Options: DENY",
    ],
    document: [`Content-Security-Policy: ${csp}`],
  };
}
