/**
 * Persistent pipeline prewarm manifest (Borealis `SurfacePipelineManifest`): records compiled
 * `(shaderName, comboMask, msaaSamples, passFamily, overrideKey)` tuples to `localStorage` with versioned
 * invalidation and bounded LRU size so the renderer can prewarm hot pipelines asynchronously during boot/loading.
 */

/** Wire format version; bumping invalidates older manifests cleanly. */
export const PIPELINE_MANIFEST_VERSION = 1;

/** Default `localStorage` key. */
export const DEFAULT_PIPELINE_MANIFEST_KEY = "vast.pipelineManifest.v1";

/** Default cap on stored entries so localStorage stays compact and boot prewarming stays fast. */
export const DEFAULT_PIPELINE_MANIFEST_MAX_ENTRIES = 256;

/** Render pass family a compiled pipeline belongs to. */
export type PipelinePassFamily = "color" | "colorMrt" | "shadow" | "localShadow" | "depthOnlyPrepass";

const VALID_PASS_FAMILIES = new Set<string>(["color", "colorMrt", "shadow", "localShadow", "depthOnlyPrepass"]);

/** One persisted pipeline specialization entry. */
export interface PipelineManifestEntry {
  /** Shader path, e.g. `shaders/complex.shader` or `shaders/structure.shader`. */
  shaderName: string;
  /** Bitmask of enabled static combos (`ShaderDefinition.combos`). */
  comboMask: number;
  /** MSAA sample count (1 or 4). */
  msaaSamples: number;
  /** Pass family (`color`, `colorMrt`, `shadow`, `localShadow`, `depthOnlyPrepass`). */
  passFamily: PipelinePassFamily;
  /** Canonical WGSL override specialization key (e.g. from `lightingOverrideKey`). */
  overrideKey: string;
}

/** Minimal Storage interface (matches `window.localStorage`, injectable for unit tests). */
export interface ManifestStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Options for constructing a {@link PipelineManifest}. */
export interface PipelineManifestOptions {
  /** Storage key; defaults to {@link DEFAULT_PIPELINE_MANIFEST_KEY}. */
  storageKey?: string;
  /** Optional engine/shader schema tag; mismatched tags invalidate persisted entries on load. */
  schemaVersion?: string;
  /** Maximum number of entries retained (LRU eviction); defaults to {@link DEFAULT_PIPELINE_MANIFEST_MAX_ENTRIES}. */
  maxEntries?: number;
  /** Backing storage; defaults to `globalThis.localStorage` when available, or null for memory-only mode. */
  storage?: ManifestStorageLike | null;
}

/** Serialized envelope stored in `localStorage`. */
interface PersistedManifest {
  version: number;
  schema?: string;
  entries: PipelineManifestEntry[];
}

/** Filter predicate for {@link PipelineManifest.entriesFor}. */
export interface PipelineManifestFilter {
  msaaSamples?: number;
  overrideKey?: string;
  passFamily?: PipelinePassFamily;
}

/** Canonical deduplication key for a {@link PipelineManifestEntry}. */
export function pipelineManifestEntryKey(entry: PipelineManifestEntry): string {
  return `${entry.shaderName.toLowerCase()}|${entry.comboMask}|${entry.msaaSamples}|${entry.passFamily}|${entry.overrideKey}`;
}

function defaultStorage(): ManifestStorageLike | null {
  try {
    const g = globalThis as { localStorage?: ManifestStorageLike };
    if (g.localStorage && typeof g.localStorage.getItem === "function" && typeof g.localStorage.setItem === "function")
      return g.localStorage;
  } catch {
    // Storage access can throw in restricted or private browsing contexts.
  }
  return null;
}

function isValidEntry(raw: unknown): raw is PipelineManifestEntry {
  if (!raw || typeof raw !== "object")
    return false;
  const e = raw as Record<string, unknown>;
  return (
    typeof e.shaderName === "string" &&
    e.shaderName.length > 0 &&
    typeof e.comboMask === "number" &&
    Number.isInteger(e.comboMask) &&
    e.comboMask >= 0 &&
    typeof e.msaaSamples === "number" &&
    Number.isInteger(e.msaaSamples) &&
    e.msaaSamples >= 1 &&
    typeof e.passFamily === "string" &&
    VALID_PASS_FAMILIES.has(e.passFamily) &&
    typeof e.overrideKey === "string"
  );
}

/**
 * Bounded, versioned, deduplicated pipeline prewarm manifest backed by `localStorage`.
 * Entries are maintained in LRU -> MRU order inside a `Map` so {@link entries} returns the hottest pipelines first.
 */
export class PipelineManifest {
  private readonly storageKey: string;
  private readonly schemaVersion: string | undefined;
  private readonly maxEntries: number;
  private readonly storage: ManifestStorageLike | null;
  /** Map preserves insertion order: oldest (LRU) first, newest (MRU) last. */
  private readonly map = new Map<string, PipelineManifestEntry>();
  private isDirty = false;

