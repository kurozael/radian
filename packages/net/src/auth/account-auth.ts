// The host's sign-in policy: either verify backend game tokens (production) or trust the client's name (dev).
import { Log } from "@radianengine/engine";
import type { AuthResult, HelloInfo } from "../session.ts";
import { sanitizeDisplayName } from "../session.ts";
import {
  AuthError,
  entitlementFromClaims,
  isAccountInfo,
  type AccountInfo,
  type AccountService,
  type Entitlement,
  type EntitlementCheck,
  type QueueAccountRequest,
  type QueueAccountResolution,
} from "./account.ts";
import { AccountDeletionFeed } from "./account-deletions.ts";
import { EntitlementCache } from "./entitlements.ts";
import { GameTokenVerifier, type GameTokenVerifierOptions } from "./game-token.ts";

/** Unix seconds standing in for "no end" on a dev account's entitlement. */
const DEV_FOREVER = Number.MAX_SAFE_INTEGER;

/** Reason sent when a signed-in account lacks an active 30-day trial or subscription. */
const SUBSCRIPTION_REQUIRED_MESSAGE = "Active 30-day trial or subscription required to play";

/** Options for {@link AccountAuth.token}. */
export interface TokenAuthOptions extends GameTokenVerifierOptions {
  /**
   * `GAME_SERVER_KEY` for the server-to-server entitlement endpoint. Without it mid-session checks fall back to the
   * entitlement claims in each player's sign-in token.
   */
  serverKey?: string;
  /** Milliseconds an entitlement answer is reused (default and maximum 60 s). */
  entitlementCacheMs?: number;
  /** fetch implementation for the entitlement endpoint (default the global). */
  fetch?: typeof fetch;
}

/** Options for {@link AccountAuth.dev}. */
export interface DevAuthOptions {
  /** Whether every dev account counts as entitled (default true). */
  entitled?: boolean;
}

/** What a transport hands {@link AccountAuth.authorizeOffer} before it accepts a peer. */
export interface OfferAuthRequest {
  /** The token the client sent with its offer (empty when it sent none). */
  token: string;
  /** The client's address, for logs. */
  remoteAddress: string;
}

/**
 * The dedicated server's account policy. `AccountAuth.token(...)` verifies each player's game token once, when they
 * connect (the WebRTC offer, or the hello on other transports), enforces an active 30-day trial or subscription, and
 * answers entitlement questions mid-session. `AccountAuth.dev(...)` verifies nothing: the client's requested name
 * becomes a `dev:<name>` account.
 */
export class AccountAuth implements AccountService {
  /**
   * Verify the offer's token and active entitlement before the transport allocates a peer, so unauthenticated or
   * unentitled clients cost one HTTP request. Resolves to the account the transport attaches to the link; rejects with
   * an {@link AuthError}. Undefined in dev mode, where offers carry no token.
   */
  readonly authorizeOffer: ((request: OfferAuthRequest) => Promise<AccountInfo>) | undefined;

  /**
   * The backend's feed of deleted accounts, whose characters the game must delete (docs/auth-contract.md). Null in dev
   * mode and without a server key, where there is no backend to ask.
   */
  readonly deletions: AccountDeletionFeed | null;

  /** Dev mode: per-account entitlements set by {@link setDevEntitlement}, overriding the fixed answer. */
  private readonly devOverrides = new Map<string, boolean>();

  /** Dev mode: per-account cosmetic supporter flags set by {@link setDevSupporter}. */
  private readonly devSupporterOverrides = new Map<string, boolean>();

  /** Use {@link AccountAuth.token} or {@link AccountAuth.dev}. */
  private constructor(
    /** `token` or `dev`. */
    readonly mode: "token" | "dev",
    private readonly verifier: GameTokenVerifier | null,
    private readonly entitlements: EntitlementCache | null,
    private readonly devEntitled: boolean,
    private readonly now: () => number,
    deletions: AccountDeletionFeed | null = null,
  ) {
    this.deletions = deletions;
    this.authorizeOffer = verifier
      ? (request) => this.verifyEntitled(request.token).catch((error: unknown) => this.refuse(error, request.remoteAddress))
      : undefined;
  }

  /** Verify backend-issued game tokens (see docs/auth-contract.md). */
  static token(options: TokenAuthOptions): AccountAuth {
    const verifier = new GameTokenVerifier(options);
    const entitlements = options.serverKey
      ? new EntitlementCache({ issuer: verifier.issuer, serverKey: options.serverKey, cacheMs: options.entitlementCacheMs, fetch: options.fetch, now: options.now })
      : null;

    const deletions = options.serverKey ? new AccountDeletionFeed({ issuer: verifier.issuer, serverKey: options.serverKey, fetch: options.fetch }) : null;
    return new AccountAuth("token", verifier, entitlements, false, options.now ?? Date.now, deletions);
  }

