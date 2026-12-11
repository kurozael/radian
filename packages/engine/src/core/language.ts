import { Log } from "./log.ts";
import { Json } from "./json.ts";
import { Project } from "./project.ts";
import { ResourceLibrary } from "../resources/resource-library.ts";
import { languagePreferenceKey } from "../boot/boot-types.ts";

/** The environment's `localStorage`, when it has one and allows access. */
function storage(): { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void } | null {
  try {
    return (globalThis as { localStorage?: ReturnType<typeof storage> }).localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Localized phrase tables (engine `Language`). Phrases live in `localization/<code>/*.json` as flat
 * `{ "token": "Text with {Name}" }` objects; every file for a language is merged into one table.
 * A missing token resolves to the token itself, which reads as a bug and points at the missing entry.
 */
class LanguageImpl {
  /** Active language code, e.g. "en". */
  code = "en";

  /** Used for tokens the active language has not translated. */
  readonly fallbackCode = "en";

  /**
   * The language the player chose in the game's settings, or null when they never did (the boot script then picks
   * the platform's language). Stored per project in `localStorage` under {@link languagePreferenceKey}, where the
   * inline boot script reads it before the engine runs; setting it does not load the language, {@link load} does.
   */
  get preference(): string | null {
    return storage()?.getItem(languagePreferenceKey(Project.current?.fullIdent ?? "default")) ?? null;
  }

  set preference(code: string | null) {
    const key = languagePreferenceKey(Project.current?.fullIdent ?? "default");
    if (code)
      storage()?.setItem(key, code);
    else
      storage()?.removeItem(key);
  }

  private phrases = new Map<string, string>();
  private fallback = new Map<string, string>();
  /** Phrases added with {@link addPhrases}, per language, re-applied on every load. */
  private readonly extra = new Map<string, Map<string, string>>();
  private readonly listeners = new Set<() => void>();

  /** Every language folder listed in the asset manifest. */
  get available(): string[] {
    const codes = new Set<string>();
    for (const path of ResourceLibrary.manifest) {
      const match = /^localization\/([^/]+)\//.exec(path);
      if (match)
        codes.add(match[1]);
    }

    return [...codes].sort();
  }

  /** Load `code` (and the English fallback) from the asset manifest's localization files. */
  async load(code: string): Promise<void> {
    await ResourceLibrary.ensureManifest();
    const [active, fallback] = await Promise.all([this.loadTable(code), code === this.fallbackCode ? null : this.loadTable(this.fallbackCode)]);
    this.code = code;
    this.phrases = active;
    this.fallback = fallback ?? active;

    for (const listener of this.listeners)
      listener();
  }

  /** Install phrases directly (tests, tools, or a server that never loads the manifest). */
  setPhrases(code: string, phrases: Record<string, string>): void {
    this.code = code;
    this.phrases = new Map(Object.entries(phrases));
    if (code === this.fallbackCode)
      this.fallback = this.phrases;
  }

  /**
   * Merge phrases into one language without replacing what is loaded - for phrase files outside the asset manifest
   * (UI authored only in the web port). They are kept across later {@link load} calls.
   */
  addPhrases(code: string, phrases: Readonly<Record<string, unknown>>): void {
    let extra = this.extra.get(code);
    if (!extra) {
      extra = new Map();
      this.extra.set(code, extra);
    }

    for (const [token, text] of Object.entries(phrases)) {
      if (typeof text !== "string")
        continue;

      extra.set(token, text);
      if (code === this.code)
        this.phrases.set(token, text);
      if (code === this.fallbackCode)
        this.fallback.set(token, text);
    }

    for (const listener of this.listeners)
      listener();
  }

  /** Phrase tables loaded by {@link preload} for {@link using}, keyed by language code. */
  private readonly preloaded = new Map<string, Map<string, string>>();

  /**
   * Load the phrase tables of `codes` (and English) without switching to them, so {@link using} can resolve phrases
   * in those languages synchronously. A host uses this to build content in every language (a published catalogue,
   * the web wiki) while its own active language stays as it is.
   */
  async preload(codes: Iterable<string>): Promise<void> {
    await ResourceLibrary.ensureManifest();
    const wanted = new Set([this.fallbackCode, ...codes]);
    await Promise.all([...wanted].map(async (code) => this.preloaded.set(code, await this.loadTable(code))));
  }

  /** Whether {@link preload} has loaded `code`. */
  isPreloaded(code: string): boolean {
    return this.preloaded.has(code);
  }

  /**
   * Run `fn` with `code` as the active language and return its result: every phrase resolved inside it reads that
   * language, falling back to English. The previous language is restored afterwards, even when `fn` throws, and no
   * change listeners run, so nothing outside `fn` sees the switch. `fn` must be synchronous: anything it starts that
   * resolves phrases later reads the restored language. Throws unless {@link preload} loaded `code`.
   */
  using<T>(code: string, fn: () => T): T {
    const phrases = this.preloaded.get(code);
    const fallback = this.preloaded.get(this.fallbackCode);
    if (!phrases || !fallback)
      throw new Error(`Language.using: "${code}" is not preloaded (call Language.preload first).`);

    const saved = { code: this.code, phrases: this.phrases, fallback: this.fallback };
    this.code = code;
    this.phrases = phrases;
    this.fallback = fallback;
    try {
      return fn();
    } finally {
      this.code = saved.code;
      this.phrases = saved.phrases;
      this.fallback = saved.fallback;
    }
  }

  /** Forget the tables {@link preload} loaded, freeing their memory. */
  releasePreloaded(): void {
    this.preloaded.clear();
  }

  /** Run `listener` whenever the language changes (UI re-renders). Returns an unsubscribe function. */
  onChanged(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  has(token: string): boolean {
    return this.phrases.has(token) || this.fallback.has(token);
  }

  /** Resolve a token, substituting `{Key}` placeholders from `args` (engine `Language.GetPhrase`). */
  getPhrase(token: string, args?: Readonly<Record<string, unknown>>): string {
    const key = token.startsWith("#") ? token.slice(1) : token;
    const phrase = this.phrases.get(key) ?? this.fallback.get(key);
    if (phrase === undefined)
      return key;

    if (!args)
      return phrase;

    return phrase.replace(/\{(\w+)\}/g, (match, name: string) => (name in args ? String(args[name]) : match));
  }

  private async loadTable(code: string): Promise<Map<string, string>> {
    const table = new Map<string, string>(this.extra.get(code));
    const prefix = `localization/${code}/`;
    const files = ResourceLibrary.manifest.filter((p) => p.startsWith(prefix) && p.endsWith(".json"));
    const provider = ResourceLibrary.provider;
    if (!provider)
      return table;

    await Promise.all(
      files.map(async (file) => {
        try {
          const json = Json.parse<Record<string, unknown>>(await provider.readText(file));
          for (const [token, text] of Object.entries(json))
            if (typeof text === "string") table.set(token, text);
        } catch (error) {
          Log.warning(`Failed to load ${file}`, error);
        }
      }),
    );

    return table;
  }
}

/** Process-wide phrase tables. */
export const Language = new LanguageImpl();
