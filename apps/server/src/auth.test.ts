import { describe, expect, it } from "vitest";
import { AuthConfigError, createServerAuth } from "./auth.ts";

const account = { id: "dev:x", name: "x", identities: [], entitled: false, entitledUntil: 0, expiresAt: 0 };

describe("createServerAuth", () => {
  it("verifies tokens when an issuer is given, from the command line or the environment", () => {
    const fromArgs = createServerAuth(["--auth-issuer", "https://vastmmo.com/"], {});
    expect(fromArgs.mode).toBe("token");
    expect(fromArgs.issuer).toBe("https://vastmmo.com");
    expect(fromArgs.authorizeOffer).toBeTypeOf("function");
    expect(fromArgs.checksEntitlementRemotely).toBe(false);

    const fromEnv = createServerAuth([], { VAST_AUTH_ISSUER: "https://vastmmo.com", VAST_AUTH_KEY: "secret", NODE_ENV: "production" });
    expect(fromEnv.mode).toBe("token");
    expect(fromEnv.checksEntitlementRemotely).toBe(true);
    expect(createServerAuth([], { VAST_AUTH_ISSUER: "https://vastmmo.com", GAME_SERVER_KEY: "secret" }).checksEntitlementRemotely).toBe(true);
  });

  it("runs dev mode explicitly, or by default outside production, with dev accounts entitled by default", async () => {
    const explicit = createServerAuth(["--port", "7794", "--auth", "dev"], {});
    expect(explicit.mode).toBe("dev");
    expect(explicit.authorizeOffer).toBeUndefined();
    expect(await explicit.entitlement(account)).toMatchObject({ entitled: true, status: "dev" });

    expect(createServerAuth([], {}).mode).toBe("dev");
    expect(createServerAuth(["--auth", "dev", "--dev-entitled"], {}).peekEntitlement(account).entitled).toBe(true);
    expect(createServerAuth(["--auth", "dev"], { VAST_DEV_ENTITLED: "1" }).peekEntitlement(account).entitled).toBe(true);
    expect(createServerAuth(["--auth", "dev"], { VAST_DEV_ENTITLED: "0" }).peekEntitlement(account).entitled).toBe(false);
  });

  it("refuses dev mode in production unless forced", () => {
    expect(() => createServerAuth(["--auth", "dev"], { NODE_ENV: "production" })).toThrow(/NODE_ENV=production/);
    expect(() => createServerAuth([], { NODE_ENV: "production" })).toThrow(/--auth-issuer/);
    expect(createServerAuth(["--auth", "dev", "--auth-dev-force"], { NODE_ENV: "production" }).mode).toBe("dev");
    expect(createServerAuth(["--auth", "dev"], { NODE_ENV: "production", VAST_AUTH_DEV_FORCE: "true" }).mode).toBe("dev");
  });

  it("rejects configurations that cannot work", () => {
    expect(() => createServerAuth(["--auth", "token"], {})).toThrow(AuthConfigError);
    expect(() => createServerAuth(["--auth", "steam"], {})).toThrow(/Unknown --auth mode/);
    expect(() => createServerAuth(["--auth-issuer", "vastmmo.com"], {})).toThrow(AuthConfigError);
    expect(() => createServerAuth(["--auth-issuer", "ftp://vastmmo.com"], {})).toThrow(/http/);
  });
});
