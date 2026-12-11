import { Log } from "@radianengine/engine";
import type { Connection } from "./session.ts";

/**
 * How often one connection may make the calls of one budget: a token bucket with `burst` tokens that refills at
 * `perMinute`. A call takes a token; a call with none left is refused, and `kickAfter` refusals in a row (a client that
 * keeps sending while refused, which no honest client does) drop the connection.
 */
export interface RateBudget {
  /** Calls an idle connection may make at once (the bucket's capacity). */
  burst: number;
  /** Calls the bucket refills per minute (the sustained rate); 0 never refills. */
  perMinute: number;
  /** Consecutive refused calls before the connection is dropped; 0 never drops. */
  kickAfter: number;
  /**
   * The disconnect reason the connection is dropped with (what the client shows); a game passes a localization token
   * its client resolves. Default "Too many requests".
   */
  kickReason?: string;
}

/** A defined budget and its slot in every connection's state. */
interface BudgetSlot extends RateBudget {
  name: string;
  index: number;
}

/** Floats of per-connection state per budget: tokens, the time they were last refilled, refusals in a row. */
const SLOT_SIZE = 3;

/** Counters for the status endpoint and tests. */
export interface RateLimitStats {
  /** Calls refused for being over budget. */
  refused: number;
  /** Connections dropped for sending on while refused. */
  kicked: number;
}

/**
 * Per-connection request budgets for the host (engine code has none: a Steam client cannot send an RPC in a loop the
 * way a browser tab can). Games define named budgets ({@link define}) and name one on a host RPC
 * (`@Rpc.host({ budget: "chat" })`, `@Entity.host({ budget: "orders" })`); the host checks {@link allow} before running
 * a remote caller's request. State lives on the connection itself, so a check is a few float operations and never
 * allocates after the first call.
 */
export class RateLimiter {
  /** Defined budgets in slot order. */
  private readonly slots: BudgetSlot[] = [];

  /** Budget slot by name. */
  private readonly byName = new Map<string, BudgetSlot>();

  /** Names already warned about as undefined, so a hot path logs once. */
  private readonly warnedUndefined = new Set<string>();

  /** Counters since the process started. */
  readonly stats: RateLimitStats = { refused: 0, kicked: 0 };

  /** The clock, in milliseconds (tests replace it). */
  clock: () => number = () => performance.now();

  /**
   * Define (or, on code hotload, redefine) the budget `name`. Redefining keeps the slot, so connections with state keep
   * it; the new numbers apply from the next call.
   */
  define(name: string, budget: RateBudget): void {
    const existing = this.byName.get(name);
    if (existing) {
      Object.assign(existing, budget);
      return;
    }

    const slot: BudgetSlot = { ...budget, name, index: this.slots.length };
    this.slots.push(slot);
    this.byName.set(name, slot);
  }

  /** The defined budget `name`, or null. */
  get(name: string): Readonly<RateBudget> | null {
    return this.byName.get(name) ?? null;
  }

  /** Every defined budget by name (for documentation and status). */
  budgets(): ReadonlyMap<string, Readonly<RateBudget>> {
    return this.byName;
  }

  /**
   * The slot index of budget `name`, for callers that check often: -1 when undefined, which {@link allowIndex} treats as
   * unlimited (the name is logged once, since it is a programming error, not an attack).
   */
  indexOf(name: string): number {
    const slot = this.byName.get(name);
    if (slot)
      return slot.index;

    if (!this.warnedUndefined.has(name)) {
      this.warnedUndefined.add(name);
      Log.warning(`RateLimiter: budget "${name}" is not defined; calls naming it are not limited`);
    }

    return -1;
  }

  /** Whether `connection` may make one more call of budget `name` now (see {@link allowIndex}). */
  allow(connection: Connection, name: string): boolean {
    return this.allowIndex(connection, this.indexOf(name));
  }

  /**
   * Whether `connection` may make one more call of the budget at `index` now. Takes a token when it may; otherwise
   * counts the refusal and, past the budget's `kickAfter`, drops the connection with the budget's reason. An
   * undefined budget (`index` -1) and the local connection are never limited.
   */
  allowIndex(connection: Connection, index: number): boolean {
    if (index < 0 || connection.isLocal)
      return true;

    const slot = this.slots[index];
    let state = connection._rate;
    if (!state || state.length < this.slots.length * SLOT_SIZE) {
      // First check for this connection, or a budget defined since its state was made: every new slot starts full.
      const grown = new Float64Array(this.slots.length * SLOT_SIZE);
      const known = state ? state.length / SLOT_SIZE : 0;
      if (state)
        grown.set(state);

      for (let i = known; i < this.slots.length; i++)
        grown[i * SLOT_SIZE] = this.slots[i].burst;

      connection._rate = state = grown;
    }

    const base = index * SLOT_SIZE;
    const now = this.clock();
    const last = state[base + 1];
    let tokens = state[base];
    if (last > 0 && now > last)
      tokens = Math.min(slot.burst, tokens + ((now - last) / 60_000) * slot.perMinute);

    state[base + 1] = now;

    if (tokens >= 1) {
      state[base] = tokens - 1;
      state[base + 2] = 0;
      return true;
    }

    state[base] = tokens;
    const refused = ++state[base + 2];
    this.stats.refused++;
    if (refused === 1)
      Log.warning(`RateLimiter: ${connection} is over its "${slot.name}" budget (${slot.burst} at once, ${slot.perMinute} a minute); dropping calls`);

    if (slot.kickAfter > 0 && refused >= slot.kickAfter) {
      this.stats.kicked++;
      Log.warning(`RateLimiter: dropping ${connection} after ${refused} refused "${slot.name}" calls in a row`);
      connection.kick(slot.kickReason ?? "Too many requests");
    }

    return false;
  }

