// The backend's feed of deleted accounts (docs/auth-contract.md, "Deleted accounts"), so a game server can delete the
// characters it keeps for them.
import { normalizeIssuer } from "./game-token.ts";

/** One deleted account as the backend reports it. */
export interface AccountDeletion {
  /** Lowercase hex SHA-256 of the account id. */
  accountHash: string;
  /** When the account was deleted (unix milliseconds). */
  deletedAt: number;
}

/** Options for {@link AccountDeletionFeed}. */
export interface AccountDeletionFeedOptions {
  /** The backend origin, e.g. `https://vastmmo.com`. */
  issuer: string;
  /** `GAME_SERVER_KEY`, sent as a bearer token. */
  serverKey: string;
  /** Milliseconds to wait for one page (default 10 s). */
  timeoutMs?: number;
  /** fetch implementation (default the global). */
  fetch?: typeof fetch;
}

/** The most entries the backend returns per call. */
export const ACCOUNT_DELETIONS_PAGE_SIZE = 1000;

/**
 * `GET <issuer>/api/game/account-deletions?since=<ms>`: accounts deleted at or after `since`, oldest first, a page of
 * at most {@link ACCOUNT_DELETIONS_PAGE_SIZE} per call. The entry at a page boundary repeats on the next page, so
 * whoever acts on them must be idempotent.
 */
export class AccountDeletionFeed {
  /** The backend origin. */
  readonly issuer: string;
  /** The bearer key. */
  private readonly serverKey: string;
  /** Per-page timeout. */
  private readonly timeoutMs: number;
  /** fetch implementation. */
  private readonly fetchImpl: typeof fetch;

  /** @param options Where the backend is and how to authenticate. */
  constructor(options: AccountDeletionFeedOptions) {
    this.issuer = normalizeIssuer(options.issuer);
    this.serverKey = options.serverKey;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchImpl = options.fetch ?? fetch;
  }

  /** The hash the feed uses for `accountId`: lowercase hex SHA-256 of its UTF-8 bytes. */
  static async hash(accountId: string): Promise<string> {
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(accountId)));
    let hex = "";
    for (const byte of digest)
      hex += byte.toString(16).padStart(2, "0");

    return hex;
  }

  /** One page of deletions at or after `since` (unix ms). Throws when the backend answers anything but 200. */
  async page(since: number): Promise<AccountDeletion[]> {
    const url = `${this.issuer}/api/game/account-deletions?since=${Math.max(0, Math.floor(since))}`;
    const response = await this.fetchImpl(url, {
      headers: { Authorization: `Bearer ${this.serverKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok)
      throw new Error(`account deletions: HTTP ${response.status}`);

    const body = (await response.json()) as { deletions?: Array<{ account_hash?: unknown; deleted_at?: unknown }> };
    const deletions: AccountDeletion[] = [];
    for (const entry of body.deletions ?? []) {
      if (typeof entry.account_hash === "string" && /^[0-9a-f]{64}$/.test(entry.account_hash) && typeof entry.deleted_at === "number")
        deletions.push({ accountHash: entry.account_hash, deletedAt: entry.deleted_at });
    }

    return deletions;
  }

  /**
   * Every deletion at or after `since`, paging until a short page (the repeated boundary entry is dropped). Yields one
   * page at a time so the caller can act and advance its cursor as it goes.
   */
  async *since(since: number): AsyncIterable<AccountDeletion[]> {
    let cursor = since;
    let boundary: string | null = null;
    for (;;) {
      const page = await this.page(cursor);
      const fresh = boundary === null ? page : page.filter((d) => !(d.deletedAt === cursor && d.accountHash === boundary));
      if (fresh.length > 0)
        yield fresh;

      if (page.length < ACCOUNT_DELETIONS_PAGE_SIZE || fresh.length === 0)
        return;

      const last = page[page.length - 1];
      cursor = last.deletedAt;
      boundary = last.accountHash;
    }
  }
}
