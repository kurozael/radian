/** Admission tier in the server join queue. */
export type QueueTier = "priority" | "standard";

/** Live counts of players waiting in the join queue. */
export interface QueueCounts {
  /** Total queued players across both tiers. */
  readonly total: number;
  /** Frontier Pass subscribers waiting in the priority tier. */
  readonly priority: number;
  /** Free-play and guest players waiting in the standard tier. */
  readonly standard: number;
}

/** Response from {@link JoinQueue.join} when a slot is reserved for immediate connection. */
export interface QueueAdmittedResult {
  readonly status: "admitted";
  /** One-time reservation token to pass as `queueTicket` in `POST /rtc/offer`. */
  readonly ticket: string;
  /** Unix ms timestamp when the reservation expires if unused. */
  readonly expiresAt: number;
  /** Tier the account was admitted under. */
  readonly tier: QueueTier;
  /** Remaining queue counts after admission. */
  readonly queue: QueueCounts;
}

/** Response from {@link JoinQueue.join} when the player must wait in line. */
export interface QueueQueuedResult {
  readonly status: "queued";
  /** Tier this account currently holds in the queue. */
  readonly tier: QueueTier;
  /** 1-based position across the combined admission order (priority ahead of standard). */
  readonly position: number;
  /** Total players currently waiting in the queue. */
  readonly total: number;
  /** Players currently waiting in the priority tier. */
  readonly priorityQueued: number;
  /** Players currently waiting in the standard tier. */
  readonly standardQueued: number;
  /** Rolling estimate in seconds until admission, or null when no recent admission rate is available. */
  readonly estimatedWaitSeconds: number | null;
  /** Suggested client heartbeat interval in milliseconds. */
  readonly pollAfterMs: number;
}

/** Result of {@link JoinQueue.join}. */
export type QueueJoinResult = QueueAdmittedResult | QueueQueuedResult;

/** Summary of a single saved character on a server, returned by `POST /profile`. */
export interface ServerProfileCharacter {
  /** Display name of the character. */
  readonly name: string;
  /** Portrait asset identifier. */
  readonly portrait: string;
}

/** Per-account save summary returned by `POST /profile`. */
export interface ServerProfile {
  /** Whether this account has at least one saved character on this server. */
  readonly hasSave: boolean;
  /** Number of saved characters on this server. */
  readonly characterCount: number;
  /** Character names and portraits saved on this server. */
  readonly characters: readonly ServerProfileCharacter[];
}

/** Configuration for {@link JoinQueue}. */
export interface JoinQueueOptions {
  /** Live number of currently connected or connecting players occupying server capacity. */
  activeCount: () => number;
  /** Maximum player capacity (fixed number or dynamic callback). */
  maxPlayers: number | (() => number);
  /** Returns true when `accountId` already has an active connection on this server (bypass queue on reconnect). */
  hasActiveAccount: (accountId: string) => boolean;
  /**
   * Every account with an active connection, taken once per sweep. {@link JoinQueue.prune} asks about every queued
   * entry and every ticket on every poll, offer and status request; with `hasActiveAccount` a scan of the
   * connections, a full queue over a full server is O(queue x players) per request. Optional: without it the sweep
   * asks `hasActiveAccount` per entry.
   */
  activeAccounts?: () => ReadonlySet<string>;
  /** One-time admission ticket lifetime in milliseconds (default 30,000 ms). */
  ticketTtlMs?: number;
  /** Time in milliseconds without a heartbeat poll before a queued entry is evicted (default 15,000 ms). */
  staleTimeoutMs?: number;
  /** Suggested client poll interval in milliseconds (default 2,000 ms). */
  pollAfterMs?: number;
  /** Clock override in milliseconds since epoch, for deterministic tests. */
  now?: () => number;
  /** Custom ticket generator, for deterministic tests. */
  createTicket?: () => string;
}

/** Extra options for {@link JoinQueue.tryConsumeAdmission}. */
export interface ConsumeAdmissionOptions {
  /**
   * Dev mode only: allow consuming a valid `dev:` / `dev-ip:` ticket when the offer carried no dev name token.
   * Never enable in production token mode.
   */
  allowDevTicketFallback?: boolean;
}

/** Default reservation TTL for promoted queue tickets (30 s). */
export const DEFAULT_TICKET_TTL_MS = 30_000;

/** Default heartbeat timeout before evicting a silent queued client (15 s). */
export const DEFAULT_STALE_TIMEOUT_MS = 15_000;

/** Default polling interval returned to queued clients (2 s). */
export const DEFAULT_POLL_AFTER_MS = 2_000;

/** Rolling window used to estimate wait time from recent queue admissions (5 min). */
const ADMISSION_RATE_WINDOW_MS = 5 * 60_000;

