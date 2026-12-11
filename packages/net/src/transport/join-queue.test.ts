import { describe, expect, it } from "vitest";
import { JoinQueue } from "./join-queue.ts";

describe("JoinQueue", () => {
  it("admits immediately when capacity is open and consumes the one-time ticket", () => {
    let now = 1_000;
    let active = 0;
    let seq = 0;
    const queue = new JoinQueue({
      activeCount: () => active,
      maxPlayers: 2,
      hasActiveAccount: () => false,
      now: () => now,
      createTicket: () => `ticket-${++seq}`,
    });

    const first = queue.join("acc_1", false);
    expect(first).toEqual({
      status: "admitted",
      ticket: "ticket-1",
      expiresAt: 31_000,
      tier: "standard",
      queue: { total: 0, priority: 0, standard: 0 },
    });
    expect(queue.reservedCount).toBe(1);

    // Wrong account cannot steal the ticket.
    expect(queue.tryConsumeAdmission("acc_2", "ticket-1")).toBe(true); // Queue is empty and 1 slot still open!
    active = 1; // Now active(1) + reserved(1) = 2 (full).
    expect(queue.tryConsumeAdmission("acc_3", "ticket-1")).toBe(false);

    // Correct account consumes the ticket once; reusing it fails when full.
    expect(queue.tryConsumeAdmission("acc_1", "ticket-1")).toBe(true);
    expect(queue.reservedCount).toBe(0);
    active = 2;
    expect(queue.tryConsumeAdmission("acc_1", "ticket-1")).toBe(false);
  });

  it("prioritizes Frontier Pass subscribers ahead of standard players with strict FIFO within each tier", () => {
    let now = 10_000;
    let active = 2;
    let seq = 0;
    const queue = new JoinQueue({
      activeCount: () => active,
      maxPlayers: 2,
      hasActiveAccount: () => false,
      now: () => now,
      createTicket: () => `t-${++seq}`,
    });

    // Standard players queue first.
    const s1 = queue.join("std_1", false);
    const s2 = queue.join("std_2", false);
    expect(s1).toMatchObject({ status: "queued", tier: "standard", position: 1, total: 1, priorityQueued: 0, standardQueued: 1 });
    expect(s2).toMatchObject({ status: "queued", tier: "standard", position: 2, total: 2, priorityQueued: 0, standardQueued: 2 });

    // Priority players join later and move strictly ahead of standard players (FIFO among themselves).
    const p1 = queue.join("pro_1", true);
    const p2 = queue.join("pro_2", true);
    expect(p1).toMatchObject({ status: "queued", tier: "priority", position: 1, total: 3, priorityQueued: 1, standardQueued: 2 });
    expect(p2).toMatchObject({ status: "queued", tier: "priority", position: 2, total: 4, priorityQueued: 2, standardQueued: 2 });
    expect(queue.counts()).toEqual({ total: 4, priority: 2, standard: 2 });

    // Standard players see their updated positions behind both priority players.
    expect(queue.join("std_1", false)).toMatchObject({ status: "queued", position: 3, total: 4 });
    expect(queue.join("std_2", false)).toMatchObject({ status: "queued", position: 4, total: 4 });

    // One slot opens: standard and second priority player cannot jump ahead of pro_1!
    active = 1;
    expect(queue.join("std_1", false)).toMatchObject({ status: "queued", position: 3 });
    expect(queue.join("pro_2", true)).toMatchObject({ status: "queued", position: 2 });

    // pro_1 polls and gets the reserved slot.
    const admittedP1 = queue.join("pro_1", true);
    expect(admittedP1).toMatchObject({ status: "admitted", ticket: "t-1", tier: "priority", queue: { total: 3, priority: 1, standard: 2 } });

    // Nobody can steal pro_1's reserved slot before /rtc/offer.
    expect(queue.tryConsumeAdmission("std_1")).toBe(false);
    expect(queue.join("pro_2", true)).toMatchObject({ status: "queued", position: 1, total: 3 });

    // pro_1 consumes ticket and connects (active returns to 2).
    expect(queue.tryConsumeAdmission("pro_1", "t-1")).toBe(true);
    active = 2;

    // Two slots open: pro_2 and std_1 are admitted next, while std_2 remains queued.
    active = 0;
    const admittedP2 = queue.join("pro_2", true);
    expect(admittedP2).toMatchObject({ status: "admitted", tier: "priority" });
    const admittedS1 = queue.join("std_1", false);
    expect(admittedS1).toMatchObject({ status: "admitted", tier: "standard" });
    expect(queue.join("std_2", false)).toMatchObject({ status: "queued", position: 1, total: 1 });
  });

  it("keeps FIFO order on idempotent re-polls and supports mid-queue tier upgrade and downgrade", () => {
    let now = 5_000;
    const queue = new JoinQueue({
      activeCount: () => 1,
      maxPlayers: 1,
      hasActiveAccount: () => false,
      now: () => now,
    });

    queue.join("a", false);
    now += 100;
    queue.join("b", false);
    now += 100;
    queue.join("p", true);

    // Re-polling keeps original FIFO position.
    now += 1_000;
    expect(queue.join("a", false)).toMatchObject({ status: "queued", position: 2 });
    expect(queue.join("b", false)).toMatchObject({ status: "queued", position: 3 });

    // Player "a" subscribes to Frontier Pass mid-queue -> moves into priority ahead of "p" (original FIFO timestamp preserved).
    now += 1_000;
    expect(queue.join("a", true)).toMatchObject({ status: "queued", tier: "priority", position: 1, priorityQueued: 2, standardQueued: 1 });
    expect(queue.join("p", true)).toMatchObject({ status: "queued", tier: "priority", position: 2 });

    // Downgrade "a" back to standard -> returns ahead of "b" and behind "p".
    now += 1_000;
    expect(queue.join("a", false)).toMatchObject({ status: "queued", tier: "standard", position: 2, priorityQueued: 1, standardQueued: 2 });
    expect(queue.join("b", false)).toMatchObject({ status: "queued", tier: "standard", position: 3 });
  });

  it("evicts stale queued entries and expired reservation tickets", () => {
    let now = 0;
    let active = 1;
    let seq = 0;
    const queue = new JoinQueue({
      activeCount: () => active,
      maxPlayers: 1,
      hasActiveAccount: () => false,
      ticketTtlMs: 30_000,
      staleTimeoutMs: 15_000,
      now: () => now,
      createTicket: () => `t-${++seq}`,
    });

    queue.join("silent_pro", true);
    queue.join("active_std", false);
    expect(queue.counts()).toEqual({ total: 2, priority: 1, standard: 1 });

    // Advance 10s: active_std heartbeats, silent_pro does not.
    now += 10_000;
    expect(queue.join("active_std", false)).toMatchObject({ status: "queued", position: 2 });

    // Advance 6s (16s since silent_pro was seen): silent_pro is evicted.
    now += 6_000;
    expect(queue.join("active_std", false)).toMatchObject({ status: "queued", position: 1, total: 1, priorityQueued: 0, standardQueued: 1 });

    // Open slot -> active_std gets ticket t-1.
    active = 0;
    const admitted = queue.join("active_std", false);
    expect(admitted).toMatchObject({ status: "admitted", ticket: "t-1" });
    expect(queue.reservedCount).toBe(1);

    // Another player is blocked while t-1 is alive, and keeps heartbeating every 10s.
    expect(queue.join("next_std", false)).toMatchObject({ status: "queued", position: 1 });
    now += 10_000;
    expect(queue.join("next_std", false)).toMatchObject({ status: "queued", position: 1 });
    now += 10_000;
    expect(queue.join("next_std", false)).toMatchObject({ status: "queued", position: 1 });

    // Advance past 30s TTL -> t-1 expires while next_std is still waiting in line, so t-1 is rejected and next_std is promoted.
    now += 10_001;
    expect(queue.tryConsumeAdmission("active_std", "t-1")).toBe(false);
    expect(queue.join("next_std", false)).toMatchObject({ status: "admitted", ticket: "t-2" });
  });

  it("releases queue position and reserved tickets immediately on leave", () => {
    let now = 0;
    let active = 1;
    let seq = 0;
    const queue = new JoinQueue({
      activeCount: () => active,
      maxPlayers: 1,
      hasActiveAccount: () => false,
      now: () => now,
      createTicket: () => `t-${++seq}`,
    });

    queue.join("p1", true);
    queue.join("s1", false);
    active = 0;

    const admitted = queue.join("p1", true);
    expect(admitted).toMatchObject({ status: "admitted", ticket: "t-1" });
    expect(queue.join("s1", false)).toMatchObject({ status: "queued", position: 1 });

    // p1 leaves -> reservation freed immediately and s1 enters.
    queue.leave("p1", "t-1");
    expect(queue.reservedCount).toBe(0);
    expect(queue.join("s1", false)).toMatchObject({ status: "admitted", ticket: "t-2" });

    // Leaving by ticket alone also releases reservation.
    queue.leave(null, "t-2");
    expect(queue.reservedCount).toBe(0);
  });

  it("admits already-connected accounts immediately without consuming capacity", () => {
    const activeAccounts = new Set(["acc_online"]);
    const queue = new JoinQueue({
      activeCount: () => activeAccounts.size,
      maxPlayers: 1,
      hasActiveAccount: (id) => activeAccounts.has(id),
    });

    queue.join("acc_waiting", true);
    const reconnect = queue.join("acc_online", false);
    expect(reconnect.status).toBe("admitted");
    expect(queue.reservedCount).toBe(0);
    expect(queue.tryConsumeAdmission("acc_online")).toBe(true);
    expect(queue.counts()).toEqual({ total: 1, priority: 1, standard: 0 });
  });

  it("sweeps the queue against one snapshot of the active accounts instead of asking per entry", () => {
    const online = new Set(["acc_1", "acc_2"]);
    let perAccountCalls = 0;
    let snapshots = 0;
    const queue = new JoinQueue({
      activeCount: () => online.size,
      maxPlayers: 2,
      hasActiveAccount: (id) => {
        perAccountCalls++;
        return online.has(id);
      },
      activeAccounts: () => {
        snapshots++;
        return new Set(online);
      },
    });

    queue.join("acc_a", false);
    queue.join("acc_b", false);
    queue.join("acc_c", false);
    expect(queue.counts().total).toBe(3);
    // acc_b reconnects on its own: the next sweep must drop it from the line using the snapshot.
    online.add("acc_b");
    perAccountCalls = 0;
    snapshots = 0;
    queue.prune();
    expect(queue.counts().total).toBe(2);
    expect(snapshots).toBeGreaterThan(0);
    expect(perAccountCalls).toBe(0);
  });

  it("tracks rolling admission rate for estimatedWaitSeconds", () => {
    let now = 0;
    let active = 1;
    const queue = new JoinQueue({
      activeCount: () => active,
      maxPlayers: 1,
      hasActiveAccount: () => false,
      now: () => now,
    });

    const first = queue.join("u1", false);
    const second = queue.join("u2", false);
    const third = queue.join("u3", false);
    expect(first).toMatchObject({ status: "queued", estimatedWaitSeconds: null });
    expect(second).toMatchObject({ status: "queued", estimatedWaitSeconds: null });
    expect(third).toMatchObject({ status: "queued", estimatedWaitSeconds: null });

    // At t=10s, u1 is admitted from queue (1 admission over 10s => 0.1/s).
    now = 10_000;
    active = 0;
    expect(queue.join("u1", false)).toMatchObject({ status: "admitted" });
    // u1 connects -> active back to 1.
    expect(queue.tryConsumeAdmission("u1", (queue.join("u1", false) as { ticket: string }).ticket)).toBe(true);
    active = 1;

    // Position 1 expects ~10s, position 2 expects ~20s.
    expect(queue.join("u2", false)).toMatchObject({ status: "queued", position: 1, estimatedWaitSeconds: 10 });
    expect(queue.join("u3", false)).toMatchObject({ status: "queued", position: 2, estimatedWaitSeconds: 20 });
  });
});
