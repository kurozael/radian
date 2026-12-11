import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { clientContentSecurityPolicy, clientSecurityHeaders, connectSources, inlineScriptHashes, projectServers } from "./csp.mjs";

/** Each directive of a policy by name. */
function directives(csp: string): Record<string, string> {
  return Object.fromEntries(csp.split(";").map((part) => part.trim()).filter(Boolean).map((part) => [part.split(" ")[0], part.slice(part.indexOf(" ") + 1)]));
}

describe("client Content-Security-Policy", () => {
  it("hashes the inline loader and leaves data blocks and external scripts alone", () => {
    const loader = "(() => { console.log('boot'); })();";
    const html = `<html><body><script type="application/json" id="vast-boot-config">{"a":1}</script><script>${loader}</script><script type="module" crossorigin src="/static/index-abc.js"></script></body></html>`;
    const hash = `'sha256-${createHash("sha256").update(loader).digest("base64")}'`;
    expect(inlineScriptHashes(html)).toEqual([hash]);
    expect(inlineScriptHashes("<html></html>")).toEqual([]);
    const policy = directives(clientContentSecurityPolicy({ html }));
    expect(policy["script-src"]).toBe(`'self' 'wasm-unsafe-eval' ${hash}`);
    expect(policy["script-src"]).not.toContain("'unsafe-inline'");
    expect(policy["script-src"]).not.toContain("'unsafe-eval'");
  });

  it("lets the client reach itself, the account backend and the game servers, and nothing else", () => {
    const policy = directives(clientContentSecurityPolicy({ connect: ["https://vastmmo.com/", "https://game.vastmmo.com", "https://vastmmo.com", "not a url", ""] }));
    expect(policy["connect-src"]).toBe("'self' https://vastmmo.com https://game.vastmmo.com");
    expect(policy["default-src"]).toBe("'self'");
    expect(policy["worker-src"]).toBe("'self'");
    expect(policy["img-src"]).toBe("'self' data: blob:");
    expect(policy["style-src"]).toBe("'self' 'unsafe-inline'");
    expect(policy["object-src"]).toBe("'none'");
    expect(policy["frame-src"]).toBe("'none'");
    expect(policy["frame-ancestors"]).toBe("'none'");
    expect(policy["base-uri"]).toBe("'self'");
    expect(policy["form-action"]).toBe("'self'");
    expect(policy["media-src"]).toBe("'self'");
    expect(policy["font-src"]).toBe("'self'");
    // Stripe is not needed: checkout opens in a tab of its own.
    expect(clientContentSecurityPolicy({ connect: ["https://vastmmo.com"] })).not.toContain("stripe");
  });

  it("stands in a scheme for a {host} server, whose host is only known on the page", () => {
    expect(connectSources(["https://{host}:7777", "http://{host}:7777", "https://{host}:7777"])).toEqual(["https:", "http:"]);
  });

  it("takes the project's published servers, else its development ones", () => {
    expect(projectServers({ ServerList: { Servers: ["http://{host}:7777"], PublishedServers: ["https://game.vastmmo.com"] } })).toEqual(["https://game.vastmmo.com"]);
    expect(projectServers({ ServerList: { Servers: ["http://{host}:7777"] } })).toEqual(["http://{host}:7777"]);
    expect(projectServers({})).toEqual([]);
    expect(projectServers(null)).toEqual([]);
  });

  it("puts the policy on the document only, so workers keep running their transcoder", () => {
    const headers = clientSecurityHeaders("default-src 'self'");
    expect(headers.every).toEqual(["X-Content-Type-Options: nosniff", "Referrer-Policy: strict-origin-when-cross-origin", "X-Frame-Options: DENY"]);
    expect(headers.document).toEqual(["Content-Security-Policy: default-src 'self'"]);
  });
});