/** Maximum recent admission timestamps kept for wait-time estimation. */
const MAX_ADMISSION_SAMPLES = 256;

interface QueueEntry {
  readonly accountId: string;
  tier: QueueTier;
  readonly enqueuedAt: number;
  readonly seq: number;
  lastSeenAt: number;
}

interface TicketReservation {
  readonly ticket: string;
  readonly accountId: string;
  tier: QueueTier;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/**
 * Two-tier priority join queue for a dedicated server.
 *
 * Frontier Pass subscribers (`priority`) are always admitted ahead of standard/guest players (`standard`), with
 * strict FIFO ordering within each tier. Promoted players receive a short-lived one-time reservation ticket so
 * nobody can steal their slot during the `/rtc/offer` handshake.
 */
export class JoinQueue {
  private readonly getActiveCount: () => number;
  private readonly getMaxPlayers: () => number;
  private readonly hasActiveAccount: (accountId: string) => boolean;
  private readonly snapshotActiveAccounts: (() => ReadonlySet<string>) | null;
  private readonly ticketTtlMs: number;
  private readonly staleTimeoutMs: number;
  private readonly pollAfterMs: number;
  private readonly now: () => number;
  private readonly createTicket: () => string;

  /** Queued accounts awaiting admission, keyed by account id. */
  private readonly entries = new Map<string, QueueEntry>();
  /** Unconsumed slot reservations keyed by ticket string. */
  private readonly tickets = new Map<string, TicketReservation>();
  /** Active ticket lookup by account id (at most one active ticket per account). */
  private readonly ticketByAccount = new Map<string, string>();
  /** Monotonic sequence counter for strict FIFO tie-breaking within the same millisecond. */
  private nextSeq = 0;
  /** Timestamps (ms) of recent queue promotions, for rolling wait-time estimates. */
  private readonly recentAdmissions: number[] = [];
  /** Timestamp (ms) when the current non-empty queue stretch started, or null when empty. */
  private queueActiveSince: number | null = null;

  constructor(options: JoinQueueOptions) {
    this.getActiveCount = options.activeCount;
    this.getMaxPlayers = typeof options.maxPlayers === "function" ? options.maxPlayers : () => options.maxPlayers as number;
    this.hasActiveAccount = options.hasActiveAccount;
    this.snapshotActiveAccounts = options.activeAccounts ?? null;
    this.ticketTtlMs = Math.max(1_000, options.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS);
    this.staleTimeoutMs = Math.max(1_000, options.staleTimeoutMs ?? DEFAULT_STALE_TIMEOUT_MS);
    this.pollAfterMs = Math.max(250, options.pollAfterMs ?? DEFAULT_POLL_AFTER_MS);
    this.now = options.now ?? Date.now;
    this.createTicket = options.createTicket ?? (() => crypto.randomUUID());
  }

  /** Configured maximum player capacity. */
  get maxPlayers(): number {
    return Math.max(0, this.getMaxPlayers());
  }

  /** Number of unconsumed, non-expired ticket reservations currently holding slots for offline accounts. */
  get reservedCount(): number {
    this.prune(this.now());
    return this.reservedSlotCount();
  }

  /** Current live counts of queued players after evicting stale entries and expired tickets. */
  counts(): QueueCounts {
    this.prune(this.now());
    let priority = 0;
    let standard = 0;
    for (const entry of this.entries.values()) {
      if (entry.tier === "priority")
        priority++;
      else
        standard++;
    }
    return { total: priority + standard, priority, standard };
  }

