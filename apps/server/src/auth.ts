// Sign-in options for the dedicated server: `--auth-issuer` verifies the backend's game tokens, `--auth dev` trusts the
// client. Kept out of host.ts so the account policy can be tested on its own.
import { parseArgs } from "node:util";
import { Log } from "@radianengine/engine";
import { AccountAuth, GAME_TOKEN_AUDIENCE, normalizeIssuer } from "@radianengine/net/server";
import type { ServerOptionSpec } from "./options.ts";

/** The sign-in options {@link createServerAuth} reads, in `--help` order. */
export const AUTH_OPTIONS: readonly ServerOptionSpec[] = [
  { name: "auth-issuer", env: "VAST_AUTH_ISSUER", value: "<origin>", description: "Account backend that signs game tokens, e.g. https://vastmmo.com. Players must sign in." },
  { name: "auth-key", env: "VAST_AUTH_KEY", value: "<key>", description: "GAME_SERVER_KEY for mid-session entitlement checks. Prefer the environment variable." },
  { name: "auth-audience", env: "VAST_AUTH_AUDIENCE", value: "<aud>", description: `Required token audience. Default ${GAME_TOKEN_AUDIENCE}.` },
  { name: "auth", env: "VAST_AUTH", value: "<token|dev>", description: "dev: no sign-in, ?name= picks the name. Default: token with --auth-issuer, else dev." },
  { name: "dev-entitled", env: "VAST_DEV_ENTITLED", description: "Dev mode: every account counts as entitled (default true; set VAST_DEV_ENTITLED=0 to disable)." },
  { name: "auth-dev-force", env: "VAST_AUTH_DEV_FORCE", description: "Allow dev mode even with NODE_ENV=production." },
];

/** A sign-in configuration the server must not start with. */
export class AuthConfigError extends Error {
  /** @param message What is wrong and how to fix it. */
  constructor(message: string) {
    super(message);
    this.name = "AuthConfigError";
  }
}

/** True for the usual spellings of an enabled flag in an environment variable. */
function envFlag(value: string | undefined): boolean {
  return value !== undefined && /^(?:1|true|yes|on)$/i.test(value.trim());
}

/**
 * Build the account policy from the command line and environment:
 *
 * - `--auth-issuer <origin>` (`VAST_AUTH_ISSUER`): verify game tokens from that backend and require an active 30-day
 *   trial or subscription. Implies `--auth token`.
 * - `--auth-key <key>` (`VAST_AUTH_KEY`, or the backend's own name `GAME_SERVER_KEY`): the server-to-server key for
 *   mid-session entitlement checks. Prefer the environment: command lines are visible to other local users.
 * - `--auth-audience <aud>` (`VAST_AUTH_AUDIENCE`): the token audience, default `vast-game`.
 * - `--auth dev` (`VAST_AUTH=dev`): no verification; `?name=` picks the player's name as before. Dev accounts default
 *   to entitled (`VAST_DEV_ENTITLED=0` disables it). Refused when `NODE_ENV=production` unless `--auth-dev-force`
 *   (`VAST_AUTH_DEV_FORCE=1`) is also given.
 *
 * With neither, the server runs in dev mode outside production and refuses to start in production. Throws
 * {@link AuthConfigError} for a configuration that must not run.
 */
export function createServerAuth(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): AccountAuth {
  const { values: args } = parseArgs({
    args: [...argv],
    strict: false,
    options: {
      auth: { type: "string" },
      "auth-issuer": { type: "string" },
      "auth-key": { type: "string" },
      "auth-audience": { type: "string" },
      "dev-entitled": { type: "boolean" },
      "auth-dev-force": { type: "boolean" },
    },
  });

  const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  const issuer = text(args["auth-issuer"]) ?? text(env.VAST_AUTH_ISSUER);
  const requested = text(args.auth) ?? text(env.VAST_AUTH);
  const production = env.NODE_ENV === "production";

  if (requested !== undefined && requested !== "dev" && requested !== "token")
    throw new AuthConfigError(`Unknown --auth mode '${requested}': use 'token' (with --auth-issuer) or 'dev'.`);

  const mode = requested ?? (issuer ? "token" : "dev");
  if (mode === "dev") {
    if (production && !(args["auth-dev-force"] === true || envFlag(env.VAST_AUTH_DEV_FORCE))) {
      throw new AuthConfigError(
        requested === "dev"
          ? "Refusing --auth dev with NODE_ENV=production: anyone could join as anyone. Pass --auth-dev-force to override."
          : "No sign-in configured: set --auth-issuer (VAST_AUTH_ISSUER) to the account backend, e.g. https://vastmmo.com.",
      );
    }

    const entitled = args["dev-entitled"] === true
      ? true
      : env.VAST_DEV_ENTITLED !== undefined
        ? envFlag(env.VAST_DEV_ENTITLED)
        : true;
    Log.warning(`[Auth] dev mode: players are NOT verified and pick their own names; every account is ${entitled ? "entitled" : "unentitled"}${requested === "dev" ? "" : " (no --auth-issuer given)"}.`);
    return AccountAuth.dev({ entitled });
  }

  if (!issuer)
    throw new AuthConfigError("--auth token needs --auth-issuer (VAST_AUTH_ISSUER), the account backend's origin.");

  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    throw new AuthConfigError(`--auth-issuer '${issuer}' is not a URL.`);
  }

  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new AuthConfigError(`--auth-issuer '${issuer}' must be an http(s) origin.`);

  if (url.protocol === "http:" && production)
    Log.warning(`[Auth] --auth-issuer ${issuer} is plain HTTP in production: signing keys and entitlement answers can be tampered with in transit.`);

  const serverKey = text(args["auth-key"]) ?? text(env.VAST_AUTH_KEY) ?? text(env.GAME_SERVER_KEY);
  const audience = text(args["auth-audience"]) ?? text(env.VAST_AUTH_AUDIENCE) ?? GAME_TOKEN_AUDIENCE;
  const auth = AccountAuth.token({ issuer: normalizeIssuer(issuer), audience, serverKey });

  Log.info(`[Auth] verifying game tokens from ${auth.issuer} (audience ${audience}, active trial or subscription required)`);
  if (!serverKey)
    Log.warning("[Auth] no --auth-key (VAST_AUTH_KEY): mid-session entitlement checks fall back to each player's sign-in token claims.");

  return auth;
}
