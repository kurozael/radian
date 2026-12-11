import { describe, expect, it } from "vitest";
import { ServerOptionError, parseServerOptions, serverHelp } from "./options.ts";

const defaults = { assets: "assets", tickRate: 50, maxPlayers: 2000 };

describe("server options", () => {
  it("uses the project's defaults with no arguments", () => {
    const options = parseServerOptions([], {}, defaults);
    expect(options).toMatchObject({ port: 7777, name: undefined, tickRate: 50, maxPlayers: 2000, portRange: null, iceUdpMux: false, publicIp: undefined, origins: undefined, shutdownTimeoutSeconds: 15 });
  });

  it("reads the command line before the environment", () => {
    const env = { VAST_PORT: "7800", VAST_SERVER_NAME: "VAST EU-1", VAST_PUBLIC_IP: "203.0.113.10", VAST_ICE_PORT_RANGE: "40000-42999", VAST_TRUST_PROXY: "1", VAST_ALLOWED_ORIGINS: "https://play.example.com/, https://beta.example.com" };
    const options = parseServerOptions(["--port", "7793", "--name", "VAST EU-2"], env, defaults);
    expect(options.port).toBe(7793);
    expect(options.name).toBe("VAST EU-2");
    expect(options.publicIp).toBe("203.0.113.10");
    expect(options.portRange).toEqual({ begin: 40000, end: 42999 });
    expect(options.trustProxy).toBe(true);
    expect(options.origins).toEqual(["https://play.example.com", "https://beta.example.com"]);
  });

  it("runs WebRTC on the game thread unless --peer-thread or VAST_PEER_THREAD asks for a thread of its own", () => {
    expect(parseServerOptions([], {}, defaults).peerThread).toBe(false);
    expect(parseServerOptions(["--peer-thread"], {}, defaults).peerThread).toBe(true);
    expect(parseServerOptions([], { VAST_PEER_THREAD: "1" }, defaults).peerThread).toBe(true);
    expect(parseServerOptions([], { VAST_PEER_THREAD: "0" }, defaults).peerThread).toBe(false);
  });

  it("reads server display name from VAST_SERVER_NAME when --name is omitted", () => {
    const options = parseServerOptions([], { VAST_SERVER_NAME: "  VAST NA-East  " }, defaults);
    expect(options.name).toBe("VAST NA-East");
  });

  it("passes unknown options through for the project and sign-in", () => {
    expect(() => parseServerOptions(["--no-demo", "--auth-issuer", "https://vastmmo.com"], {}, defaults)).not.toThrow();
  });

  it("refuses values that would fail later or silently", () => {
    const bad: Array<[string[], RegExp]> = [
      [["--port", "70000"], /--port/],
      [["--port-range", "1000-2000"], /--port-range/],
      [["--port-range", "5000-4000"], /--port-range/],
      [["--port-range", "a-b"], /--port-range/],
      [["--public-ip", "game.example.com"], /IP address/],
      [["--bind", "eth0"], /IP address/],
      [["--ice-udp-mux"], /needs --port-range/],
      [["--tls-cert", "cert.pem"], /go together/],
      [["--tls-cert", "missing.pem", "--tls-key", "missing.key"], /does not exist/],
      [["--tick", "0"], /--tick/],
      [["--shutdown-timeout", "-1"], /--shutdown-timeout/],
      [["--public-ip"], /needs a value/],
    ];

    for (const [argv, message] of bad)
      expect(() => parseServerOptions(argv, {}, defaults), argv.join(" ")).toThrow(message);

    expect(() => parseServerOptions(["--port", "x"], {}, defaults)).toThrow(ServerOptionError);
  });

  it("accepts a single-port range for the UDP mux", () => {
    const options = parseServerOptions(["--port-range", "40000", "--ice-udp-mux"], {}, defaults);
    expect(options.portRange).toEqual({ begin: 40000, end: 40000 });
    expect(options.iceUdpMux).toBe(true);
  });

  it("lists every option with its environment variable, plus extra sections", () => {
    const help = serverHelp("Vast", [{ heading: "Sign-in options:", options: [{ name: "auth-issuer", env: "VAST_AUTH_ISSUER", value: "<origin>", description: "Backend." }] }]);
    for (const text of ["--name <name>", "[VAST_SERVER_NAME]", "--public-ip <address>", "[VAST_PUBLIC_IP]", "--port-range <first-last>", "Sign-in options:", "[VAST_AUTH_ISSUER]"])
      expect(help).toContain(text);
  });
});
