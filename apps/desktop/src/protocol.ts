import { existsSync, statSync } from "node:fs";
import path from "node:path";

/** Custom URL scheme the desktop shell serves local client files from. */
export const APP_SCHEME = "vast-app";

/** Canonical origin of the locally hosted client inside the desktop shell. */
export const APP_ORIGIN = `${APP_SCHEME}://app`;

/** Canonical origin of the built-in launcher/updater window inside the desktop shell. */
export const LAUNCHER_ORIGIN = `${APP_SCHEME}://launcher`;

/** Default OS custom URL scheme used for external browser sign-in callbacks (`vast://auth`). */
export const DEFAULT_AUTH_SCHEME = "vast";

/** Parsed browser sign-in callback delivered to the desktop shell via `<scheme>://auth?...`. */
export interface AuthDeepLink {
  /** Single-use authorization code to redeem against `/api/auth/desktop-exchange`. */
  readonly code?: string;
  /** Short machine-readable failure code when sign-in did not complete. */
  readonly error?: string;
}

/** Resolved file ready to stream back to the desktop BrowserWindow. */
export interface ResolvedAppFile {
  /** Absolute path on disk, verified to stay inside the client root. */
  readonly filePath: string;
  /** Content-Type header value for the file extension. */
  readonly contentType: string;
}

/** MIME types for the published client bundle, WASM modules, shaders and compiled assets. */
const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".ktx2": "image/ktx2",
  ".bin": "application/octet-stream",
  ".pack": "application/octet-stream",
};

/** Return the Content-Type header for a file path. */
export function mimeTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

/**
 * Safely map a URL path (from `vast-app://app/<path>`) to a file inside `clientDir`. Rejects path traversal and null
 * bytes, and falls back to `index.html` for extensionless SPA routes.
 */
export function resolveAppFile(clientDir: string, requestPathname: string): ResolvedAppFile | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPathname);
  } catch {
    return null;
  }

  if (decoded.includes("\0"))
    return null;

  const root = path.resolve(clientDir);
  const relative = decoded.replace(/^\/+/, "") || "index.html";
  const candidate = path.resolve(root, relative);
  const inside = candidate === root || candidate.startsWith(root + path.sep);
  if (!inside)
    return null;

  if (existsSync(candidate) && statSync(candidate).isFile())
    return { filePath: candidate, contentType: mimeTypeFor(candidate) };

  // SPA fallback only for extensionless navigation routes, never for missing assets.
  if (!path.extname(relative)) {
    const indexPath = path.join(root, "index.html");
    if (existsSync(indexPath) && statSync(indexPath).isFile())
      return { filePath: indexPath, contentType: mimeTypeFor(indexPath) };
  }

  return null;
}

/**
 * Whether `rawUrl` is on the app's own origin, `appUrl` being the entry page (`vast-app://app/` or a dev server URL).
 * Node's URL parser gives every non-special scheme (`vast-app:`, but also `file:`, `data:` and `javascript:`) the
 * opaque origin `"null"`, so comparing `.origin` would let a compromised page navigate the game window to a local file
 * or a data URL; the scheme and host are compared instead.
 */
export function isSameAppOrigin(rawUrl: string, appUrl: string): boolean {
  let candidate: URL;
  let app: URL;
  try {
    candidate = new URL(rawUrl);
    app = new URL(appUrl);
  } catch {
    return false;
  }

  if (candidate.protocol !== app.protocol)
    return false;
  if (app.origin !== "null")
    return candidate.origin === app.origin;
  return app.host.length > 0 && candidate.host.toLowerCase() === app.host.toLowerCase();
}

/** Permissions the game window may be granted, and only for its own origin. */
const PERMITTED_PERMISSIONS: ReadonlySet<string> = new Set(["media", "pointerLock", "fullscreen", "clipboard-read", "clipboard-sanitized-write", "keyboardLock"]);

/**
 * Whether a renderer permission request is granted (Electron grants everything without a handler): only the app's own
 * origin ({@link isSameAppOrigin}), only the permissions the game uses, and for `media` the microphone alone (voice
 * chat), never the camera.
 */
export function isPermittedRequest(requestUrl: string, appUrl: string, permission: string, details: { mediaTypes?: readonly string[] } | undefined): boolean {
  if (!isSameAppOrigin(requestUrl, appUrl) || !PERMITTED_PERMISSIONS.has(permission))
    return false;
  if (permission === "media" && details?.mediaTypes?.some((type) => type !== "audio"))
    return false;
  return true;
}

/** True when `rawUrl` is a safe external web link (`http:` or `https:`) that may open in the OS browser. */
export function isAllowedExternalUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > 4096)
    return false;

  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Parse a `<scheme>://auth?code=...` or `<scheme>://auth?error=...` callback URL handed to the OS protocol handler.
 * Returns null for unrelated URLs or malformed query parameters.
 */
export function parseAuthDeepLink(rawUrl: string, scheme = DEFAULT_AUTH_SCHEME): AuthDeepLink | null {
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > 4096)
    return null;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== `${scheme.toLowerCase()}:`)
    return null;

  const host = parsed.hostname.toLowerCase();
  const cleanPath = parsed.pathname.replace(/^\/+|\/+$/g, "").toLowerCase();
  if (host !== "auth" && cleanPath !== "auth")
    return null;

  const code = parsed.searchParams.get("code")?.trim() ?? "";
  const error = parsed.searchParams.get("error")?.trim() ?? "";
  if (code && /^[A-Za-z0-9_-]{16,256}$/.test(code))
    return { code };
  if (error && /^[A-Za-z0-9_.-]{1,64}$/.test(error))
    return { error };

  return null;
}

/** Scan a process `argv` list for a matching `<scheme>://auth?...` deep link. */
export function findAuthDeepLink(argv: readonly string[], scheme = DEFAULT_AUTH_SCHEME): AuthDeepLink | null {
  for (const arg of argv) {
    const parsed = parseAuthDeepLink(arg, scheme);
    if (parsed)
      return parsed;
  }
  return null;
}
