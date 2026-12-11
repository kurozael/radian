/**
 * Deferred imports for a group of modules that import each other in one big cycle (a game's ported code, a library).
 * ES modules evaluate a module's imports before its own body, so a module whose classes other modules extend while
 * they load (a base class, the primary file of a partial class) must not import the rest of the group: that could
 * load a subclass before the base class exists. Such a module imports only what it reads while loading, declares
 * module-level bindings for the rest, and registers a fill here; the group's barrel module, which imports every
 * module of the group, calls {@link link} once they have all loaded.
 *
 * ```ts
 * let PlayerEntity!: typeof import("./player-entity.ts").PlayerEntity;
 * deferred.add((game) => {
 *   PlayerEntity = game.PlayerEntity;
 * });
 * ```
 */
export class DeferredImports<T extends object> {
  /** Every registered fill, in registration order. */
  private readonly fills: Array<(modules: T) => void> = [];

  /** The group's modules, once linked. */
  private modules: T | null = null;

  /**
   * Register a fill. It runs when the group links, or at once when the group has already linked (a module
   * re-evaluated by a code hotload).
   */
  add(fill: (modules: T) => void): void {
    this.fills.push(fill);
    if (this.modules)
      fill(this.modules);
  }

  /** Run every fill with the group's modules. The barrel calls this once, after its imports have loaded. */
  link(modules: T): void {
    this.modules = modules;
    for (const fill of this.fills)
      fill(modules);
  }

  /** Whether the group has linked, so every deferred import holds its value. */
  get linked(): boolean {
    return this.modules !== null;
  }

  /** The number of registered fills (one per module that defers imports). */
  get count(): number {
    return this.fills.length;
  }
}
