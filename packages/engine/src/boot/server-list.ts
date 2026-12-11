import type { ProjectConfig } from "../core/project.ts";

/** Queue counts reported by a dedicated server's `GET /status` or `POST /queue/join`. */
export interface ServerListQueueStatus {
  /** Total players waiting in the join queue. */
  total: number;
  /** Frontier Pass priority players waiting in the queue. */
  priority: number;
  /** Standard and guest players waiting in the queue. */
  standard: number;
}

/** One saved character summary returned by `POST /profile`. */
export interface ServerProfileCharacter {
  /** Pilot callsign. */
  name: string;
  /** Portrait asset path. */
  portrait: string;
}

/** Per-server save profile returned by `POST /profile`. */
export interface ServerProfile {
  /** True when the account has at least one saved character on this server. */
  hasSave: boolean;
  /** Number of saved characters on this server. */
  characterCount: number;
  /** Saved characters on this server. */
  characters: ServerProfileCharacter[];
}

/** Priority tier assigned by a dedicated server's join queue. */
export type ServerQueueTier = "priority" | "standard";

/** Response returned by `POST /queue/join`. */
export type QueueJoinResponse =
  | {
      status: "admitted";
      ticket: string;
      expiresAt: number;
      tier: ServerQueueTier;
      queue: ServerListQueueStatus;
    }
  | {
      status: "queued";
      tier: ServerQueueTier;
      position: number;
      total: number;
      priorityQueued: number;
      standardQueued: number;
      estimatedWaitSeconds: number | null;
      pollAfterMs: number;
    };

/** Error thrown by {@link ServerList.joinQueue} when the server rejects the request (auth or HTTP failure). */
export class QueueRequestError extends Error {
  constructor(readonly status: number, readonly code: string | null, message: string) {
    super(message);
    this.name = "QueueRequestError";
  }
}

/** What one dedicated server's `GET /status` said, and how quickly. */
export interface ServerListEntry {
  /** Signaling URL (`http(s)://host:port`), the address a client connects to. */
  url: string;
  /** Whether it answered. */
  online: boolean;
  /** Its name (the project title unless the server sets one), or the URL's host while offline. */
  name: string;
  /** Players connected. */
  players: number;
  /** Most players it takes. */
  maxPlayers: number;
  /** Round trip of the status request, in milliseconds (0 while offline). */
  ping: number;
  /** Whether it takes new players (false while shutting down). */
  accepting: boolean;
  /** Its sign-in requirements, as `/status` reports them. */
  auth: { mode?: string; issuer?: string | null; guest?: boolean } | null;
  /** Join queue counts reported by `/status`, or null when the server does not report a queue. */
  queue: ServerListQueueStatus | null;
  /** The rest of the status payload. */
  status: Record<string, unknown> | null;
}

/** Parse a `{ total, priority, standard }` queue count object from server JSON, or null when absent/invalid. */
function parseQueueStatus(value: unknown): ServerListQueueStatus | null {
  if (typeof value !== "object" || value === null)
    return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj.total !== "number" || !Number.isFinite(obj.total))
    return null;
  const priority = typeof obj.priority === "number" && Number.isFinite(obj.priority) ? Math.max(0, Math.floor(obj.priority)) : 0;
  const standard = typeof obj.standard === "number" && Number.isFinite(obj.standard) ? Math.max(0, Math.floor(obj.standard)) : 0;
  return { total: Math.max(0, Math.floor(obj.total)), priority, standard };
}

/** Finite numeric field helper, defaulting to 0. */
function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** The URL with no trailing slash, or null when it is not an http(s) URL. */
function cleanUrl(url: string): string | null {
  const trimmed = url.trim().replace(/\/+$/, "");
  return /^https?:\/\/[^\s/]+$/i.test(trimmed) ? trimmed : null;
}

/**
 * The dedicated servers a web client lists and connects to, found by asking each one's `GET /status` (the web
 * counterpart of the engine's lobby query, which has no browser equivalent). The project file's `ServerList.Servers`
 * names them (Project Settings > Server List); `{host}` in an entry is the page's host name, so one build works on
 * any domain. `?server=` on the page adds one in front.
 */
