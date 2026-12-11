// Serve a published client folder the way a production static host should, for testing builds locally:
//
//   node tools/build/serve-client.mjs <builds/<ident>/<version>/client> [--port 5202] [--host 127.0.0.1]
//     [--mbps 50 --latency 20]   shape every response to a shared link of that speed and round trip (measuring loads)
//     [--stats]                  GET /__serve/stats (add ?reset to zero it) reports requests and bytes sent
//
// Precompressed `.br` / `.gz` siblings by Accept-Encoding, `Cache-Control: immutable` for content-addressed and
// versioned URLs (`/static/`, `/assets/_compiled/{t,m,i}/`, `/assets/_packs/`, any `?v=`), `no-cache` for the page,
// the service worker and unversioned assets, ETags and 304s, and single byte ranges for streamed audio. The folder's
// `_headers` file (the publish step writes it: the security headers and the Content-Security-Policy) is applied the
// way Cloudflare Pages applies it, so a build is tested under the policy it ships with.
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { Transform } from "node:stream";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { port: { type: "string", default: "5202" }, host: { type: "string", default: "127.0.0.1" }, mbps: { type: "string", default: "0" }, latency: { type: "string", default: "0" }, stats: { type: "boolean", default: false } } });
const root = resolve(positionals[0] ?? ".");
if (!existsSync(join(root, "index.html"))) {
  console.error(`${root} has no index.html - pass a published client folder`);
  process.exit(2);
}

/** Content types by extension. */
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".prefab": "application/json",
  ".scene": "application/json",
  ".model": "application/json",
  ".mat": "application/json",
  ".sound": "application/json",
  ".item": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ktx2": "image/ktx2",
  ".glb": "model/gltf-binary",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

/** Bytes per millisecond of the shaped link, 0 for unshaped. */
const rate = (Number(values.mbps) * 1e6) / 8 / 1000;

/** Added before each response starts, in milliseconds (one round trip). */
const latency = Number(values.latency);

/** When the shaped link is next free (`performance.now()`), shared by every response like one downstream pipe. */
let linkFreeAt = 0;

/** Requests and bytes sent since the last reset. */
const stats = { requests: 0, bytes: 0, notModified: 0, byType: {}, byFile: {} };

/** A stream that passes bytes through the shared link at {@link rate}, counting them. */
function shaped(type, name) {
  return new Transform({
    transform(chunk, _encoding, done) {
      stats.bytes += chunk.byteLength;
      stats.byType[type] = (stats.byType[type] ?? 0) + chunk.byteLength;
      stats.byFile[name] = (stats.byFile[name] ?? 0) + chunk.byteLength;
      if (rate <= 0) {
        done(null, chunk);
        return;
      }

      const now = performance.now();
      linkFreeAt = Math.max(now, linkFreeAt) + chunk.byteLength / rate;
      setTimeout(() => done(null, chunk), Math.max(0, linkFreeAt - now));
    },
  });
}

/**
 * The `_headers` rules of the served folder (Netlify / Cloudflare Pages format): a path pattern line (`*` matches
 * anything) followed by indented `Name: value` lines. Cache-Control is left to the logic below, which matches them.
 * @returns {Array<{ pattern: RegExp, headers: Array<[string, string]> }>}
 */
function readHeaderRules(file) {
  if (!existsSync(file))
    return [];

  /** @type {Array<{ pattern: RegExp, headers: Array<[string, string]> }>} */
  const rules = [];
  let current = null;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim() || line.startsWith("#"))
      continue;

    if (!/^\s/.test(line)) {
      current = { pattern: new RegExp(`^${line.trim().replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`), headers: [] };
      rules.push(current);
      continue;
    }

    const colon = line.indexOf(":");
    if (current && colon > 0 && line.slice(0, colon).trim().toLowerCase() !== "cache-control")
      current.headers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
  }

  return rules;
}

const headerRules = readHeaderRules(join(root, "_headers"));
if (headerRules.length > 0)
  console.log(`Applying ${headerRules.length} rules from _headers`);

/** Add the `_headers` values for a path (a later rule wins on the same header). */
function applyHeaderRules(pathname, headers) {
  for (const rule of headerRules) {
    if (!rule.pattern.test(pathname))
      continue;

    for (const [name, value] of rule.headers)
      headers[name] = value;
  }
}

/** Whether a URL names content that never changes under it. */
function immutable(pathname, search) {
  return pathname.startsWith("/static/") || pathname.startsWith("/assets/_compiled/t/") || pathname.startsWith("/assets/_compiled/m/") || pathname.startsWith("/assets/_compiled/i/") || pathname.startsWith("/assets/_packs/") || /[?&]v=/.test(search);
}

const server = createServer((req, res) => {
  if (latency > 0)
    setTimeout(() => respond(req, res), latency);
  else
    respond(req, res);
});

/** Answer one request. */
function respond(req, res) {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (values.stats && url.pathname === "/__serve/stats") {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" }).end(JSON.stringify(stats));
    if (url.searchParams.has("reset"))
      Object.assign(stats, { requests: 0, bytes: 0, notModified: 0, byType: {}, byFile: {} });
    return;
  }

  stats.requests++;
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }

  if (pathname.endsWith("/"))
    pathname += "index.html";

  const file = resolve(root, `.${pathname}`);
  if (!(file === root || file.startsWith(root + sep)) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
    return;
  }

  const stat = statSync(file);
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const headers = {
    "Content-Type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
    "Cache-Control": immutable(url.pathname, url.search) ? "public, max-age=31536000, immutable" : "no-cache",
    ETag: etag,
    Vary: "Accept-Encoding",
    "Accept-Ranges": "bytes",
  };
  applyHeaderRules(url.pathname, headers);

  if (req.headers["if-none-match"] === etag) {
    stats.notModified++;
    stats.byFile[`304 ${url.pathname}`] = 0;
    res.writeHead(304, headers).end();
    return;
  }

  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (range) {
    const start = range[1] ? Number(range[1]) : Math.max(0, stat.size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
    if (start > end || start >= stat.size) {
      res.writeHead(416, { "Content-Range": `bytes */${stat.size}` }).end();
      return;
    }

    res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${stat.size}`, "Content-Length": end - start + 1 });
    if (req.method === "HEAD")
      res.end();
    else
      createReadStream(file, { start, end }).pipe(shaped(extname(file).toLowerCase(), url.pathname)).pipe(res);
    return;
  }

  const accepted = String(req.headers["accept-encoding"] ?? "");
  let body = file;
  for (const [encoding, suffix] of [["br", ".br"], ["gzip", ".gz"]]) {
    if (accepted.includes(encoding) && existsSync(file + suffix)) {
      body = file + suffix;
      headers["Content-Encoding"] = encoding;
      break;
    }
  }

  headers["Content-Length"] = statSync(body).size;
  res.writeHead(200, headers);
  if (req.method === "HEAD")
    res.end();
  else
    createReadStream(body).pipe(shaped(extname(file).toLowerCase(), url.pathname)).pipe(res);
}

server.listen(Number(values.port), values.host, () => console.log(`Serving ${root} at http://${values.host}:${values.port}/${rate > 0 ? ` shaped to ${values.mbps} Mbps, ${latency} ms` : ""}`));
