// Mid-session entitlement checks through the backend's server-to-server endpoint, cached for at most 60 s (the
// contract's limit) so a burst of warps by one pilot costs one request.
import { Log } from "@radianengine/engine";
import { entitlementFromClaims, type AccountInfo, type Entitlement } from "./account.ts";
import { normalizeIssuer } from "./game-token.ts";

/** The contract's ceiling on how long a server may reuse an entitlement answer. */
export const MAX_ENTITLEMENT_CACHE_MS = 60_000;

/** Cached entries kept before expired ones are swept. */
const SWEEP_THRESHOLD = 4096;

/** Milliseconds before a failed entitlement check is retried. */
const FAILURE_RETRY_MS = 10_000;

/** Options for {@link EntitlementCache}. */
export interface EntitlementCacheOptions {
  /** The backend origin, e.g. `https://vastmmo.com`. */
  issuer: string;
  /** `GAME_SERVER_KEY`, sent as a bearer token. */
  serverKey: string;
  /** Milliseconds an answer is reused (default and maximum 60 s). */
  cacheMs?: number;
  /** Milliseconds to wait for the backend (default 5 s). */
  timeoutMs?: number;
  /** fetch implementation (default the global). */
  fetch?: typeof fetch;
  /** Clock override for tests (milliseconds since the epoch). */
  now?: () => number;
}

/** One cached answer. */
interface CachedEntitlement {
  /** The entitlement. */
  value: Entitlement;
  /** When it was fetched (or, for a fallback, when it stops being reused). */
  fetchedAt: number;
  /** True when `value` is the backend's answer rather than a fallback from token claims. */
  fromBackend: boolean;
}

/**
 * `GET <issuer>/api/game/accounts/<acc>/entitlement` with a per-account cache. Concurrent requests for one account
 * share a single fetch. When the backend fails the last answer is reused even if stale, and with no answer at all the
 * token's own `ent`/`ent_until` claims decide, so a backend outage never strands paying players.
 */
export class EntitlementCache {
  /** The backend origin. */
  private readonly issuer: string;
  /** How long an answer is reused, at most {@link MAX_ENTITLEMENT_CACHE_MS}. */
  private readonly cacheMs: number;
  /** Answers by account id. */
  private readonly entries = new Map<string, CachedEntitlement>();
  /** Requests in flight by account id. */
  private readonly pending = new Map<string, Promise<Entitlement>>();
  /** fetch implementation. */
  private readonly fetchImpl: typeof fetch;
  /** Clock in milliseconds. */
  private readonly now: () => number;
  /** When the last failure was logged. */
  private lastWarnAt = -Infinity;

  /** @param options Backend location, server key and cache lifetime. */
  constructor(private readonly options: EntitlementCacheOptions) {
    this.issuer = normalizeIssuer(options.issuer);
    this.cacheMs = Math.min(Math.max(0, options.cacheMs ?? MAX_ENTITLEMENT_CACHE_MS), MAX_ENTITLEMENT_CACHE_MS);
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? Date.now;
  }

  /** The entitlement for `account`, from the cache when younger than the cache lifetime. Never rejects. */
  get(account: AccountInfo): Promise<Entitlement> {
    const cached = this.entries.get(account.id);
    if (cached && this.now() - cached.fetchedAt < this.cacheMs)
      return Promise.resolve(cached.value);

    const inFlight = this.pending.get(account.id);
    if (inFlight)
      return inFlight;

    const request = this.request(account.id)
      .then((value) => {
        this.store(account.id, value);
        return value;
      })
      .catch((error: unknown) => {
        const last = cached?.fromBackend ? cached.value : null;
        this.warn(`[Auth] entitlement check for ${account.id} failed, using ${last ? "the last answer" : "the token's claims"}: ${error instanceof Error ? error.message : error}`);
        const fallback = last ?? entitlementFromClaims(account, this.now() / 1000);
        // Hold the fallback briefly so an outage costs one request per account every few seconds, not one per check.
        this.entries.set(account.id, { value: fallback, fetchedAt: this.now() - this.cacheMs + Math.min(this.cacheMs, FAILURE_RETRY_MS), fromBackend: last !== null });
        return fallback;
      })
      .finally(() => this.pending.delete(account.id));

    this.pending.set(account.id, request);
    return request;
  }

  /** A cached answer still inside the cache lifetime, or null. Synchronous, for hot paths. */
  peek(accountId: string): Entitlement | null {
    const cached = this.entries.get(accountId);
    return cached && this.now() - cached.fetchedAt < this.cacheMs ? cached.value : null;
  }

  /** Forget one account's answer, e.g. after the backend tells us its subscription changed. */
  invalidate(accountId: string): void {
    this.entries.delete(accountId);
  }

  /** Fetch one account's entitlement from the backend; throws on any failure. */
  private async request(accountId: string): Promise<Entitlement> {
    const url = `${this.issuer}/api/game/accounts/${encodeURIComponent(accountId)}/entitlement`;
    const response = await this.fetchImpl(url, {
      headers: { Authorization: `Bearer ${this.options.serverKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 5000),
    });

    if (!response.ok)
      throw new Error(`HTTP ${response.status}`);

    const body = (await response.json()) as { ent?: unknown; ent_until?: unknown; status?: unknown; supporter?: unknown };
    if (typeof body.ent !== "boolean")
      throw new Error("Malformed entitlement response");

    return {
      entitled: body.ent,
      entitledUntil: typeof body.ent_until === "number" && Number.isFinite(body.ent_until) ? body.ent_until : 0,
      status: typeof body.status === "string" ? body.status : "none",
      supporter: body.supporter === true,
    };
  }

  /** Cache a backend answer, sweeping expired ones once the cache grows large. */
  private store(accountId: string, value: Entitlement): void {
    const now = this.now();
    if (this.entries.size >= SWEEP_THRESHOLD) {
      for (const [id, entry] of this.entries)
        if (now - entry.fetchedAt >= this.cacheMs)
          this.entries.delete(id);
    }

    this.entries.set(accountId, { value, fetchedAt: now, fromBackend: true });
  }

  /** Log at most one failure every 30 s, so a backend outage does not flood the log once per warp. */
  private warn(message: string): void {
    const now = this.now();
    if (now - this.lastWarnAt < 30_000)
      return;

    this.lastWarnAt = now;
    Log.warning(message);
  }
}