  /** Development: no verification, `?name=` picks the account, entitlement defaults to `true`. */
  static dev(options: DevAuthOptions = {}): AccountAuth {
    return new AccountAuth("dev", null, null, options.entitled ?? true, Date.now);
  }

  /** The backend origin tokens must come from, or null in dev mode. */
  get issuer(): string | null {
    return this.verifier?.issuer ?? null;
  }

  /** True when mid-session entitlement checks go to the backend (token mode with a server key). */
  get checksEntitlementRemotely(): boolean {
    return this.entitlements !== null;
  }

  /** Verify a game token into its account. Throws {@link AuthError}; always `missing` in dev mode, which has no tokens. */
  verify(token: string): Promise<AccountInfo> {
    if (!this.verifier)
      return Promise.reject(new AuthError("missing", "Dev mode does not verify tokens"));

    return this.verifier.verify(token);
  }

  /**
   * Resolve an HTTP signaling/queue/profile caller into a queue account key and server-verified priority tier.
   * Shared by dedicated server hosts and `WebRtcServerTransport`.
   */
  readonly resolveQueueAccount = async (request: QueueAccountRequest): Promise<QueueAccountResolution> => {
    const token = request.token.trim();

    if (this.mode === "token") {
      if (request.purpose === "offer" && isAccountInfo(request.offerAuth)) {
        const account = request.offerAuth;
        return { accountId: account.id, priority: false, account };
      }

      if (request.purpose === "leave" && !token)
        return { accountId: null, priority: false, account: null };

      const account = await this.verify(token);
      if (request.purpose === "queue" || request.purpose === "offer") {
        const entitlement = await this.currentEntitlement(account, token);
        if (!entitlement.entitled)
          throw new AuthError("subscription_required", SUBSCRIPTION_REQUIRED_MESSAGE);
        return { accountId: account.id, priority: request.purpose === "queue" && entitlement.entitled, account };
      }

      return { accountId: account.id, priority: false, account };
    }

    if (token) {
      const rawName = token.startsWith("dev:") ? token.slice(4) : token;
      const name = sanitizeDisplayName(rawName);
      const accountId = `dev:${name.toLowerCase()}`;
      const devEntitlement = this.devEntitlement(accountId);
      const account: AccountInfo = {
        id: accountId,
        name,
        identities: [],
        entitled: devEntitlement.entitled,
        entitledUntil: devEntitlement.entitledUntil,
        entitlementStatus: devEntitlement.status,
        expiresAt: 0,
      };
      return { accountId, priority: devEntitlement.entitled, account };
    }

    const fallbackId = `dev-ip:${(request.remoteAddress || "local").trim()}`;
    const devEntitlement = this.devEntitlement(fallbackId);
    return {
      accountId: request.purpose === "profile" ? null : fallbackId,
      priority: devEntitlement.entitled,
      account: null,
      allowDevTicketFallback: request.purpose === "offer",
    };
  };

  /**
   * The host's `authenticate` hook. Token mode uses the account the transport already verified from the offer, or
   * verifies the hello's token and enforces an active trial or subscription; the account's name replaces whatever
   * name the client asked for. Dev mode keeps the requested name and makes a `dev:<name>` account from it.
   */
  readonly authenticate = (hello: HelloInfo): AuthResult | Promise<AuthResult> => {
    if (!this.verifier) {
      const name = sanitizeDisplayName(hello.displayName);
      const id = `dev:${name.toLowerCase()}`;
      const devEntitlement = this.devEntitlement(id);
      const account: AccountInfo = {
        id,
        name,
        identities: [],
        entitled: devEntitlement.entitled,
        entitledUntil: devEntitlement.entitledUntil,
        entitlementStatus: devEntitlement.status,
        expiresAt: 0,
      };

      return { accountId: account.id, account };
    }

    if (isAccountInfo(hello.linkAuth)) {
      if (!this.peekEntitlement(hello.linkAuth).entitled) {
        const refused = new AuthError("subscription_required", SUBSCRIPTION_REQUIRED_MESSAGE);
        Log.info(`[Auth] refused ${hello.remoteAddress || "a peer"}: ${refused.message}`);
        return { reject: rejectReason(refused) };
      }

      return { displayName: hello.linkAuth.name, accountId: hello.linkAuth.id, account: hello.linkAuth };
    }

    return this.verifyEntitled(hello.token).then(
      (account): AuthResult => ({ displayName: account.name, accountId: account.id, account }),
      (error: unknown): AuthResult => {
        const refused = toAuthError(error);
        Log.info(`[Auth] refused ${hello.remoteAddress || "a peer"}: ${refused.message}`);
        return { reject: rejectReason(refused) };
      },
    );
  };

