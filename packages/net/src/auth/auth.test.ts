import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RTCPeerConnection } from "node-datachannel/polyfill";
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey, type JWK } from "jose";
import { LoopbackTransport, NetworkClient, NetworkContext, SignalingError, WindowRateLimiter, type PeerConnectionConstructor } from "../index.ts";
import { AccountAuth, EntitlementCache, GameTokenVerifier, WebRtcServerTransport, shutdownWebRtc } from "../server.ts";
import { AuthError, authErrorCodeOf, entitlementFromClaims, type AccountInfo } from "./account.ts";

/** One signing key: its private half and its public JWK as the backend publishes it. */
interface TestKey {
  privateKey: CryptoKey;
  jwk: JWK;
}

/** A stand-in for vast-backend: JWKS plus the server-to-server entitlement endpoint. */
const backend = {
  server: null as Server | null,
  origin: "",
  keys: [] as JWK[],
  jwksStatus: 200,
  jwksFetches: 0,
  entitlementFetches: 0,
  entitlementStatus: 200,
  entitlements: new Map<string, { ent: boolean; ent_until: number; status: string }>(),
  lastAuthorization: "",
};

let keyA: TestKey;
let keyB: TestKey;
let stranger: TestKey;

async function makeKey(kid: string): Promise<TestKey> {
  const { privateKey, publicKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  return { privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: "EdDSA", use: "sig" } };
}

function handle(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? "/", "http://localhost");
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };

  if (url.pathname === "/.well-known/jwks.json") {
    backend.jwksFetches++;
    json(backend.jwksStatus, backend.jwksStatus === 200 ? { keys: backend.keys } : { error: "down" });
    return;
  }

  const match = /^\/api\/game\/accounts\/([^/]+)\/entitlement$/.exec(url.pathname);
  if (match) {
    backend.entitlementFetches++;
    backend.lastAuthorization = req.headers.authorization ?? "";
    if (req.headers.authorization !== "Bearer server-key") {
      json(401, { error: "unauthorized" });
      return;
    }

    if (backend.entitlementStatus !== 200) {
      json(backend.entitlementStatus, { error: "down" });
      return;
    }

    json(200, backend.entitlements.get(decodeURIComponent(match[1])) ?? { ent: false, ent_until: 0, status: "none" });
    return;
  }

  json(404, { error: "not found" });
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** Sign a game token the way the backend does, with overridable claims and header. */
function sign(key: TestKey, claims: Record<string, unknown> = {}, options: { issuer?: string; audience?: string; iat?: number; exp?: number; kid?: string } = {}): Promise<string> {
  const iat = options.iat ?? nowSeconds();
  return new SignJWT({ name: "Kestrel", ids: ["steam:76561190000000001", "discord:1234"], ent: true, ent_until: iat + 86400, ...claims })
    .setProtectedHeader({ alg: "EdDSA", kid: options.kid ?? (key.jwk.kid as string) })
    .setIssuer(options.issuer ?? backend.origin)
    .setAudience(options.audience ?? "vast-game")
    .setSubject("acc_k3str3l")
    .setIssuedAt(iat)
    .setExpirationTime(options.exp ?? iat + 900)
    .sign(key.privateKey);
}

/** Expect `promise` to reject with an {@link AuthError} carrying `code`. */
async function expectAuthError(promise: Promise<unknown>, code: string): Promise<AuthError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AuthError);
  expect((error as AuthError).code).toBe(code);
  return error as AuthError;
}

/** Replace one character in the middle of a token segment, keeping it valid base64url. */
function tamper(token: string, segment: number): string {
  const parts = token.split(".");
  const text = parts[segment];
  const at = Math.floor(text.length / 2);
  parts[segment] = text.slice(0, at) + (text[at] === "A" ? "B" : "A") + text.slice(at + 1);
  return parts.join(".");
}

