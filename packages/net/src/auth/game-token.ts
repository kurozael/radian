// Verifies the backend's game tokens: EdDSA (Ed25519) JWTs signed with a key from the backend's JWKS. See
// docs/auth-contract.md for the claims. Used by the dedicated server only; the browser never verifies its own token.
import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload } from "jose";
import { AuthError, type AccountInfo } from "./account.ts";

/** The audience every game token carries (contract `aud`). */
export const GAME_TOKEN_AUDIENCE = "vast-game";

/** Longest token accepted before parsing; real tokens are well under 2 KB. */
const MAX_TOKEN_LENGTH = 8192;

/** Options for {@link GameTokenVerifier}. */
export interface GameTokenVerifierOptions {
  /** The backend origin that issues tokens, e.g. `https://vastmmo.com`. Must equal the tokens' `iss`. */
  issuer: string;
  /** Required `aud` (default {@link GAME_TOKEN_AUDIENCE}). */
  audience?: string;
  /** JWKS location (default `<issuer>/.well-known/jwks.json`). */
  jwksUrl?: string;
  /** Seconds of clock skew allowed on `exp`, `nbf` and `iat` (default 60). */
  clockToleranceSeconds?: number;
  /**
   * Minimum milliseconds between JWKS fetches triggered by a token whose `kid` is not cached (default 10 s). Keeps a
   * flood of made-up `kid`s from turning into a flood of requests to the backend.
   */
  jwksCooldownMs?: number;
  /** Milliseconds the fetched key set is trusted before it is fetched again (default 10 minutes). */
  jwksMaxAgeMs?: number;
  /** Milliseconds to wait for the JWKS response (default 5 s). */
  jwksTimeoutMs?: number;
  /** Clock override for tests (milliseconds since the epoch). */
  now?: () => number;
}

/** Trim and drop trailing slashes, so `https://vastmmo.com/` and `https://vastmmo.com` name the same issuer. */
export function normalizeIssuer(issuer: string): string {
  return issuer.trim().replace(/\/+$/, "");
}

/**
 * Verifies game tokens against the backend's published keys. The key set is fetched lazily, cached, and fetched
 * again when a token names a `kid` the cache does not know (key rotation), subject to {@link GameTokenVerifierOptions.jwksCooldownMs}.
 */
export class GameTokenVerifier {
  /** The issuer tokens must carry. */
  readonly issuer: string;
  /** The audience tokens must carry. */
  readonly audience: string;
  /** The backend's key set, fetched and cached by jose. */
  private readonly keys: ReturnType<typeof createRemoteJWKSet>;
  /** Allowed clock skew in seconds. */
  private readonly toleranceSeconds: number;
  /** Clock in milliseconds. */
  private readonly now: () => number;

  /** @param options Issuer, audience and key-set caching options. */
  constructor(options: GameTokenVerifierOptions) {
    this.issuer = normalizeIssuer(options.issuer);
    this.audience = options.audience ?? GAME_TOKEN_AUDIENCE;
    this.toleranceSeconds = options.clockToleranceSeconds ?? 60;
    this.now = options.now ?? Date.now;
    this.keys = createRemoteJWKSet(new URL(options.jwksUrl ?? `${this.issuer}/.well-known/jwks.json`), {
      cooldownDuration: options.jwksCooldownMs ?? 10_000,
      cacheMaxAge: options.jwksMaxAgeMs ?? 600_000,
      timeoutDuration: options.jwksTimeoutMs ?? 5_000,
    });
  }

  /**
   * Verify `token` (signature, `alg`, `iss`, `aud`, `exp`/`iat` with clock tolerance) and read the account from its
   * claims. Throws {@link AuthError}: `missing` for an empty token, `expired`, `invalid` for anything forged, malformed
   * or meant for someone else, and `unavailable` when the key set cannot be fetched.
   */
  async verify(token: string): Promise<AccountInfo> {
    if (!token)
      throw new AuthError("missing", "No sign-in token");

    if (token.length > MAX_TOKEN_LENGTH)
      throw new AuthError("invalid", "Token too long");

    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, this.keys, {
        issuer: this.issuer,
        audience: this.audience,
        algorithms: ["EdDSA", "Ed25519"],
        clockTolerance: this.toleranceSeconds,
        currentDate: new Date(this.now()),
        requiredClaims: ["sub", "exp", "iat"],
      }));
    } catch (error) {
      throw toAuthError(error);
    }

    // jose only checks `iat` when given a maximum age; a token issued in the future means a broken clock or a forgery.
    if (typeof payload.iat !== "number" || payload.iat > this.now() / 1000 + this.toleranceSeconds)
      throw new AuthError("invalid", "Token issued in the future");

    return accountFromClaims(payload);
  }
}

/** Map a jose (or fetch) failure onto the stable codes clients understand. */
function toAuthError(error: unknown): AuthError {
  if (error instanceof AuthError)
    return error;

  if (error instanceof errors.JWTExpired)
    return new AuthError("expired", "Token expired");

  if (error instanceof errors.JWKSTimeout)
    return new AuthError("unavailable", "Timed out fetching the signing keys");

  if (error instanceof errors.JWTClaimValidationFailed)
    return new AuthError("invalid", `Token claim '${error.claim}' rejected: ${error.reason}`);

  if (error instanceof errors.JWKSNoMatchingKey)
    return new AuthError("invalid", "Token signed with an unknown key");

  if (error instanceof errors.JWSSignatureVerificationFailed)
    return new AuthError("invalid", "Token signature does not verify");

  if (error instanceof errors.JOSEAlgNotAllowed || error instanceof errors.JOSENotSupported)
    return new AuthError("invalid", "Token algorithm not allowed");

  if (error instanceof errors.JWSInvalid || error instanceof errors.JWTInvalid || error instanceof errors.JWKSMultipleMatchingKeys)
    return new AuthError("invalid", `Malformed token: ${error.message}`);

  // What is left is the key set itself failing: an HTTP error, unparsable JSON, or the network.
  const message = error instanceof Error ? error.message : String(error);
  return new AuthError("unavailable", `Could not fetch the signing keys: ${message}`);
}

/** Read the contract's claims into an {@link AccountInfo}, rejecting a token whose identity claims are malformed. */
function accountFromClaims(claims: JWTPayload): AccountInfo {
  const sub = claims.sub;
  if (typeof sub !== "string" || sub.length === 0 || sub.length > 128 || /[\u0000-\u001f\u007f]/.test(sub))
    throw new AuthError("invalid", "Token has no usable account id");

  const name = typeof claims.name === "string" ? claims.name : "";
  const ids = Array.isArray(claims.ids) ? claims.ids.filter((id): id is string => typeof id === "string").slice(0, 16) : [];
  const entitled = claims.ent === true;
  const until = typeof claims.ent_until === "number" && Number.isFinite(claims.ent_until) ? claims.ent_until : 0;
  const entitlementStatus = typeof claims.ent_status === "string" && claims.ent_status.trim().length > 0
    ? claims.ent_status.trim()
    : (entitled ? "active" : "none");
  const supporter = claims.supporter === true;

  return {
    id: sub,
    name,
    identities: ids,
    entitled,
    entitledUntil: until,
    entitlementStatus,
    supporter,
    expiresAt: claims.exp ?? 0,
  };
}