  /** Current entitlement: dev mode uses its answer; token mode checks backend or claims. */
  entitlement(account: AccountInfo): Promise<Entitlement> {
    if (!this.verifier)
      return Promise.resolve(this.devEntitlement(account.id));

    return this.entitlements?.get(account) ?? Promise.resolve(entitlementFromClaims(account, this.now() / 1000));
  }

  /** The freshest entitlement known without waiting. */
  peekEntitlement(account: AccountInfo): Entitlement {
    if (!this.verifier)
      return this.devEntitlement(account.id);

    return this.entitlements?.peek(account.id) ?? entitlementFromClaims(account, this.now() / 1000);
  }

  /**
   * Check again now: verify the player's fresh `token` (kept only when it is for the same account), forget the cached
   * backend answer and ask again.
   */
  async recheckEntitlement(account: AccountInfo, token = ""): Promise<EntitlementCheck> {
    if (!this.verifier)
      return { account, entitlement: this.devEntitlement(account.id) };

    let current = account;
    if (token) {
      try {
        const verified = await this.verifier.verify(token);
        if (verified.id === account.id)
          current = verified;
      } catch (error) {
        Log.info(`[Auth] ignored a refresh token from ${account.id}: ${error instanceof Error ? error.message : error}`);
      }
    }

    this.entitlements?.invalidate(account.id);
    return { account: current, entitlement: await this.entitlement(current) };
  }

  /**
   * Dev mode: make one account entitled or not (null returns it to the server's `--dev-entitled` default), as if it
   * had subscribed through the backend. Lets tests and local runs exercise subscription prompts. Ignored in token
   * mode, where only the backend decides.
   */
  setDevEntitlement(accountId: string, entitled: boolean | null): void {
    if (this.verifier)
      return;

    if (entitled === null)
      this.devOverrides.delete(accountId);
    else
      this.devOverrides.set(accountId, entitled);
  }

  /** Dev mode: grant or revoke cosmetic Supporter perks on one account for local testing. */
  setDevSupporter(accountId: string, supporter: boolean | null): void {
    if (this.verifier)
      return;

    if (supporter === null)
      this.devSupporterOverrides.delete(accountId);
    else
      this.devSupporterOverrides.set(accountId, supporter);
  }

  /** Verify `token` and reject with `subscription_required` if the account has no active trial or subscription. */
  private async verifyEntitled(token: string): Promise<AccountInfo> {
    const account = await this.verify(token);
    const entitlement = await this.currentEntitlement(account, token);
    if (!entitlement.entitled)
      throw new AuthError("subscription_required", SUBSCRIPTION_REQUIRED_MESSAGE);
    return account;
  }

  /**
   * Fetch current entitlement for `account`, immediately rechecking the backend if a fresh token claims entitlement
   * while the local cache still holds a negative answer (for example right after subscribing).
   */
  private async currentEntitlement(account: AccountInfo, token: string): Promise<Entitlement> {
    const claimsEntitled = entitlementFromClaims(account, this.now() / 1000).entitled;
    const peeked = this.peekEntitlement(account);
    if (claimsEntitled && !peeked.entitled)
      return (await this.recheckEntitlement(account, token)).entitlement;
    return this.entitlement(account);
  }

  /** Dev mode's entitlement for one account: its override, else the fixed answer. */
  private devEntitlement(accountId: string): Entitlement {
    const entitled = this.devOverrides.get(accountId) ?? this.devEntitled;
    const supporter = this.devSupporterOverrides.get(accountId) ?? false;
    return { entitled, entitledUntil: entitled ? DEV_FOREVER : 0, status: "dev", supporter };
  }

  /** Log an offer refusal and rethrow it as an {@link AuthError}. */
  private refuse(error: unknown, remoteAddress: string): never {
    const refused = toAuthError(error);
    Log.info(`[Auth] refused offer from ${remoteAddress || "unknown"}: ${refused.message}`);
    throw refused;
  }
}

/** Any failure as an {@link AuthError}; unexpected errors count as `unavailable` (our fault, not the token's). */
function toAuthError(error: unknown): AuthError {
  return error instanceof AuthError ? error : new AuthError("unavailable", error instanceof Error ? error.message : String(error));
}

/** The text a hello rejection carries: `Sign-in refused (<code>): <detail>`, which {@link authErrorCodeOf} parses. */
function rejectReason(error: AuthError): string {
  return `Sign-in refused (${error.code}): ${error.message}`;
}
