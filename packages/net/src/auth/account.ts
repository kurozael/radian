// Account identity and entitlement as the network layer sees them. Isomorphic: no token verification here (that is
// node-only, in game-token.ts), just the shapes the host, the session and game code share.

/** Which HTTP endpoint is asking to resolve an account. */
export type QueueAccountPurpose = "queue" | "leave" | "profile" | "offer";

/** Context passed when resolving a queue/profile/offer caller's account and priority tier. */
export interface QueueAccountRequest {
  /** Token sent in the JSON request body (empty string when omitted). */
  readonly token: string;
  /** Resolved client IP address. */
  readonly remoteAddress: string;
  /** Which endpoint is invoking resolution. */
  readonly purpose: QueueAccountPurpose;
  /** On `POST /rtc/offer`, the verified value already returned by `authorizeOffer`, if any. */
  readonly offerAuth?: unknown;
}

/** Account identity and queue priority tier resolved for an HTTP queue/profile/offer request. */
export interface QueueAccountResolution {
  /** Stable key for {@link JoinQueue}, or null when anonymous on leave/profile. */
  readonly accountId: string | null;
  /** True when the account has a server-verified priority entitlement. */
  readonly priority: boolean;
  /** Verified account passed to `POST /profile`, or null for anonymous dev callers. */
  readonly account: AccountInfo | null;
  /** Dev mode only: allow consuming a `dev:` / `dev-ip:` ticket when `/rtc/offer` carried no dev token. */
  readonly allowDevTicketFallback?: boolean;
}

/** Why a sign-in was refused. Stable codes that clients map to localized messages; never shown raw. */
export type AuthErrorCode = "missing" | "expired" | "invalid" | "unavailable" | "subscription_required";

/** A refused sign-in. `code` is stable for clients to branch on; `message` is English, for logs. */
export class AuthError extends Error {
  /**
   * @param code Stable reason code sent to the client.
   * @param message English detail for logs and error bodies.
   */
  constructor(readonly code: AuthErrorCode, message: string) {
    super(message);
    this.name = "AuthError";
  }
}

/** The signed-in account behind a connection, from its verified game token. Host side only: never replicated. */
export interface AccountInfo {
  /** Stable account id, `acc_<base32>` from the backend (or `dev:<name>` in dev mode). */
  readonly id: string;
  /** Display name. Sanitised by the backend, still untrusted text. */
  readonly name: string;
  /** Linked sign-in identities, e.g. `steam:7656119...`, `discord:1234`, `google:...`. */
  readonly identities: readonly string[];
  /** The token's `ent` claim: the account had an active 30-day trial or subscription when the token was issued. */
  readonly entitled: boolean;
  /** The token's `ent_until` claim: unix seconds the entitlement is good until (0 when unknown). */
  readonly entitledUntil: number;
  /** The token's `ent_status` claim, e.g. `"trial"`, `"active"`, `"trialing"`, `"past_due"`, `"canceled"`, `"trial_expired"`, or `"none"`. */
  readonly entitlementStatus?: string;
  /** The token's `supporter` claim: true when the account holds permanent cosmetic Supporter perks. */
  readonly supporter?: boolean;
  /** Unix seconds the token expires (0 in dev mode). The connection outlives it; reconnects need a fresh token. */
  readonly expiresAt: number;
}

/** An account's trial or subscription entitlement at one moment. */
export interface Entitlement {
  /** Has an active 30-day trial or subscription right now. */
  readonly entitled: boolean;
  /** Unix seconds the entitlement is good until (0 when unknown or none). */
  readonly entitledUntil: number;
  /** Backend entitlement status (`trial`, `active`, `trialing`, `past_due`, `canceled`, `trial_expired`, `none`); `token` when read from claims without `ent_status`, `dev` in dev mode. */
  readonly status: string;
  /** True when the account holds permanent cosmetic-only Supporter perks (donor or multi-month Frontier Pass). */
  readonly supporter?: boolean;
}

/** How the host signs players in and answers entitlement questions about them. */
export interface AccountService {
  /** `token` verifies backend-issued game tokens; `dev` trusts the client's name and verifies nothing. */
  readonly mode: "token" | "dev";
  /**
   * Current entitlement for a signed-in account, cached for at most 60 s. Never rejects: when the backend cannot
   * be reached it answers from the last known value, else from the token's claims.
   */
  entitlement(account: AccountInfo): Promise<Entitlement>;
  /** The freshest entitlement known without waiting: a cached backend answer, else the token's claims. */
  peekEntitlement(account: AccountInfo): Entitlement;
  /**
   * Ask again now, for a player who says their subscription just changed (back from checkout): forget any cached
   * answer and check the backend. `token`, a fresh game token the same player sent, replaces the claims the host
   * falls back on when it has no backend to ask; a token for another account, or one that fails verification, is
   * ignored. Never rejects. Optional: callers fall back to {@link entitlement} for services without it.
   */
  recheckEntitlement?(account: AccountInfo, token?: string): Promise<EntitlementCheck>;
}

/** The answer of {@link AccountService.recheckEntitlement}. */
export interface EntitlementCheck {
  /** The account, with the claims of the player's fresh token when it verified. */
  readonly account: AccountInfo;
  /** Its entitlement now. */
  readonly entitlement: Entitlement;
}

/** Entitlement as of `nowSeconds` from an account's token claims (the fallback when the backend is unreachable). */
export function entitlementFromClaims(account: AccountInfo, nowSeconds: number): Entitlement {
  const entitled = isEntitledAt(account.entitled, account.entitledUntil, nowSeconds);
  return {
    entitled,
    entitledUntil: account.entitledUntil,
    status: account.entitlementStatus ?? (entitled ? "token" : "none"),
    supporter: account.supporter === true,
  };
}

/** `ent` qualified by `ent_until`: entitled, and the trial or paid period (plus grace) has not ended. A zero `until` means unknown. */
export function isEntitledAt(entitled: boolean, entitledUntil: number, nowSeconds: number): boolean {
  return entitled && (entitledUntil <= 0 || entitledUntil > nowSeconds);
}

/** True for a value shaped like {@link AccountInfo} (what a transport attaches to a link after verifying its offer). */
export function isAccountInfo(value: unknown): value is AccountInfo {
  const account = value as Partial<AccountInfo> | null;
  return typeof account === "object" && account !== null && typeof account.id === "string" && typeof account.name === "string" && Array.isArray(account.identities) && typeof account.entitled === "boolean";
}

/**
 * The {@link AuthErrorCode} behind a failed connect, whether the offer was refused (an error with a `code`) or the
 * hello was (`Rejected: Sign-in refused (<code>): ...`). Null when the failure was not about signing in.
 */
export function authErrorCodeOf(error: unknown): AuthErrorCode | null {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "missing" || code === "expired" || code === "invalid" || code === "unavailable" || code === "subscription_required")
    return code;

  const match = /Sign-in refused \((missing|expired|invalid|unavailable|subscription_required)\)/.exec(error instanceof Error ? error.message : String(error));
  return match ? (match[1] as AuthErrorCode) : null;
}
