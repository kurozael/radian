import type { SettingsTest } from "@radianengine/engine";
import { maskSecret } from "./secrets.ts";

/** What a Test Connection click reports. */
export interface ConnectionTestResult {
  /** The provider accepted the request. */
  ok: boolean;
  /** HTTP status, or 0 when the request never got an answer. */
  status: number;
  /** What happened, with any secret masked. */
  message: string;
  /** One line per check, for actions that check several things: passed, failed (with the fix) or a note (null). */
  checks?: Array<{ ok: boolean | null; label: string; detail: string }>;
}

/** `{a.b}` from a JSON value. */
function readPath(json: unknown, path: string): unknown {
  let node = json;
  for (const part of path.split(".")) {
    if (!node || typeof node !== "object")
      return undefined;

    node = (node as Record<string, unknown>)[part];
  }

  return node;
}

/** Replace every occurrence of a secret in provider text with its mask. */
function scrub(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets)
    if (secret.length >= 6)
      out = out.split(secret).join(maskSecret(secret));

  return out;
}

/**
 * Run one declared Test Connection request. `{field}` placeholders take the group's values; secret fields may only
 * appear in headers, never in the URL (it ends up in proxy and provider logs). HTTPS only, ten-second timeout, and
 * nothing is sent until the user clicks.
 */
export async function runConnectionTest(test: SettingsTest, values: Readonly<Record<string, string>>, secretFields: ReadonlySet<string>, fetchImpl: typeof fetch = fetch): Promise<ConnectionTestResult> {
  const missing = (test.requires ?? []).filter((name) => !values[name]);
  if (missing.length)
    return { ok: false, status: 0, message: `Set ${missing.join(" and ")} first.` };

  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
  const secretInUrl = placeholders(test.url).find((name) => secretFields.has(name));
  if (secretInUrl)
    return { ok: false, status: 0, message: `Refused: the test would put the secret ${secretInUrl} in a URL.` };

  const url = test.url.replace(/\{(\w+)\}/g, (_m, name: string) => encodeURIComponent(values[name] ?? ""));
  if (!url.startsWith("https://"))
    return { ok: false, status: 0, message: "Refused: connection tests only call https URLs." };

  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": "vast-editor-settings-test" };
  for (const [name, value] of Object.entries(test.headers ?? {}))
    headers[name] = value.replace(/\{(\w+)\}/g, (_m, field: string) => values[field] ?? "");

  const secrets = [...secretFields].map((name) => values[name]).filter((v): v is string => !!v);
  try {
    const response = await fetchImpl(url, { method: test.method ?? "GET", headers, signal: AbortSignal.timeout(10_000), redirect: "follow" });
    const text = await response.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }

    if (!response.ok) {
      const error = readPath(json, "error.message") ?? readPath(json, "error_description") ?? readPath(json, "message") ?? readPath(json, "error");
      return { ok: false, status: response.status, message: scrub(`HTTP ${response.status}${typeof error === "string" ? `: ${error}` : ` ${response.statusText}`}`, secrets) };
    }

    const summary = (test.summary ?? "OK (HTTP {status})").replace(/\{([\w.]+)\}/g, (_m, path: string) => (path === "status" ? String(response.status) : String(readPath(json, path) ?? "?")));
    return { ok: true, status: response.status, message: scrub(summary, secrets) };
  } catch (error) {
    const reason = error instanceof Error ? (error.name === "TimeoutError" ? "timed out after 10 s" : error.message) : String(error);
    return { ok: false, status: 0, message: scrub(`No answer: ${reason}`, secrets) };
  }
}