export const ServerList = {
  /**
   * Server URLs for this page: `?server=` first, then the project's list with `{host}` filled in (`PublishedServers`
   * in a published build when it names any, else `Servers`), then `fallback` when none are left. An https page skips
   * http servers (browsers block them as mixed content). Duplicates are dropped.
   */
  addresses(project: ProjectConfig | null, params: URLSearchParams, host: string, fallback: string[] = [], options: { published?: boolean; secure?: boolean } = {}): string[] {
    const block = (project?.json as { ServerList?: { Servers?: unknown; PublishedServers?: unknown } } | undefined)?.ServerList;
    const strings = (value: unknown) => (Array.isArray(value) ? value.filter((s): s is string => typeof s === "string") : []);
    const published = strings(block?.PublishedServers);
    const list = options.published && published.length > 0 ? published : strings(block?.Servers);
    const usable = (url: string | null): url is string => !!url && !(options.secure && url.startsWith("http://"));
    const out: string[] = [];
    for (const entry of [params.get("server") ?? "", ...list]) {
      const url = cleanUrl(entry.replaceAll("{host}", host));
      if (usable(url) && !out.includes(url))
        out.push(url);
    }

    for (const entry of out.length > 0 ? [] : fallback) {
      const url = cleanUrl(entry.replaceAll("{host}", host));
      if (usable(url) && !out.includes(url))
        out.push(url);
    }

    return out;
  },

  /** Ask one server for its status; offline (not thrown) when it does not answer within `timeoutMs`. */
  async query(url: string, timeoutMs = 4000): Promise<ServerListEntry> {
    const started = performance.now();
    const base = url.replace(/\/+$/, "");
    const offline: ServerListEntry = { url, online: false, name: url.replace(/^https?:\/\//, ""), players: 0, maxPlayers: 0, ping: 0, accepting: false, auth: null, queue: null, status: null };
    try {
      const response = await fetch(`${base}/status`, { signal: AbortSignal.timeout(timeoutMs), cache: "no-store" });
      if (!response.ok)
        return offline;

      const status = (await response.json()) as Record<string, unknown>;
      return {
        url,
        online: true,
        name: typeof status.name === "string" && status.name ? status.name : offline.name,
        players: finiteNumber(status.players),
        maxPlayers: finiteNumber(status.maxPlayers),
        ping: Math.round(performance.now() - started),
        accepting: status.accepting !== false,
        auth: (status.auth as ServerListEntry["auth"]) ?? null,
        queue: parseQueueStatus(status.queue),
        status,
      };
    } catch {
      return offline;
    }
  },

  /** Ask every server at once. */
  queryAll(urls: readonly string[], timeoutMs = 4000): Promise<ServerListEntry[]> {
    return Promise.all(urls.map((url) => ServerList.query(url, timeoutMs)));
  },

  /**
   * Ask one server whether the given account token has saved characters there (`POST ${url}/profile`).
   * Returns null gracefully on 404, auth failure, or network error so older servers keep working.
   */
  async queryProfile(url: string, token?: string, timeoutMs = 4000): Promise<ServerProfile | null> {
    const base = url.replace(/\/+$/, "");
    try {
      const response = await fetch(`${base}/profile`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: token ?? "" }),
        signal: AbortSignal.timeout(timeoutMs),
        cache: "no-store",
      });
      if (!response.ok)
        return null;

      const body = (await response.json()) as Record<string, unknown>;
      const rawCharacters = Array.isArray(body.characters) ? body.characters : [];
      const characters: ServerProfileCharacter[] = [];
      for (const item of rawCharacters) {
        if (typeof item !== "object" || item === null)
          continue;
        const entry = item as Record<string, unknown>;
        if (typeof entry.name !== "string")
          continue;
        characters.push({
          name: entry.name,
          portrait: typeof entry.portrait === "string" ? entry.portrait : "",
        });
      }
      const characterCount =
        typeof body.characterCount === "number" && Number.isFinite(body.characterCount)
          ? Math.max(0, Math.floor(body.characterCount))
          : characters.length;
      const hasSave = typeof body.hasSave === "boolean" ? body.hasSave : characterCount > 0;
      return { hasSave, characterCount, characters };
    } catch {
      return null;
    }
  },

  /**
   * Join or heartbeat a dedicated server's priority join queue (`POST ${url}/queue/join`).
   * Throws {@link QueueRequestError} (with `.code`) on auth refusals or non-2xx responses.
   */
  async joinQueue(url: string, token?: string, timeoutMs = 6000): Promise<QueueJoinResponse> {
    const base = url.replace(/\/+$/, "");
    const response = await fetch(`${base}/queue/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: token ?? "" }),
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let code: string | null = null;
      let detail = text;
      try {
        const body = JSON.parse(text) as { error?: unknown; code?: unknown };
        code = typeof body.code === "string" ? body.code : null;
        detail = typeof body.error === "string" ? body.error : text;
      } catch {
        // Non-JSON error body: keep raw text.
      }
      throw new QueueRequestError(response.status, code, detail || `Queue join failed: HTTP ${response.status}`);
    }

    const body = (await response.json()) as Record<string, unknown>;
    const tier: ServerQueueTier = body.tier === "priority" ? "priority" : "standard";
    if (body.status === "admitted" && typeof body.ticket === "string" && body.ticket) {
      return {
        status: "admitted",
        ticket: body.ticket,
        expiresAt: finiteNumber(body.expiresAt),
        tier,
        queue: parseQueueStatus(body.queue) ?? { total: 0, priority: 0, standard: 0 },
      };
    }

    if (body.status === "queued") {
      const estimatedWaitSeconds =
        typeof body.estimatedWaitSeconds === "number" && Number.isFinite(body.estimatedWaitSeconds)
          ? Math.max(0, body.estimatedWaitSeconds)
          : null;
      const pollAfterMs =
        typeof body.pollAfterMs === "number" && Number.isFinite(body.pollAfterMs) && body.pollAfterMs > 0
          ? Math.floor(body.pollAfterMs)
          : 3000;
      return {
        status: "queued",
        tier,
        position: Math.max(1, Math.floor(finiteNumber(body.position) || 1)),
        total: Math.max(0, Math.floor(finiteNumber(body.total))),
        priorityQueued: Math.max(0, Math.floor(finiteNumber(body.priorityQueued))),
        standardQueued: Math.max(0, Math.floor(finiteNumber(body.standardQueued))),
        estimatedWaitSeconds,
        pollAfterMs,
      };
    }

    throw new QueueRequestError(response.status, null, "Unexpected response from /queue/join");
  },

  /** Leave a dedicated server's join queue and release any reserved slot ticket. Best-effort; never throws. */
  async leaveQueue(url: string, token?: string, ticket?: string, timeoutMs = 4000): Promise<void> {
    const base = url.replace(/\/+$/, "");
    try {
      const payload = ticket ? { token: token ?? "", ticket } : { token: token ?? "" };
      await fetch(`${base}/queue/leave`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
        cache: "no-store",
        keepalive: true,
      });
    } catch {
      // Best-effort cleanup; never throw on network or abort errors.
    }
  },
};