  constructor(options: PipelineManifestOptions = {}) {
    this.storageKey = options.storageKey ?? DEFAULT_PIPELINE_MANIFEST_KEY;
    this.schemaVersion = options.schemaVersion;
    this.maxEntries = Math.max(1, Math.trunc(options.maxEntries ?? DEFAULT_PIPELINE_MANIFEST_MAX_ENTRIES));
    this.storage = options.storage === undefined ? defaultStorage() : options.storage;
    this.load();
  }

  /** Number of unique pipeline entries currently recorded. */
  get size(): number {
    return this.map.size;
  }

  /** True when recorded changes have not yet been persisted via {@link flush}. */
  get dirty(): boolean {
    return this.isDirty;
  }

  /** Whether an identical specialization tuple is already present. */
  has(entry: PipelineManifestEntry): boolean {
    return this.map.has(pipelineManifestEntryKey(entry));
  }

  /**
   * Record a compiled pipeline tuple. Deduplicates by canonical key, promotes existing entries to MRU, and evicts
   * the least-recently-used entry when exceeding `maxEntries`. Returns true if this was a newly added entry.
   */
  record(entry: PipelineManifestEntry): boolean {
    if (!isValidEntry(entry))
      return false;

    const normalized: PipelineManifestEntry = {
      shaderName: entry.shaderName.toLowerCase(),
      comboMask: entry.comboMask,
      msaaSamples: entry.msaaSamples,
      passFamily: entry.passFamily,
      overrideKey: entry.overrideKey,
    };
    const key = pipelineManifestEntryKey(normalized);
    const existed = this.map.delete(key);
    this.map.set(key, normalized);

    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined)
        break;
      this.map.delete(oldest);
    }

    if (!existed)
      this.isDirty = true;
    return !existed;
  }

  /** Return recorded entries ordered most-recently-used first (best boot prewarm priority). */
  entries(): PipelineManifestEntry[] {
    const out: PipelineManifestEntry[] = [];
    for (const entry of this.map.values())
      out.push(entry);
    out.reverse();
    return out;
  }

  /** Return recorded entries matching `filter`, ordered most-recently-used first. */
  entriesFor(filter?: PipelineManifestFilter): PipelineManifestEntry[] {
    if (!filter)
      return this.entries();

    const out: PipelineManifestEntry[] = [];
    for (const entry of this.map.values()) {
      if (filter.msaaSamples !== undefined && entry.msaaSamples !== filter.msaaSamples)
        continue;
      if (filter.overrideKey !== undefined && entry.overrideKey !== filter.overrideKey)
        continue;
      if (filter.passFamily !== undefined && entry.passFamily !== filter.passFamily)
        continue;
      out.push(entry);
    }
    out.reverse();
    return out;
  }

  /** Persist pending changes to storage if dirty. Safe against quota and serialization errors. */
  flush(): boolean {
    if (!this.isDirty || !this.storage)
      return false;

    const payload: PersistedManifest = {
      version: PIPELINE_MANIFEST_VERSION,
      ...(this.schemaVersion !== undefined ? { schema: this.schemaVersion } : {}),
      entries: Array.from(this.map.values()),
    };

    try {
      this.storage.setItem(this.storageKey, JSON.stringify(payload));
      this.isDirty = false;
      return true;
    } catch {
      return false;
    }
  }

  /** Clear all recorded entries and remove the persisted manifest from storage. */
  clear(): void {
    this.map.clear();
    this.isDirty = false;
    if (!this.storage)
      return;
    try {
      this.storage.removeItem(this.storageKey);
    } catch {
      // Ignore storage errors on clear.
    }
  }

  /** Load and validate any previously persisted manifest from storage. */
  private load(): void {
    if (!this.storage)
      return;

    let raw: string | null = null;
    try {
      raw = this.storage.getItem(this.storageKey);
    } catch {
      return;
    }
    if (!raw)
      return;

    try {
      const parsed = JSON.parse(raw) as Partial<PersistedManifest>;
      if (!parsed || parsed.version !== PIPELINE_MANIFEST_VERSION || !Array.isArray(parsed.entries)) {
        this.clear();
        return;
      }
      if (this.schemaVersion !== undefined && parsed.schema !== this.schemaVersion) {
        this.clear();
        return;
      }

      for (const item of parsed.entries) {
        if (!isValidEntry(item))
          continue;
        const normalized: PipelineManifestEntry = {
          shaderName: item.shaderName.toLowerCase(),
          comboMask: item.comboMask,
          msaaSamples: item.msaaSamples,
          passFamily: item.passFamily,
          overrideKey: item.overrideKey,
        };
        const key = pipelineManifestEntryKey(normalized);
        this.map.delete(key);
        this.map.set(key, normalized);
      }

      while (this.map.size > this.maxEntries) {
        const oldest = this.map.keys().next().value;
        if (oldest === undefined)
          break;
        this.map.delete(oldest);
      }
      this.isDirty = false;
    } catch {
      this.clear();
    }
  }
}
