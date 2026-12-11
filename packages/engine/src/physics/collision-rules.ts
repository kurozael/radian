import { Log } from "../core/log.ts";
import { ResourceLibrary } from "../resources/resource-library.ts";

/** What happens when two tagged shapes meet (engine `CollisionRules.Result`). Higher values collide less. */
export enum CollisionRulesResult {
  /** No rule; falls back to the tags' defaults, then Collide. */
  Unset,
  /** Solid contact. */
  Collide,
  /** Overlap events only, no contact response. */
  Trigger,
  /** No contact at all. */
  Ignore,
}

/** the engine JSON shape of `ProjectSettings/Collision.config` (imported as `config/collision.json`). */
export interface CollisionRulesJson {
  /** Per-tag default result. */
  Defaults?: Record<string, string | number>;
  /** Explicit pair results; a pair overrides both tags' defaults. */
  Pairs?: Array<{ a: string; b: string; r: string | number }>;
}

/** Parse a serialized result: engine writes enum names, older files numbers. */
function parseResult(value: string | number | undefined): CollisionRulesResult {
  if (typeof value === "number")
    return value as CollisionRulesResult;

  const named = CollisionRulesResult[(value ?? "") as keyof typeof CollisionRulesResult];
  return typeof named === "number" ? named : CollisionRulesResult.Unset;
}

/** Order-independent key for a tag pair. */
function pairKey(a: string, b: string): string {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

/** The less colliding of two results (engine `LeastColliding`). */
function leastColliding(a: CollisionRulesResult, b: CollisionRulesResult): CollisionRulesResult {
  return a >= b ? a : b;
}

/**
 * Which tags collide, trigger or ignore each other. Ported from the engine `Sandbox.Physics.CollisionRules`
 * (engine/Sandbox.Engine/Systems/Project/ProjectSettings/CollisionRules.cs, MIT): an explicit pair wins,
 * otherwise the least colliding of both tags' defaults, and anything unset collides.
 */
export class CollisionRules {
  /** The rules the project ships when it has no `config/collision.json` (the engine's defaults). */
  static readonly standard = CollisionRules.fromJson({
    Defaults: { solid: "Collide", world: "Collide", trigger: "Trigger", ladder: "Ignore", water: "Trigger" },
    Pairs: [
      { a: "solid", b: "solid", r: "Collide" },
      { a: "trigger", b: "playerclip", r: "Ignore" },
      { a: "trigger", b: "solid", r: "Trigger" },
      { a: "playerclip", b: "solid", r: "Collide" },
    ],
  });

  /** The project's rules, used by every physics world created afterwards. Loaded by {@link CollisionRules.load}. */
  static current: CollisionRules = CollisionRules.standard;

  /** Per-tag default result, keyed by lower-case tag. */
  readonly defaults = new Map<string, CollisionRulesResult>();

  /** Explicit pair results keyed by {@link pairKey}. */
  readonly pairs = new Map<string, CollisionRulesResult>();

  /** Build from the engine config JSON. Duplicate pairs keep the least colliding result, like the engine. */
  static fromJson(json: CollisionRulesJson): CollisionRules {
    const rules = new CollisionRules();
    for (const [tag, result] of Object.entries(json.Defaults ?? {}))
      rules.defaults.set(tag.toLowerCase(), parseResult(result));

    for (const pair of json.Pairs ?? []) {
      const result = parseResult(pair.r);
      if (result === CollisionRulesResult.Unset)
        continue;

      const key = pairKey(pair.a.toLowerCase(), pair.b.toLowerCase());
      const existing = rules.pairs.get(key);
      rules.pairs.set(key, existing === undefined ? result : leastColliding(result, existing));
    }

    return rules;
  }

  /**
   * Load the project's `config/collision.json` into {@link current}, keeping the engine's defaults when the project has
   * none. Uses the asset provider's synchronous read when it has one (dedicated server).
   */
  static async load(path = "config/collision.json"): Promise<CollisionRules> {
    const provider = ResourceLibrary.provider;
    if (!provider)
      return CollisionRules.current;

    try {
      const text = provider.readTextSync ? provider.readTextSync(path) : await provider.readText(path);
      if (text)
        CollisionRules.current = CollisionRules.fromJson(JSON.parse(text) as CollisionRulesJson);
    } catch (error) {
      Log.info(`No collision rules at ${path}; using defaults (${error instanceof Error ? error.message : error})`);
    }

    return CollisionRules.current;
  }

  /** Every tag named by a default or a pair. */
  get tags(): string[] {
    const tags = new Set(this.defaults.keys());
    for (const key of this.pairs.keys())
      for (const tag of key.split("\u0000"))
        tags.add(tag);

    return [...tags];
  }

  /** The rule between two single tags (engine `GetCollisionRule( string, string )`). */
  getCollisionRule(left: string, right: string): CollisionRulesResult {
    const l = left.toLowerCase();
    const r = right.toLowerCase();
    let result = this.pairs.get(pairKey(l, r));
    if (result === undefined)
      result = leastColliding(this.defaults.get(l) ?? CollisionRulesResult.Unset, this.defaults.get(r) ?? CollisionRulesResult.Unset);

    return leastColliding(result, CollisionRulesResult.Collide);
  }

  /**
   * The rule between two tag sets (engine `GetCollisionRule( IReadOnlySet, IReadOnlySet )`): the least colliding
   * explicit pair across both sets; when no pair matches, the least colliding default of any tag.
   */
  getCollisionRuleForSets(left: Iterable<string>, right: Iterable<string>): CollisionRulesResult {
    if (this.pairs.size === 0 && this.defaults.size === 0)
      return CollisionRulesResult.Collide;

    const rightTags = [...right];
    let rule = CollisionRulesResult.Unset;
    const leftTags: string[] = [];
    for (const a of left) {
      leftTags.push(a);
      for (const b of rightTags) {
        const pair = this.pairs.get(pairKey(a, b));
        if (pair === undefined)
          continue;

        rule = leastColliding(rule, pair);
        if (rule === CollisionRulesResult.Ignore)
          return rule;
      }
    }

    if (rule === CollisionRulesResult.Unset) {
      for (const tag of leftTags)
        rule = leastColliding(rule, this.defaults.get(tag) ?? CollisionRulesResult.Unset);
      for (const tag of rightTags)
        rule = leastColliding(rule, this.defaults.get(tag) ?? CollisionRulesResult.Unset);
    }

    return leastColliding(rule, CollisionRulesResult.Collide);
  }
}
