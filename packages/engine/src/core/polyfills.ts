// Decorator metadata (TC39) is how @property / @replicated record their schema. Runtimes that ship
// decorators without Symbol.metadata need the well-known symbol installed before any class evaluates.
(Symbol as { metadata?: symbol }).metadata ??= Symbol.for("Symbol.metadata");

export {};