  /**
   * Join or heartbeat-poll the queue for `accountId`.
   *
   * Idempotent: repeated calls keep the account's original FIFO order while refreshing its heartbeat timestamp and
   * updating its tier if Frontier Pass entitlement changed mid-queue. Returns `"admitted"` with a one-time ticket
   * as soon as the account is already connected, already holds a valid ticket, or reaches the front with capacity.
   */
  join(accountId: string, priority: boolean): QueueJoinResult {
    const now = this.now();
    this.prune(now);
    const tier: QueueTier = priority ? "priority" : "standard";

    // Already-connected accounts bypass the queue (e.g. reconnecting from another tab or after drop).
    if (this.hasActiveAccount(accountId)) {
      this.entries.delete(accountId);
      this.updateQueueActiveState(now);
      const reservation = this.reuseOrIssueTicket(accountId, tier, now);
      return {
        status: "admitted",
        ticket: reservation.ticket,
        expiresAt: reservation.expiresAt,
        tier,
        queue: this.rawCounts(),
      };
    }

    // Already holding an active admission ticket: return it idempotently without double-reserving a slot.
    const existingTicketId = this.ticketByAccount.get(accountId);
    if (existingTicketId) {
      const existing = this.tickets.get(existingTicketId);
      if (existing && existing.expiresAt > now) {
        existing.tier = tier;
        this.entries.delete(accountId);
        this.updateQueueActiveState(now);
        return {
          status: "admitted",
          ticket: existing.ticket,
          expiresAt: existing.expiresAt,
          tier,
          queue: this.rawCounts(),
        };
      }
      this.deleteTicket(existingTicketId);
    }

    let entry = this.entries.get(accountId);
    const wasPreviouslyQueued = entry !== undefined;
    if (entry) {
      entry.lastSeenAt = now;
      entry.tier = tier;
    } else {
      entry = { accountId, tier, enqueuedAt: now, seq: ++this.nextSeq, lastSeenAt: now };
      this.entries.set(accountId, entry);
      if (this.queueActiveSince === null)
        this.queueActiveSince = now;
    }

    const ordered = this.orderedEntries();
    const index = ordered.findIndex((item) => item.accountId === accountId);
    const slots = this.availableSlots();

    // Admit only if enough free slots exist for this entry AND everyone ahead of it in priority/FIFO order.
    if (index >= 0 && index < slots) {
      this.entries.delete(accountId);
      if (wasPreviouslyQueued || ordered.length > 1)
        this.recordAdmission(now);
      this.updateQueueActiveState(now);
      const reservation = this.issueTicket(accountId, tier, now);
      return {
        status: "admitted",
        ticket: reservation.ticket,
        expiresAt: reservation.expiresAt,
        tier,
        queue: this.rawCounts(),
      };
    }

    const counts = this.rawCounts();
    const position = index >= 0 ? index + 1 : counts.total;
    return {
      status: "queued",
      tier,
      position,
      total: counts.total,
      priorityQueued: counts.priority,
      standardQueued: counts.standard,
      estimatedWaitSeconds: this.estimateWaitSeconds(position, now),
      pollAfterMs: this.pollAfterMs,
    };
  }

  /** Remove `accountId` from the queue and immediately release any reserved ticket it holds. */
  leave(accountId: string | null, ticket?: string): void {
    const now = this.now();
    this.prune(now);

    if (accountId) {
      this.entries.delete(accountId);
      const heldTicket = this.ticketByAccount.get(accountId);
      if (heldTicket)
        this.deleteTicket(heldTicket);
    }

    if (ticket) {
      const reservation = this.tickets.get(ticket);
      if (reservation && (!accountId || reservation.accountId === accountId))
        this.deleteTicket(ticket);
    }

    this.updateQueueActiveState(now);
  }

  /**
   * Gate for `POST /rtc/offer`. Returns true (and consumes any matching one-time ticket) if `accountId` is allowed
   * to create a peer connection right now:
   * 1. Already connected on this server (`hasActiveAccount`), OR
   * 2. Holds a valid unexpired `ticket` matching `accountId`, OR
   * 3. Queue is empty and `activeCount + reservedCount < maxPlayers`.
   */
  tryConsumeAdmission(accountId: string, ticket?: string, options?: ConsumeAdmissionOptions): boolean {
    const now = this.now();
    this.prune(now);

    if (this.hasActiveAccount(accountId)) {
      this.entries.delete(accountId);
      if (ticket) {
        const res = this.tickets.get(ticket);
        if (res && res.accountId === accountId)
          this.deleteTicket(ticket);
      }
      const held = this.ticketByAccount.get(accountId);
      if (held)
        this.deleteTicket(held);
      this.updateQueueActiveState(now);
      return true;
    }

    if (ticket) {
      const reservation = this.tickets.get(ticket);
      const devFallbackMatch =
        options?.allowDevTicketFallback === true &&
        reservation !== undefined &&
        (reservation.accountId.startsWith("dev:") || reservation.accountId.startsWith("dev-ip:"));
      if (reservation && reservation.expiresAt > now && (reservation.accountId === accountId || devFallbackMatch)) {
        this.deleteTicket(ticket);
        this.entries.delete(reservation.accountId);
        this.entries.delete(accountId);
        this.updateQueueActiveState(now);
        return true;
      }
    }

    // Direct connection without a ticket is only allowed when nobody is waiting in line and capacity is open.
    if (this.entries.size === 0 && this.availableSlots() > 0)
      return true;

    return false;
  }

  /** Evict expired reservation tickets, stale queued entries, and already-connected entries. */
  prune(now = this.now()): void {
    for (const [ticketId, reservation] of this.tickets) {
      if (reservation.expiresAt <= now)
        this.deleteTicket(ticketId);
    }

    const isActive = this.activeAccountTest();
    for (const [accountId, entry] of this.entries) {
      if (now - entry.lastSeenAt > this.staleTimeoutMs || isActive(accountId))
        this.entries.delete(accountId);
    }

    while (this.recentAdmissions.length > 0 && now - this.recentAdmissions[0] > ADMISSION_RATE_WINDOW_MS)
      this.recentAdmissions.shift();

    this.updateQueueActiveState(now);
  }