beforeAll(async () => {
  [keyA, keyB, stranger] = await Promise.all([makeKey("key-a"), makeKey("key-b"), makeKey("key-a")]);
  backend.server = createServer(handle);
  await new Promise<void>((resolve) => backend.server!.listen(0, "127.0.0.1", resolve));
  backend.origin = `http://127.0.0.1:${(backend.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => backend.server?.close(() => resolve()));
  shutdownWebRtc();
});

beforeEach(() => {
  backend.keys = [keyA.jwk];
  backend.jwksStatus = 200;
  backend.jwksFetches = 0;
  backend.entitlementFetches = 0;
  backend.entitlementStatus = 200;
  backend.entitlements.clear();
});

describe("GameTokenVerifier", () => {
  it("accepts a valid token and reads the account from its claims, fetching the key set once", async () => {
    const verifier = new GameTokenVerifier({ issuer: `${backend.origin}/` });
    const account = await verifier.verify(await sign(keyA));

    expect(account.id).toBe("acc_k3str3l");
    expect(account.name).toBe("Kestrel");
    expect(account.identities).toEqual(["steam:76561190000000001", "discord:1234"]);
    expect(account.entitled).toBe(true);
    expect(account.entitlementStatus).toBe("active");
    expect(account.entitledUntil).toBeGreaterThan(nowSeconds());
    expect(account.expiresAt).toBeGreaterThan(nowSeconds());

    const trial = await verifier.verify(await sign(keyA, { name: "Second", ent: true, ent_status: "trial" }));
    expect(trial.entitled).toBe(true);
    expect(trial.entitlementStatus).toBe("trial");

    const expired = await verifier.verify(await sign(keyA, { ent: false, ent_until: 0, ent_status: "trial_expired" }));
    expect(expired.entitled).toBe(false);
    expect(expired.entitlementStatus).toBe("trial_expired");

    const omittedUnentitled = await verifier.verify(await sign(keyA, { ent: false, ent_until: 0 }));
    expect(omittedUnentitled.entitled).toBe(false);
    expect(omittedUnentitled.entitlementStatus).toBe("none");

    expect(backend.jwksFetches).toBe(1);
  });

  it("rejects an expired token, but tolerates clock skew", async () => {
    const verifier = new GameTokenVerifier({ issuer: backend.origin, clockToleranceSeconds: 60 });
    const old = nowSeconds() - 3600;
    await expectAuthError(verifier.verify(await sign(keyA, {}, { iat: old, exp: old + 900 })), "expired");

    const skewed = await sign(keyA, {}, { iat: nowSeconds() - 930, exp: nowSeconds() - 30 });
    expect((await verifier.verify(skewed)).id).toBe("acc_k3str3l");

    const future = await sign(keyA, {}, { iat: nowSeconds() + 600, exp: nowSeconds() + 1500 });
    await expectAuthError(verifier.verify(future), "invalid");
  });

  it("rejects the wrong audience and the wrong issuer", async () => {
    const verifier = new GameTokenVerifier({ issuer: backend.origin });
    const audience = await expectAuthError(verifier.verify(await sign(keyA, {}, { audience: "some-other-game" })), "invalid");
    expect(audience.message).toContain("aud");

    const issuer = await expectAuthError(verifier.verify(await sign(keyA, {}, { issuer: "https://evil.example" })), "invalid");
    expect(issuer.message).toContain("iss");
  });

  it("refetches the key set for an unknown kid (key rotation)", async () => {
    const verifier = new GameTokenVerifier({ issuer: backend.origin, jwksCooldownMs: 0 });
    await verifier.verify(await sign(keyA));
    expect(backend.jwksFetches).toBe(1);

    backend.keys = [keyA.jwk, keyB.jwk];
    const account = await verifier.verify(await sign(keyB));
    expect(account.id).toBe("acc_k3str3l");
    expect(backend.jwksFetches).toBe(2);

    // Now cached: no further fetch.
    await verifier.verify(await sign(keyB));
    expect(backend.jwksFetches).toBe(2);
  });

  it("does not refetch for made-up kids inside the cooldown", async () => {
    const verifier = new GameTokenVerifier({ issuer: backend.origin, jwksCooldownMs: 60_000 });
    await verifier.verify(await sign(keyA));
    await expectAuthError(verifier.verify(await sign(keyA, {}, { kid: "made-up" })), "invalid");
    await expectAuthError(verifier.verify(await sign(keyA, {}, { kid: "made-up-2" })), "invalid");
    expect(backend.jwksFetches).toBe(1);
  });

  it("rejects tampered and forged tokens", async () => {
    const verifier = new GameTokenVerifier({ issuer: backend.origin });
    const token = await sign(keyA);

    // A changed payload (e.g. flipping `ent`) breaks the signature.
    const [header, , signature] = token.split(".");
    const forgedPayload = Buffer.from(JSON.stringify({ sub: "acc_k3str3l", ent: true, iss: backend.origin, aud: "vast-game", iat: nowSeconds(), exp: nowSeconds() + 900 })).toString("base64url");
    await expectAuthError(verifier.verify(`${header}.${forgedPayload}.${signature}`), "invalid");
    await expectAuthError(verifier.verify(tamper(token, 1)), "invalid");
    await expectAuthError(verifier.verify(tamper(token, 2)), "invalid");

    // Signed by a key that is not the backend's, even under a kid the backend uses.
    await expectAuthError(verifier.verify(await sign(stranger)), "invalid");

    // `alg: none` and a symmetric algorithm are refused outright.
    const none = `${Buffer.from(JSON.stringify({ alg: "none", kid: "key-a" })).toString("base64url")}.${token.split(".")[1]}.`;
    await expectAuthError(verifier.verify(none), "invalid");
    const hs256 = await new SignJWT({}).setProtectedHeader({ alg: "HS256", kid: "key-a" }).setIssuer(backend.origin).setAudience("vast-game").setSubject("acc_x").setIssuedAt().setExpirationTime("15m").sign(new TextEncoder().encode("a-shared-secret-of-enough-length!"));
    await expectAuthError(verifier.verify(hs256), "invalid");

    await expectAuthError(verifier.verify("not.a.jwt"), "invalid");
    await expectAuthError(verifier.verify(""), "missing");
  });

  it("reports an unreachable key set as unavailable, not as a bad token", async () => {
    backend.jwksStatus = 500;
    const verifier = new GameTokenVerifier({ issuer: backend.origin });
    await expectAuthError(verifier.verify(await sign(keyA)), "unavailable");
  });
});

describe("EntitlementCache", () => {
  const account: AccountInfo = { id: "acc_k3str3l", name: "Kestrel", identities: [], entitled: false, entitledUntil: 0, expiresAt: 0 };

  it("asks the backend with the server key and reuses the answer for at most 60 s", async () => {
    let clock = 1_000_000;
    backend.entitlements.set(account.id, { ent: true, ent_until: 2_000_000, status: "active" });
    const cache = new EntitlementCache({ issuer: backend.origin, serverKey: "server-key", cacheMs: 10 * 60_000, now: () => clock });

    const first = await cache.get(account);
    expect(first).toEqual({ entitled: true, entitledUntil: 2_000_000, status: "active", supporter: false });
    expect(backend.lastAuthorization).toBe("Bearer server-key");
    expect(cache.peek(account.id)).toEqual(first);

    clock += 59_000;
    await cache.get(account);
    expect(backend.entitlementFetches).toBe(1);

    // The requested 10 minutes is clamped to the contract's 60 s.
    clock += 2_000;
    expect(cache.peek(account.id)).toBeNull();
    backend.entitlements.set(account.id, { ent: false, ent_until: 0, status: "canceled" });
    expect((await cache.get(account)).entitled).toBe(false);
    expect(backend.entitlementFetches).toBe(2);
  });

  it("shares one request between concurrent checks", async () => {
    const cache = new EntitlementCache({ issuer: backend.origin, serverKey: "server-key" });
    const answers = await Promise.all([cache.get(account), cache.get(account), cache.get(account)]);
    expect(answers.every((a) => a.status === "none")).toBe(true);
    expect(backend.entitlementFetches).toBe(1);
  });

  it("falls back to the last answer, then to the token's claims, when the backend fails", async () => {
    let clock = 5_000_000_000;
    const cache = new EntitlementCache({ issuer: backend.origin, serverKey: "server-key", now: () => clock });
    backend.entitlementStatus = 503;

    const claims = { ...account, entitled: true, entitledUntil: clock / 1000 + 100 };
    expect(await cache.get(claims)).toEqual({ entitled: true, entitledUntil: claims.entitledUntil, status: "token", supporter: false });

    // The token's paid period has ended: the claims no longer entitle.
    clock += 200_000;
    expect((await cache.get(claims)).entitled).toBe(false);

    backend.entitlementStatus = 200;
    backend.entitlements.set(account.id, { ent: true, ent_until: 0, status: "active" });
    clock += 60_000;
    expect((await cache.get(claims)).status).toBe("active");

    backend.entitlementStatus = 503;
    clock += 61_000;
    expect((await cache.get(claims)).status).toBe("active");
  });

  it("rejects a wrong server key as a failure (and falls back)", async () => {
    const cache = new EntitlementCache({ issuer: backend.origin, serverKey: "wrong" });
    expect((await cache.get(account)).status).toBe("none");
    expect(backend.lastAuthorization).toBe("Bearer wrong");
  });

  it("entitlementFromClaims preserves ent_status and supporter when present and defaults cleanly when omitted", () => {
    const now = 1000;
    expect(entitlementFromClaims({ ...account, entitled: true, entitledUntil: 2000, entitlementStatus: "trial" }, now))
      .toEqual({ entitled: true, entitledUntil: 2000, status: "trial", supporter: false });
    expect(entitlementFromClaims({ ...account, entitled: false, entitledUntil: 0, entitlementStatus: "trial_expired" }, now))
      .toEqual({ entitled: false, entitledUntil: 0, status: "trial_expired", supporter: false });
    expect(entitlementFromClaims({ ...account, entitled: true, entitledUntil: 2000, supporter: true }, now))
      .toEqual({ entitled: true, entitledUntil: 2000, status: "token", supporter: true });
    expect(entitlementFromClaims({ ...account, entitled: false, entitledUntil: 0 }, now))
      .toEqual({ entitled: false, entitledUntil: 0, status: "none", supporter: false });
  });
});

describe("AccountAuth", () => {
  it("token mode: the token's account and name replace what the client asked for", async () => {
    const auth = AccountAuth.token({ issuer: backend.origin });
    const result = await auth.authenticate({ protocol: 1, displayName: "Impostor", token: await sign(keyA, { ent_status: "trial" }), remoteAddress: "127.0.0.1" });
    expect(result.reject).toBeUndefined();
    expect(result.displayName).toBe("Kestrel");
    expect(result.accountId).toBe("acc_k3str3l");
    expect(result.account?.entitlementStatus).toBe("trial");
    expect(result.account?.identities).toContain("discord:1234");
  });

  it("token mode: uses the account the transport verified from the offer", async () => {
    const auth = AccountAuth.token({ issuer: backend.origin });
    const linkAuth: AccountInfo = { id: "acc_offer", name: "Offer", identities: [], entitled: true, entitledUntil: 0, entitlementStatus: "trial", expiresAt: 0 };
    const result = await auth.authenticate({ protocol: 1, displayName: "x", token: "", remoteAddress: "", linkAuth });
    expect(result.account).toBe(linkAuth);
    expect(backend.jwksFetches).toBe(0);
  });

  it("token mode: refuses missing, expired, and unentitled tokens with a parseable reason", async () => {
    const auth = AccountAuth.token({ issuer: backend.origin });
    const missing = await auth.authenticate({ protocol: 1, displayName: "x", token: "", remoteAddress: "" });
    expect(authErrorCodeOf(new Error(`Rejected: ${missing.reject}`))).toBe("missing");

    const old = nowSeconds() - 7200;
    const expired = await auth.authenticate({ protocol: 1, displayName: "x", token: await sign(keyA, {}, { iat: old, exp: old + 900 }), remoteAddress: "" });
    expect(authErrorCodeOf(new Error(`Rejected: ${expired.reject}`))).toBe("expired");

    const trialEnded = await auth.authenticate({ protocol: 1, displayName: "x", token: await sign(keyA, { ent: false, ent_until: 0, ent_status: "trial_expired" }), remoteAddress: "" });
    expect(authErrorCodeOf(new Error(`Rejected: ${trialEnded.reject}`))).toBe("subscription_required");

    await expectAuthError(auth.authorizeOffer!({ token: "garbage", remoteAddress: "" }), "invalid");
    await expectAuthError(auth.authorizeOffer!({ token: await sign(keyA, { ent: false, ent_until: 0, ent_status: "trial_expired" }), remoteAddress: "" }), "subscription_required");
  });

  it("token mode: entitlement comes from the backend when a server key is set, else from the token", async () => {
    backend.entitlements.set("acc_k3str3l", { ent: false, ent_until: 0, status: "past_due" });
    const withKey = AccountAuth.token({ issuer: backend.origin, serverKey: "server-key" });
    const account = await withKey.verify(await sign(keyA));
    expect(withKey.peekEntitlement(account).status).toBe("active");
    expect(await withKey.entitlement(account)).toEqual({ entitled: false, entitledUntil: 0, status: "past_due", supporter: false });
    expect(withKey.peekEntitlement(account).status).toBe("past_due");

    const withoutKey = AccountAuth.token({ issuer: backend.origin });
    expect((await withoutKey.entitlement(account)).entitled).toBe(true);
    expect(backend.entitlementFetches).toBe(1);
  });

  it("token mode: rejects offers when backend entitlement is false and immediately unlocks after subscribing", async () => {
    backend.entitlements.set("acc_k3str3l", { ent: false, ent_until: 0, status: "trial_expired" });
    const auth = AccountAuth.token({ issuer: backend.origin, serverKey: "server-key" });
    await expectAuthError(auth.authorizeOffer!({ token: await sign(keyA, { ent: false, ent_until: 0, ent_status: "trial_expired" }), remoteAddress: "127.0.0.1" }), "subscription_required");

    // Player subscribes and presents a fresh entitled token: cache invalidates immediately instead of waiting 60 s.
    backend.entitlements.set("acc_k3str3l", { ent: true, ent_until: nowSeconds() + 86400, status: "active" });
    const admitted = await auth.authorizeOffer!({ token: await sign(keyA, { ent: true, ent_until: nowSeconds() + 86400, ent_status: "active" }), remoteAddress: "127.0.0.1" });
    expect(admitted.id).toBe("acc_k3str3l");
    expect(auth.peekEntitlement(admitted)).toMatchObject({ entitled: true, status: "active" });
  });

  it("dev mode: verifies nothing, keeps ?name= and defaults to entitled", async () => {
    const dev = AccountAuth.dev();
    const result = await dev.authenticate({ protocol: 1, displayName: "  Tester\u0007 ", token: "", remoteAddress: "" });
    expect(result.displayName).toBeUndefined();
    expect(result.account?.name).toBe("Tester");
    expect(result.accountId).toBe("dev:tester");
    expect(await dev.entitlement(result.account!)).toMatchObject({ entitled: true, status: "dev" });
    expect(dev.authorizeOffer).toBeUndefined();
    await expectAuthError(dev.verify("anything"), "missing");

    const unentitled = AccountAuth.dev({ entitled: false });
    const account = (await unentitled.authenticate({ protocol: 1, displayName: "Locked", token: "", remoteAddress: "" })).account!;
    expect(unentitled.peekEntitlement(account)).toMatchObject({ entitled: false, status: "dev" });
  });

  it("recheck: forgets the cached backend answer and asks again", async () => {
    backend.entitlements.set("acc_k3str3l", { ent: false, ent_until: 0, status: "none" });
    const auth = AccountAuth.token({ issuer: backend.origin, serverKey: "server-key" });
    const account = await auth.verify(await sign(keyA, { ent: false, ent_until: 0 }));
    expect((await auth.entitlement(account)).entitled).toBe(false);

    // Back from checkout: the webhook has landed, but the 60 s cache still says no until the player asks again.
    backend.entitlements.set("acc_k3str3l", { ent: true, ent_until: 0, status: "active" });
    expect((await auth.entitlement(account)).entitled).toBe(false);
    const result = await auth.recheckEntitlement(account);
    expect(result.entitlement).toEqual({ entitled: true, entitledUntil: 0, status: "active", supporter: false });
    expect(auth.peekEntitlement(account).status).toBe("active");
    expect(backend.entitlementFetches).toBe(2);
  });

  it("recheck: without a server key, a fresh token for the same account replaces the claims", async () => {
    const auth = AccountAuth.token({ issuer: backend.origin });
    const expired = await auth.verify(await sign(keyA, { ent: false, ent_until: 0, ent_status: "trial_expired" }));
    expect(auth.peekEntitlement(expired)).toMatchObject({ entitled: false, status: "trial_expired" });

    const paid = await auth.recheckEntitlement(expired, await sign(keyA, { ent: true, ent_until: nowSeconds() + 3600, ent_status: "active" }));
    expect(paid.account.entitled).toBe(true);
    expect(paid.entitlement).toMatchObject({ entitled: true, status: "active" });

    // Someone else's token, or garbage, changes nothing.
    const other = await new SignJWT({ name: "Other", ids: [], ent: true, ent_until: 0 })
      .setProtectedHeader({ alg: "EdDSA", kid: "key-a" })
      .setIssuer(backend.origin)
      .setAudience("vast-game")
      .setSubject("acc_other")
      .setIssuedAt(nowSeconds())
      .setExpirationTime(nowSeconds() + 900)
      .sign(keyA.privateKey);
    expect((await auth.recheckEntitlement(expired, other)).account).toBe(expired);
    expect((await auth.recheckEntitlement(expired, "garbage")).entitlement.entitled).toBe(false);
  });

  it("dev mode: one account can be overridden and reset to the dev default", async () => {
    const auth = AccountAuth.dev();
    const account = (await auth.authenticate({ protocol: 1, displayName: "Tester", token: "", remoteAddress: "" })).account!;
    expect(auth.peekEntitlement(account).entitled).toBe(true);
    auth.setDevEntitlement(account.id, false);
    expect(auth.peekEntitlement(account).entitled).toBe(false);
    expect((await auth.recheckEntitlement(account, "ignored")).entitlement.entitled).toBe(false);
    auth.setDevEntitlement(account.id, null);
    expect((await auth.entitlement(account)).entitled).toBe(true);

    // Token mode ignores it: only the backend decides.
    const token = AccountAuth.token({ issuer: backend.origin });
    const verified = await token.verify(await sign(keyA, { ent: false, ent_until: 0 }));
    token.setDevEntitlement(verified.id, true);
    expect(token.peekEntitlement(verified).entitled).toBe(false);
  });
});

describe("Signed-in sessions", () => {
  it("records the verified account on the host's connection (loopback)", async () => {
    const auth = AccountAuth.token({ issuer: backend.origin });
    const transport = new LoopbackTransport();
    const host = await NetworkContext.startHost(transport, { makeCurrent: false, authenticate: auth.authenticate, accounts: auth });

    const connecting = NetworkContext.connect(transport.client(), { makeCurrent: false, displayName: "Requested", token: await sign(keyA) });
    let client: NetworkContext | null = null;
    void connecting.then((c) => (client = c), () => undefined);
    for (let i = 0; i < 400 && !client; i++) {
      host.poll();
      await new Promise((resolve) => setTimeout(resolve, 2));
    }

    expect(client).not.toBeNull();
    const connection = host.connections.get(client!.local.id)!;
    expect(connection.displayName).toBe("Kestrel");
    expect(connection.accountId).toBe("acc_k3str3l");
    expect(connection.account?.identities).toEqual(["steam:76561190000000001", "discord:1234"]);
    expect(host.accounts).toBe(auth);

    const old = nowSeconds() - 7200;
    const refused = NetworkContext.connect(transport.client(), { makeCurrent: false, token: await sign(keyA, {}, { iat: old, exp: old + 900 }) });
    let failure: unknown = null;
    void refused.catch((e: unknown) => (failure = e));
    for (let i = 0; i < 400 && !failure; i++) {
      host.poll();
      await new Promise((resolve) => setTimeout(resolve, 2));
    }

    expect(authErrorCodeOf(failure)).toBe("expired");
    await host.disconnect();
  });

  it("checks the token at the WebRTC offer, before creating a peer", async () => {
    const auth = AccountAuth.token({ issuer: backend.origin });
    const transport = new WebRtcServerTransport({ port: 0, host: "127.0.0.1", authorizeOffer: auth.authorizeOffer });
    const host = await NetworkContext.startHost(transport, { makeCurrent: false, authenticate: auth.authenticate, accounts: auth });
    const url = `http://127.0.0.1:${transport.port}`;

    const unsigned = await fetch(`${url}/rtc/offer`, { method: "POST", body: JSON.stringify({ sdp: "v=0", type: "offer" }) });
    expect(unsigned.status).toBe(401);
    expect(await unsigned.json()).toMatchObject({ code: "missing" });

    const expiredAt = nowSeconds() - 7200;
    const expired = await NetworkClient.connect(url, {
      makeCurrent: false,
      token: await sign(keyA, {}, { iat: expiredAt, exp: expiredAt + 900 }),
      peerConnection: RTCPeerConnection as unknown as PeerConnectionConstructor,
    }).catch((e: unknown) => e);
    expect(expired).toBeInstanceOf(SignalingError);
    expect((expired as SignalingError).status).toBe(401);
    expect(authErrorCodeOf(expired)).toBe("expired");

    const unentitled = await NetworkClient.connect(url, {
      makeCurrent: false,
      token: await sign(keyA, { ent: false, ent_until: 0, ent_status: "trial_expired" }),
      peerConnection: RTCPeerConnection as unknown as PeerConnectionConstructor,
    }).catch((e: unknown) => e);
    expect(unentitled).toBeInstanceOf(SignalingError);
    expect((unentitled as SignalingError).status).toBe(403);
    expect(authErrorCodeOf(unentitled)).toBe("subscription_required");

    let client: NetworkContext | null = null;
    void NetworkClient.connect(url, { makeCurrent: false, displayName: "Requested", token: await sign(keyA), peerConnection: RTCPeerConnection as unknown as PeerConnectionConstructor }).then((c) => (client = c));
    for (let i = 0; i < 2000 && !client; i++) {
      host.poll();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    expect(client).not.toBeNull();
    const connection = host.connections.get(client!.local.id)!;
    expect(connection.account?.id).toBe("acc_k3str3l");
    expect(connection.displayName).toBe("Kestrel");
    // The offer was verified once; the hello reused that account instead of verifying again.
    expect(backend.jwksFetches).toBe(1);

    await client!.disconnect("done");
    await host.disconnect();
  }, 20000);

  it("resolves queue accounts, enforces entitlement on queue join, and exercises WindowRateLimiter", async () => {
    const tokenAuth = AccountAuth.token({ issuer: backend.origin, serverKey: "server-key" });
    backend.entitlements.set("acc_k3str3l", { ent: true, ent_until: nowSeconds() + 3600, status: "active" });
    const jwt = await sign(keyA);
    const queued = await tokenAuth.resolveQueueAccount({ token: jwt, remoteAddress: "198.51.100.7", purpose: "queue" });
    expect(queued.accountId).toBe("acc_k3str3l");
    expect(queued.priority).toBe(true);
    expect(queued.account?.id).toBe("acc_k3str3l");

    // Unentitled accounts are refused from joining the queue, while /profile still resolves their identity.
    const expiredAuth = AccountAuth.token({ issuer: backend.origin, serverKey: "server-key" });
    backend.entitlements.set("acc_k3str3l", { ent: false, ent_until: 0, status: "trial_expired" });
    const expiredJwt = await sign(keyA, { ent: false, ent_until: 0, ent_status: "trial_expired" });
    await expectAuthError(expiredAuth.resolveQueueAccount({ token: expiredJwt, remoteAddress: "198.51.100.7", purpose: "queue" }), "subscription_required");
    const profile = await expiredAuth.resolveQueueAccount({ token: expiredJwt, remoteAddress: "198.51.100.7", purpose: "profile" });
    expect(profile.accountId).toBe("acc_k3str3l");

    // Sending a literal "guest" token is rejected as invalid in token mode.
    await expectAuthError(tokenAuth.authorizeOffer!({ token: "guest", remoteAddress: "198.51.100.7" }), "invalid");

    const devAuth = AccountAuth.dev();
    const devQueued = await devAuth.resolveQueueAccount({ token: "dev:Ada", remoteAddress: "127.0.0.1", purpose: "queue" });
    expect(devQueued.accountId).toBe("dev:ada");
    expect(devQueued.priority).toBe(true);

    let clock = 1000;
    const limiter = new WindowRateLimiter<string>({ max: 2, windowMs: 100, now: () => clock });
    expect(limiter.allow("ip1")).toBe(true);
    expect(limiter.allow("ip1")).toBe(true);
    expect(limiter.allow("ip1")).toBe(false);
    expect(limiter.isLimited("ip1")).toBe(true);
    clock += 100;
    expect(limiter.isLimited("ip1")).toBe(false);
    expect(limiter.allow("ip1")).toBe(true);
  });

  it("WebRtcServerTransport honors injectable trustedOrigins", async () => {
    const transport = new WebRtcServerTransport({
      port: 0,
      host: "127.0.0.1",
      allowedOrigins: ["https://play.example"],
      trustedOrigins: ["custom-app://shell"],
    });
    await transport.start({
      onLinkOpened: () => ({ onMessage() {}, onClosed() {} }),
    });
    try {
      const customRes = await fetch(`http://127.0.0.1:${transport.port}/status`, { headers: { Origin: "custom-app://shell" } });
      expect(customRes.headers.get("access-control-allow-origin")).toBe("custom-app://shell");

      const defaultAppRes = await fetch(`http://127.0.0.1:${transport.port}/status`, { headers: { Origin: "vast-app://app" } });
      expect(defaultAppRes.headers.get("access-control-allow-origin")).toBeNull();
    } finally {
      await transport.stop();
    }
  });
});
