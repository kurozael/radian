/** One stored cookie (engine `CookieItem`): its text and when it expires (unix seconds, -1 never). */
export interface CookieItem {
  /** The stored text (JSON for values set through {@link CookieContainer.set}). */
  Value: string;
  /** Expiry in unix seconds, or -1 for cookies that never expire. */
  Timeout: number;
}

/** Where a {@link CookieContainer} keeps its cookies between sessions. */
export interface CookieStore {
  /** The stored cookies of a container, or null when it has none yet. */
  load(name: string): Record<string, CookieItem> | null;
  /** Replace the stored cookies of a container. */
  save(name: string, cookies: Record<string, CookieItem>): void;
}

/** Keeps cookies for the life of the process only (tests, and servers without a data folder). */
export class MemoryCookieStore implements CookieStore {
  /** Stored containers by name. */
  private readonly containers = new Map<string, Record<string, CookieItem>>();

  load(name: string): Record<string, CookieItem> | null {
    const stored = this.containers.get(name);
    return stored ? structuredClone(stored) : null;
  }

  save(name: string, cookies: Record<string, CookieItem>): void {
    this.containers.set(name, structuredClone(cookies));
  }
}

/** The part of the Web Storage API cookies need. */
interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** The environment's `localStorage`, when it has one (browsers; Node only with web storage enabled). */
function localStorageOf(): StorageLike | undefined {
  try {
    return (globalThis as { localStorage?: StorageLike }).localStorage;
  } catch {
    return undefined;
  }
}

/** The browser's `localStorage`, one JSON entry per container (`vast.cookies.<name>`). */
export class LocalStorageCookieStore implements CookieStore {
  /** Prefix of the storage keys. */
  constructor(readonly prefix = "vast.cookies.") {}

  load(name: string): Record<string, CookieItem> | null {
    try {
      const text = localStorageOf()?.getItem(this.prefix + name);
      return text ? (JSON.parse(text) as Record<string, CookieItem>) : null;
    } catch {
      return null;
    }
  }

  save(name: string, cookies: Record<string, CookieItem>): void {
    try {
      localStorageOf()?.setItem(this.prefix + name, JSON.stringify(cookies));
    } catch {
      // Storage full or blocked (private windows): cookies last for this session only.
    }
  }
}

/** Seconds a cookie lives after it is last set or read, like the engine (30 days). */
const LIFETIME_SECONDS = 30 * 24 * 60 * 60;

/** The current unix time in seconds. */
function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Small values a game keeps between sessions (engine `CookieContainer`, `Game.Cookies`): UI choices, settings, what
 * the player has seen. Values are stored as JSON text; a cookie expires 30 days after it was last set or read unless
 * the container never expires. Ported from the engine's `engine/Sandbox.Engine/Systems/Cookies/Cookie.cs` (MIT). The
 * browser keeps them in `localStorage`; the dedicated server sets {@link CookieContainer.defaultStore} to a file
 * store. Writes are saved right away: cookies change rarely and the stores are cheap.
 */
export class CookieContainer {
  /**
   * Where new containers keep their cookies: `localStorage` when the environment has it, else memory. The
   * dedicated server replaces it with a file store before the game starts.
   */
  static defaultStore: CookieStore = localStorageOf() ? new LocalStorageCookieStore() : new MemoryCookieStore();

  /** The cookies, by key. */
  private readonly cookies: Record<string, CookieItem>;

  /** Where they are saved. */
  private readonly store: CookieStore;

  /** Whether cookies never expire. */
  private readonly noExpiration: boolean;

  /** Open (and load) the container `name`. */
  constructor(readonly name: string, options: { noExpiration?: boolean; store?: CookieStore } = {}) {
    this.store = options.store ?? CookieContainer.defaultStore;
    this.noExpiration = options.noExpiration ?? false;
    this.cookies = this.store.load(name) ?? {};
    this.clearExpired();
  }

  /** Store text under a key. */
  setString(key: string, value: string): void {
    this.cookies[key] = { Value: value, Timeout: this.noExpiration ? -1 : nowSeconds() + LIFETIME_SECONDS };
    this.save();
  }

  /** The text stored under a key, or `fallback`. */
  getString(key: string, fallback = ""): string {
    return this.tryGetString(key) ?? fallback;
  }

  /** The text stored under a key, or null (C# `TryGetString`). */
  tryGetString(key: string): string | null {
    const item = this.cookies[key];
    if (!item)
      return null;

    this.markUsed(item);
    return item.Value;
  }

  /** The JSON value stored under a key, or `fallback` when there is none or it does not parse (C# `Get<T>`). */
  get<T>(key: string, fallback: T): T {
    const json = this.tryGetString(key);
    if (json === null)
      return fallback;

    try {
      const value = JSON.parse(json) as unknown;
      return value === null && fallback !== null ? fallback : (value as T);
    } catch {
      return fallback;
    }
  }

  /** The JSON value stored under a key, or undefined (C# `TryGet<T>`). */
  tryGet<T>(key: string): T | undefined {
    const json = this.tryGetString(key);
    if (json === null)
      return undefined;

    try {
      return JSON.parse(json) as T;
    } catch {
      return undefined;
    }
  }

  /** Store a value as JSON (C# `Set<T>`). */
  set<T>(key: string, value: T): void {
    this.setString(key, JSON.stringify(value) ?? "null");
  }

  /** Remove a cookie. */
  remove(key: string): void {
    if (key in this.cookies) {
      delete this.cookies[key];
      this.save();
    }
  }

  /** Every stored key. */
  get keys(): string[] {
    return Object.keys(this.cookies);
  }

  /** Write the cookies to the store. */
  save(): void {
    this.store.save(this.name, this.cookies);
  }

  /** Push a cookie's expiry back after it is read. */
  private markUsed(item: CookieItem): void {
    if (!this.noExpiration)
      item.Timeout = nowSeconds() + LIFETIME_SECONDS;
  }

  /** Drop cookies past their expiry. */
  private clearExpired(): void {
    const now = nowSeconds();
    for (const [key, item] of Object.entries(this.cookies))
      if (item.Timeout >= 0 && item.Timeout < now)
        delete this.cookies[key];
  }
}