  /** Forget every budget (tests). Connections keep their state arrays, which the next check resizes. */
  reset(): void {
    this.slots.length = 0;
    this.byName.clear();
    this.warnedUndefined.clear();
    this.stats.refused = 0;
    this.stats.kicked = 0;
  }
}

/** The process-wide limiter the RPC layers check. */
export const RateLimits = new RateLimiter();

/** Options for {@link WindowRateLimiter}. */
export interface WindowRateLimiterOptions {
  /** Maximum events allowed for one key inside a single sliding window. */
  readonly max: number;
  /** Sliding window duration in milliseconds. */
  readonly windowMs: number;
  /** Sweep expired keys once the table reaches this many entries (default 1024). */
  readonly sweepSize?: number;
  /** Clock in milliseconds (default `Date.now`). */
  readonly now?: () => number;
}

/**
 * Sliding-window rate limiter keyed by an arbitrary identity, IP address, or connection object.
 * Used for non-RPC admission/report throttles where a simple count-per-window suffices.
 */
export class WindowRateLimiter<K = string> {
  /** Recorded attempt timestamps (ms) per key. */
  private readonly entries = new Map<K, number[]>();

  /** Maximum events allowed per key inside {@link windowMs}. */
  readonly max: number;

  /** Sliding window length in milliseconds. */
  readonly windowMs: number;

  /** Map size threshold that triggers sweeping completely expired keys. */
  private readonly sweepSize: number;

  /** Clock in milliseconds. */
  private readonly now: () => number;

  /** @param options Sliding window size, limit, sweep threshold, and optional clock. */
  constructor(options: WindowRateLimiterOptions) {
    this.max = Math.max(1, options.max);
    this.windowMs = Math.max(1, options.windowMs);
    this.sweepSize = Math.max(1, options.sweepSize ?? 1024);
    this.now = options.now ?? Date.now;
  }

  /**
   * Check whether `key` is currently at or above the window limit without recording an event.
   * Expired timestamps for `key` are pruned.
   */
  isLimited(key: K): boolean {
    const nowMs = this.now();
    const recent = this.recentFor(key, nowMs);
    if (recent.length > 0)
      this.entries.set(key, recent);
    else
      this.entries.delete(key);
    return recent.length >= this.max;
  }

  /** Record one event for `key` at the current timestamp. */
  record(key: K): void {
    const nowMs = this.now();
    const recent = this.recentFor(key, nowMs);
    recent.push(nowMs);
    this.entries.set(key, recent);
    this.prune();
  }

  /**
   * Atomically check and record one event for `key`. Returns `true` if allowed (and recorded),
   * or `false` if `key` has already reached {@link max} events inside the current window.
   */
  allow(key: K): boolean {
    const nowMs = this.now();
    const recent = this.recentFor(key, nowMs);
    if (recent.length >= this.max) {
      this.entries.set(key, recent);
      return false;
    }
    recent.push(nowMs);
    this.entries.set(key, recent);
    this.prune();
    return true;
  }

  /** Drop keys whose newest timestamp has aged out of the window once the table grows past `sweepSize` (or when `force` is true). */
  prune(force = false): void {
    if (!force && this.entries.size < this.sweepSize)
      return;
    const nowMs = this.now();
    for (const [key, timestamps] of this.entries) {
      if (timestamps.length === 0 || nowMs - timestamps[timestamps.length - 1] >= this.windowMs)
        this.entries.delete(key);
    }
  }

  /** Clear all tracked rate-limit state (e.g. on session reset or in tests). */
  clear(): void {
    this.entries.clear();
  }

  /** Active timestamps for `key` within `[nowMs - windowMs, nowMs]`. */
  private recentFor(key: K, nowMs: number): number[] {
    const existing = this.entries.get(key);
    if (!existing)
      return [];
    return existing.filter((t) => nowMs - t < this.windowMs);
  }
}
