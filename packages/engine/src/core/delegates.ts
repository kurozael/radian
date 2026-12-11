/** Bound methods by target, then by method. */
const cache = new WeakMap<object, Map<Function, Function>>();

/**
 * C# method-group delegates (`handler += OnChanged` ... `handler -= OnChanged`): a method bound to its target, the
 * same function every time for the same target and method, so removing it from an event (a `Set` of handlers)
 * removes what was added. `fn.bind(target)` makes a new function on every call and could never be removed.
 */
export const Delegates = {
  /** `method` bound to `target`, cached per target (the cache does not keep the target alive). */
  bind<T extends Function>(target: object, method: T): T {
    let methods = cache.get(target);
    if (!methods) {
      methods = new Map();
      cache.set(target, methods);
    }

    let bound = methods.get(method);
    if (!bound) {
      bound = method.bind(target) as Function;
      methods.set(method, bound);
    }

    return bound as T;
  },

  /**
   * C# `a + b` on delegates (`handler += OnChanged` on a plain delegate field): a function calling `a` then `b`,
   * returning the last result. Either side may be null; combining keeps a flat invocation list so
   * {@link Delegates.remove} can take a part back out.
   */
  combine<T extends Function>(a: T | null | undefined, b: T | null | undefined): T | null {
    if (!a)
      return b ?? null;

    if (!b)
      return a;

    return multicast([...invocationList(a), ...invocationList(b)]) as unknown as T;
  },

  /** C# `a - b` on delegates: `a` without the last occurrence of `b`'s invocation list, or null when nothing is left. */
  remove<T extends Function>(a: T | null | undefined, b: T | null | undefined): T | null {
    if (!a)
      return null;

    if (!b)
      return a;

    const list = invocationList(a);
    const removing = invocationList(b);
    for (let start = list.length - removing.length; start >= 0; start--) {
      if (removing.every((part, i) => list[start + i] === part)) {
        const rest = [...list.slice(0, start), ...list.slice(start + removing.length)];
        return rest.length === 0 ? null : rest.length === 1 ? (rest[0] as unknown as T) : (multicast(rest) as unknown as T);
      }
    }

    return a;
  },
};

/** The functions a combined delegate calls, in order (a plain function is its own list). */
function invocationList(fn: Function): Function[] {
  return (fn as { invocationList?: Function[] }).invocationList ?? [fn];
}

/** A function calling each of `parts` in turn with the same arguments, returning the last result. */
function multicast(parts: Function[]): Function {
  const call = function (this: unknown, ...args: unknown[]): unknown {
    let result: unknown;
    for (const part of parts)
      result = part.apply(this, args);

    return result;
  };

  return Object.assign(call, { invocationList: parts });
}
