import { afterEach, describe, expect, it, vi } from "vitest";
import { QueueRequestError, ServerList } from "./server-list.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("ServerList", () => {
  it("parses queue counts from GET /status and returns queue: null when absent or offline", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({
        name: "VAST EU-1",
        players: 2000,
        maxPlayers: 2000,
        accepting: true,
        auth: { mode: "token", issuer: "https://vastmmo.test", guest: true },
        queue: { total: 42, priority: 12, standard: 30 },
      }),
    );

    const full = await ServerList.query("http://eu1.example:7777/");
    expect(full.online).toBe(true);
    expect(full.name).toBe("VAST EU-1");
    expect(full.players).toBe(2000);
    expect(full.maxPlayers).toBe(2000);
    expect(full.queue).toEqual({ total: 42, priority: 12, standard: 30 });

    fetchSpy.mockResolvedValueOnce(
      jsonResponse({
        name: "Legacy Server",
        players: 5,
        maxPlayers: 100,
      }),
    );
    const legacy = await ServerList.query("http://legacy.example:7777");
    expect(legacy.online).toBe(true);
    expect(legacy.queue).toBeNull();

    fetchSpy.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const offline = await ServerList.query("http://down.example:7777");
    expect(offline.online).toBe(false);
    expect(offline.queue).toBeNull();
  });

  it("queries POST /profile and returns null gracefully on 404 or network errors", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({
        hasSave: true,
        characterCount: 2,
        characters: [
          { name: "Kael Vance", portrait: "ui/portraits/p1.png" },
          { name: "Sera Thorne", portrait: "ui/portraits/p2.png" },
        ],
      }),
    );

    const profile = await ServerList.queryProfile("http://eu1.example:7777/", "tok-123");
    expect(profile).toEqual({
      hasSave: true,
      characterCount: 2,
      characters: [
        { name: "Kael Vance", portrait: "ui/portraits/p1.png" },
        { name: "Sera Thorne", portrait: "ui/portraits/p2.png" },
      ],
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      "http://eu1.example:7777/profile",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ token: "tok-123" }),
      }),
    );

    fetchSpy.mockResolvedValueOnce(new Response("Not Found", { status: 404 }));
    expect(await ServerList.queryProfile("http://old.example:7777", "tok-123")).toBeNull();

    fetchSpy.mockRejectedValueOnce(new Error("timeout"));
    expect(await ServerList.queryProfile("http://down.example:7777", "tok-123")).toBeNull();
  });

  it("handles admitted, queued, and auth-refused responses from POST /queue/join", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    fetchSpy.mockResolvedValueOnce(
      jsonResponse({
        status: "queued",
        tier: "priority",
        position: 3,
        total: 42,
        priorityQueued: 8,
        standardQueued: 34,
        estimatedWaitSeconds: 95,
        pollAfterMs: 2500,
      }),
    );
    const queued = await ServerList.joinQueue("http://eu1.example:7777", "tok-priority");
    expect(queued).toEqual({
      status: "queued",
      tier: "priority",
      position: 3,
      total: 42,
      priorityQueued: 8,
      standardQueued: 34,
      estimatedWaitSeconds: 95,
      pollAfterMs: 2500,
    });

    fetchSpy.mockResolvedValueOnce(
      jsonResponse({
        status: "admitted",
        ticket: "ticket-abc",
        expiresAt: 999999,
        tier: "priority",
        queue: { total: 41, priority: 7, standard: 34 },
      }),
    );
    const admitted = await ServerList.joinQueue("http://eu1.example:7777", "tok-priority");
    expect(admitted).toEqual({
      status: "admitted",
      ticket: "ticket-abc",
      expiresAt: 999999,
      tier: "priority",
      queue: { total: 41, priority: 7, standard: 34 },
    });

    fetchSpy.mockResolvedValueOnce(jsonResponse({ error: "Token expired", code: "expired" }, 401));
    await expect(ServerList.joinQueue("http://eu1.example:7777", "tok-old")).rejects.toMatchObject({
      name: "QueueRequestError",
      status: 401,
      code: "expired",
    });

    fetchSpy.mockResolvedValueOnce(jsonResponse({ error: "Demo slots full", code: "guest_full" }, 503));
    try {
      await ServerList.joinQueue("http://eu1.example:7777", "guest");
      expect.unreachable("Expected QueueRequestError");
    } catch (error) {
      expect(error).toBeInstanceOf(QueueRequestError);
      expect((error as QueueRequestError).code).toBe("guest_full");
      expect((error as QueueRequestError).status).toBe(503);
    }
  });

  it("sends POST /queue/leave best-effort and never throws on errors", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy.mockResolvedValueOnce(jsonResponse({ ok: true }));

    await ServerList.leaveQueue("http://eu1.example:7777/", "tok-1", "ticket-1");
    expect(fetchSpy).toHaveBeenCalledWith(
      "http://eu1.example:7777/queue/leave",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ token: "tok-1", ticket: "ticket-1" }),
      }),
    );

    fetchSpy.mockRejectedValueOnce(new Error("network down"));
    await expect(ServerList.leaveQueue("http://eu1.example:7777", "tok-1")).resolves.toBeUndefined();
  });
});