  /** Number of open slots available right now after accounting for live players and reserved tickets. */
  private availableSlots(): number {
    return Math.max(0, this.maxPlayers - (Math.max(0, this.getActiveCount()) + this.reservedSlotCount()));
  }

  /** Count active reservations whose accounts are not already counted in `activeCount`. */
  private reservedSlotCount(): number {
    let count = 0;
    const isActive = this.activeAccountTest();
    for (const reservation of this.tickets.values()) {
      if (!isActive(reservation.accountId))
        count++;
    }
    return count;
  }

  /** The membership test one sweep uses: a snapshot of the active accounts when the host offers one, else the callback. */
  private activeAccountTest(): (accountId: string) => boolean {
    if (!this.snapshotActiveAccounts || this.entries.size + this.tickets.size < 2)
      return this.hasActiveAccount;
    const active = this.snapshotActiveAccounts();
    return (accountId) => active.has(accountId);
  }

  /** Queue entries sorted strictly by tier (`priority` before `standard`) and FIFO sequence within each tier. */
  private orderedEntries(): QueueEntry[] {
    const priority: QueueEntry[] = [];
    const standard: QueueEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.tier === "priority")
        priority.push(entry);
      else
        standard.push(entry);
    }
    const byFifo = (a: QueueEntry, b: QueueEntry) => a.seq - b.seq;
    priority.sort(byFifo);
    standard.sort(byFifo);
    return [...priority, ...standard];
  }

  /** Unpruned counts (call after `prune`). */
  private rawCounts(): QueueCounts {
    let priority = 0;
    let standard = 0;
    for (const entry of this.entries.values()) {
      if (entry.tier === "priority")
        priority++;
      else
        standard++;
    }
    return { total: priority + standard, priority, standard };
  }

  /** Issue a fresh ticket reservation, replacing any older ticket for the same account. */
  private issueTicket(accountId: string, tier: QueueTier, now: number): TicketReservation {
    const previous = this.ticketByAccount.get(accountId);
    if (previous)
      this.deleteTicket(previous);

    const ticket = this.createTicket();
    const reservation: TicketReservation = {
      ticket,
      accountId,
      tier,
      createdAt: now,
      expiresAt: now + this.ticketTtlMs,
    };
    this.tickets.set(ticket, reservation);
    this.ticketByAccount.set(accountId, ticket);
    return reservation;
  }

  /** Reuse an unexpired ticket for `accountId` or create a fresh one. */
  private reuseOrIssueTicket(accountId: string, tier: QueueTier, now: number): TicketReservation {
    const existingId = this.ticketByAccount.get(accountId);
    if (existingId) {
      const existing = this.tickets.get(existingId);
      if (existing && existing.expiresAt > now) {
        existing.tier = tier;
        return existing;
      }
      this.deleteTicket(existingId);
    }
    return this.issueTicket(accountId, tier, now);
  }

  /** Delete a ticket from both maps. */
  private deleteTicket(ticket: string): void {
    const reservation = this.tickets.get(ticket);
    if (!reservation)
      return;

    this.tickets.delete(ticket);
    if (this.ticketByAccount.get(reservation.accountId) === ticket)
      this.ticketByAccount.delete(reservation.accountId);
  }

  /** Record a queue admission timestamp for rolling wait estimation. */
  private recordAdmission(now: number): void {
    this.recentAdmissions.push(now);
    if (this.recentAdmissions.length > MAX_ADMISSION_SAMPLES)
      this.recentAdmissions.splice(0, this.recentAdmissions.length - MAX_ADMISSION_SAMPLES);
  }

  /** Keep `queueActiveSince` aligned with whether anyone is currently waiting. */
  private updateQueueActiveState(now: number): void {
    if (this.entries.size === 0)
      this.queueActiveSince = null;
    else if (this.queueActiveSince === null)
      this.queueActiveSince = now;
  }

  /** Estimate seconds until `position` (1-based) is admitted from the rolling admission rate, or null if unknown. */
  private estimateWaitSeconds(position: number, now: number): number | null {
    if (this.recentAdmissions.length === 0)
      return null;

    const earliestSample = this.recentAdmissions[0];
    const windowStart = this.queueActiveSince !== null
      ? Math.max(now - ADMISSION_RATE_WINDOW_MS, Math.min(this.queueActiveSince, earliestSample))
      : earliestSample;
    const windowSeconds = Math.max(1, (now - windowStart) / 1000);
    const ratePerSecond = this.recentAdmissions.length / windowSeconds;
    if (!(ratePerSecond > 0))
      return null;

    return Math.max(1, Math.ceil(position / ratePerSecond));
  }
}
