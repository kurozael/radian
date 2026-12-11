import { Log } from "./log.ts";
import { CookieContainer } from "./cookies.ts";

/**
 * What kind of console variable or command an entry is (engine `ConVarFlags`, same values). Ported from the engine's
 * `engine/Sandbox.System/ConVar/ConVarAttributes.cs` (MIT).
 */
export const ConVarFlags = {
  None: 0,
  /** Saved and restored between sessions. */
  Saved: 1,
  /** Synced from the server: only the server (or its admins) may change it. */
  Replicated: 2,
  /** A cheat: runs only when cheats are enabled. */
  Cheat: 4,
  /** Added to the connection's user info, so other clients can read it. */
  UserInfo: 8,
  /** Left out of find and autocomplete. */
  Hidden: 16,
  /** Clients are told when the value changes. */
  ChangeNotice: 32,
  /** Game code cannot read or write it; only the console and tools can. */
  Protected: 64,
  /** The command runs on the server in a multiplayer game. */
  Server: 128,
  /** Only a server admin may run it. */
  Admin: 256,
  /** A game setting the platform exposes for editing. */
  GameSetting: 512,
} as const;

/** A combination of {@link ConVarFlags} values. */
export type ConVarFlags = number;

/** How a console command parses one argument. */
export type ConsoleArgKind = "string" | "int" | "float" | "bool";

/** Options of {@link conVar} and {@link conCmd} (engine `ConVarAttribute` / `ConCmdAttribute` properties). */
export interface ConsoleOptions {
  /** Flags, as the attribute's flags argument. */
  flags?: ConVarFlags;
  /** Why it exists, shown by `help` and `find`. */
  help?: string;
  /** Lowest value a numeric variable takes. */
  min?: number;
  /** Highest value a numeric variable takes. */
  max?: number;
  /** Variables: the value's type, when the default does not say (a null default). */
  type?: ConsoleArgKind;
  /** Commands: how each parameter parses, in order (missing trailing arguments take the method's defaults). */
  args?: ConsoleArgKind[];
}

/** A registered console variable. */
export interface ConVarEntry {
  readonly kind: "var";
  /** Console name, e.g. `vast.vignette`. */
  readonly name: string;
  readonly flags: ConVarFlags;
  readonly help: string;
  readonly min: number | undefined;
  readonly max: number | undefined;
  /** The value's type. */
  readonly type: ConsoleArgKind;
  /** The value it had when registered. */
  readonly defaultValue: unknown;
  /** Read the current value. */
  get(): unknown;
  /** Write a value (already parsed). */
  set(value: unknown): void;
}

/** A registered console command. */
export interface ConCmdEntry {
  readonly kind: "command";
  readonly name: string;
  readonly flags: ConVarFlags;
  readonly help: string;
  /** How each argument parses. */
  readonly args: readonly ConsoleArgKind[];
  /**
   * How many leading arguments have no default (the method's `length`): fewer refuses the command with the engine's "Not
   * enough arguments" warning instead of running it with `undefined`. Unset takes any count.
   */
  readonly required?: number;
  /** Run it with parsed arguments. */
  invoke(args: unknown[]): unknown;
}

/** A console variable or command. */
export type ConsoleEntry = ConVarEntry | ConCmdEntry;

/** Who runs a console line, for {@link ConVarFlags.Admin} and {@link ConVarFlags.Server} checks. */
export interface ConsoleCaller {
  /** Display name, for logs. */
  readonly name: string;
  /** Whether the caller may run admin commands and change replicated variables. */
  readonly isAdmin: boolean;
}

/** The local operator: the server console, or a client's own console. */
const LOCAL: ConsoleCaller = { name: "console", isAdmin: true };

/** Every entry, by lower-case name. */
const entries = new Map<string, ConsoleEntry>();

/** Saved variable values waiting for their variable to register, and where saved values live. */
let saved: CookieContainer | null = null;

/** Lazily open the saved-variable store. */
function savedStore(): CookieContainer {
  return (saved ??= new CookieContainer("convars", { noExpiration: true }));
}

/** Split a console line into words; double quotes group words, `;` separates commands. */
export function splitConsoleLine(line: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = "";
  let quoted = false;
  let started = false;
  for (const c of line) {
    if (c === "\"") {
      quoted = !quoted;
      started = true;
      continue;
    }

    if (!quoted && (c === " " || c === "\t" || c === ";")) {
      if (started)
        words.push(word);

      word = "";
      started = false;
      if (c === ";" && words.length > 0) {
        commands.push(words);
        words = [];
      }

      continue;
    }

    word += c;
    started = true;
  }

  if (started)
    words.push(word);

  if (words.length > 0)
    commands.push(words);

  return commands;
}

/** Parse console text into a value of a kind (`1`/`true` for booleans), or undefined when it does not parse. */
export function parseConsoleValue(text: string, kind: ConsoleArgKind): unknown {
  switch (kind) {
    case "string":
      return text;
    case "bool": {
      const lower = text.trim().toLowerCase();
      if (lower === "1" || lower === "true" || lower === "yes" || lower === "on")
        return true;

      if (lower === "0" || lower === "false" || lower === "no" || lower === "off")
        return false;

      return undefined;
    }
    case "int": {
      const value = Number(text);
      return Number.isFinite(value) ? Math.trunc(value) : undefined;
    }
    case "float": {
      const value = Number(text);
      return Number.isNaN(value) ? undefined : value;
    }
  }
}

/** The text a value shows as in the console (booleans as 1/0, like the engine). */
function formatValue(value: unknown): string {
  return typeof value === "boolean" ? (value ? "1" : "0") : String(value ?? "");
}

/**
 * The console: every `@conVar` and `@conCmd` the loaded code registered, and running lines against them (engine
 * `ConsoleSystem`). The dedicated server feeds it its standard input; clients and the editor expose it to their
 * consoles. Admin and server-only entries check the caller; replication of {@link ConVarFlags.Replicated} variables
 * goes through {@link onChanged}, which the network layer hooks.
 */
export const ConsoleSystem = {
  /**
   * Called after a variable's value changes (from the console or code), with its entry. The network layer uses it
   * to send replicated variables to clients; tools use it to refresh.
   */
  onChanged: null as ((entry: ConVarEntry, value: unknown) => void) | null,

  /**
   * Called instead of running a {@link ConVarFlags.Server} command on a client, to send the line to the server.
   * Unset (the default) runs it locally.
   */
  forwardToServer: null as ((line: string) => void) | null,

  /** Whether this process is a client of a remote server (server commands are forwarded, replicated variables locked). */
  isRemoteClient: false,

  /** Whether cheat commands and variables may run. */
  cheatsEnabled: false,

  /** Who runs the current console line (engine `ConsoleSystem.Caller`): null for this process's own console. */
  caller: null as ConsoleCaller | null,

  /** The network connection behind {@link caller} (a `Connection` of `@radianengine/net`), or null for the local console. */
  callerConnection: null as unknown,

  /** Run `fn` with {@link caller} and {@link callerConnection} set, restoring them afterwards. */
  withCaller<T>(caller: ConsoleCaller, connection: unknown, fn: () => T): T {
    const previous = ConsoleSystem.caller;
    const previousConnection = ConsoleSystem.callerConnection;
    ConsoleSystem.caller = caller;
    ConsoleSystem.callerConnection = connection;
    try {
      return fn();
    } finally {
      ConsoleSystem.caller = previous;
      ConsoleSystem.callerConnection = previousConnection;
    }
  },

  /** Register an entry; a later registration of the same name (a hotloaded class) replaces it. */
  register(entry: ConsoleEntry): void {
    entries.set(entry.name.toLowerCase(), entry);
  },

  /** The entry with a name, case-insensitively. */
  find(name: string): ConsoleEntry | undefined {
    return entries.get(name.toLowerCase());
  },

  /** Every entry whose name contains `text` (all of them for an empty string), hidden ones left out, sorted. */
  search(text = ""): ConsoleEntry[] {
    const lower = text.toLowerCase();
    return [...entries.values()].filter((e) => (e.flags & ConVarFlags.Hidden) === 0 && e.name.toLowerCase().includes(lower)).sort((a, b) => a.name.localeCompare(b.name));
  },

  /** A variable's value as console text, or null when there is no such variable. */
  getValue(name: string): string | null {
    const entry = entries.get(name.toLowerCase());
    return entry?.kind === "var" ? formatValue(entry.get()) : null;
  },

  /** Set a variable from console text; false when it does not exist or the text does not parse. */
  setValue(name: string, text: string, caller: ConsoleCaller = LOCAL): boolean {
    const entry = entries.get(name.toLowerCase());
    if (entry?.kind !== "var")
      return false;

    if ((entry.flags & ConVarFlags.Replicated) !== 0 && (ConsoleSystem.isRemoteClient || !caller.isAdmin)) {
      Log.warning(`${entry.name} is replicated from the server and cannot be changed here.`);
      return false;
    }

    if ((entry.flags & ConVarFlags.Cheat) !== 0 && !ConsoleSystem.cheatsEnabled) {
      Log.warning(`${entry.name} is a cheat and cheats are off.`);
      return false;
    }

    let value = parseConsoleValue(text, entry.type);
    if (value === undefined) {
      Log.warning(`${entry.name}: "${text}" is not a valid ${entry.type}.`);
      return false;
    }

    if (typeof value === "number")
      value = clampNumber(value, entry.min, entry.max);

    entry.set(value);
    return true;
  },

  /**
   * Run a console line (`name value`, `command arg "quoted arg"`, several separated by `;`). Variables without a
   * value print themselves. Returns false when any command was unknown or refused.
   */
  run(line: string, caller: ConsoleCaller = LOCAL): boolean {
    let ok = true;
    for (const [name, ...args] of splitConsoleLine(line)) {
      const entry = entries.get(name.toLowerCase());
      if (!entry) {
        if (name === "help" || name === "find") {
          for (const found of ConsoleSystem.search(args[0] ?? ""))
            Log.info(`${found.name}${found.kind === "var" ? ` = ${formatValue(found.get())}` : ""}${found.help ? ` - ${found.help}` : ""}`);

          continue;
        }

        Log.warning(`Unknown command: ${name}`);
        ok = false;
        continue;
      }

      if (entry.kind === "var") {
        if (args.length === 0)
          Log.info(`${entry.name} = ${formatValue(entry.get())}${entry.help ? ` (${entry.help})` : ""}`);
        else
          ok = ConsoleSystem.setValue(entry.name, args.join(" "), caller) && ok;

        continue;
      }

      ok = ConsoleSystem.invoke(entry, args, caller, line) && ok;
    }

    return ok;
  },

  /** Run a command with console arguments. */
  invoke(entry: ConCmdEntry, args: string[], caller: ConsoleCaller = LOCAL, line?: string): boolean {
    if ((entry.flags & ConVarFlags.Admin) !== 0 && !caller.isAdmin) {
      Log.warning(`${entry.name} needs admin rights (${caller.name}).`);
      return false;
    }

    if ((entry.flags & ConVarFlags.Cheat) !== 0 && !ConsoleSystem.cheatsEnabled) {
      Log.warning(`${entry.name} is a cheat and cheats are off.`);
      return false;
    }

    if ((entry.flags & ConVarFlags.Server) !== 0 && ConsoleSystem.isRemoteClient && ConsoleSystem.forwardToServer) {
      ConsoleSystem.forwardToServer(line ?? [entry.name, ...args.map((a) => (a.includes(" ") ? `"${a}"` : a))].join(" "));
      return true;
    }

    // the engine's Command.Run: a parameter without a default and without an argument stops the command before it runs.
    if (entry.required !== undefined && args.length < entry.required) {
      Log.warning(`Not enough arguments for command "${entry.name}"! Expected ${Math.max(entry.required, entry.args.length)}, got ${args.length}.`);
      return false;
    }

    const parsed: unknown[] = [];
    for (let i = 0; i < entry.args.length && i < args.length; i++) {
      const value = parseConsoleValue(args[i], entry.args[i]);
      if (value === undefined) {
        Log.warning(`${entry.name}: argument ${i + 1} ("${args[i]}") is not a valid ${entry.args[i]}.`);
        return false;
      }

      parsed.push(value);
    }

    try {
      const result = entry.invoke(parsed);
      if (result instanceof Promise)
        result.catch((error: unknown) => Log.error(`${entry.name} failed`, error));
    } catch (error) {
      Log.error(`${entry.name} failed`, error);
      return false;
    }

    return true;
  },

  /** Every replicated variable and its console text, for sending to a client that joins. */
  replicatedValues(): Array<[name: string, value: string]> {
    const out: Array<[string, string]> = [];
    for (const entry of entries.values())
      if (entry.kind === "var" && (entry.flags & ConVarFlags.Replicated) !== 0)
        out.push([entry.name, formatValue(entry.get())]);

    return out;
  },

  /** Apply a replicated value the server sent (bypasses the replicated lock). */
  applyReplicated(name: string, text: string): void {
    const entry = entries.get(name.toLowerCase());
    if (entry?.kind !== "var")
      return;

    const value = parseConsoleValue(text, entry.type);
    if (value !== undefined)
      entry.set(value);
  },
};

/** A number clamped to optional bounds. */
function clampNumber(value: number, min: number | undefined, max: number | undefined): number {
  if (min !== undefined && value < min)
    return min;

  if (max !== undefined && value > max)
    return max;

  return value;
}

/** The kind a default value implies. */
function kindOf(value: unknown, fallback: ConsoleArgKind | undefined): ConsoleArgKind {
  if (fallback)
    return fallback;

  if (typeof value === "boolean")
    return "bool";

  if (typeof value === "number")
    return "float";

  return "string";
}

/** Normalize the decorator's flags-or-options arguments. */
function optionsOf(flagsOrOptions: ConVarFlags | ConsoleOptions | undefined, options: ConsoleOptions | undefined): ConsoleOptions {
  return typeof flagsOrOptions === "number" ? { ...options, flags: flagsOrOptions | (options?.flags ?? 0) } : { ...flagsOrOptions, ...options };
}

/**
 * Register a static field or accessor as a console variable (engine `[ConVar]`):
 * `@conVar("vast.vignette", { help: "..." }) static accessor vignetteEnabled = true;`. On an accessor, every write
 * (from code or the console) is clamped, saved when {@link ConVarFlags.Saved} and reported to
 * {@link ConsoleSystem.onChanged}; a saved value from an earlier session is restored when the class loads.
 */
export function conVar(name: string, flagsOrOptions?: ConVarFlags | ConsoleOptions, maybeOptions?: ConsoleOptions) {
  const options = optionsOf(flagsOrOptions, maybeOptions);
  const flags = options.flags ?? 0;
  return function <C, V>(value: ClassAccessorDecoratorTarget<C, V> | undefined, context: ClassFieldDecoratorContext<C, V> | ClassAccessorDecoratorContext<C, V>): ClassAccessorDecoratorResult<C, V> | void {
    if (!context.static)
      throw new Error(`@conVar(${name}) must decorate a static member`);

    let owner: C | null = null;
    let entry: ConVarEntry | null = null;
    const changed = (next: unknown) => {
      if (!entry)
        return;

      if ((flags & ConVarFlags.Saved) !== 0)
        savedStore().setString(entry.name, formatValue(next));

      ConsoleSystem.onChanged?.(entry, next);
    };

    context.addInitializer(function (this: unknown) {
      owner = this as C;
      const read = () => context.access.get(owner!);
      const initial = read();
      entry = {
        kind: "var",
        name,
        flags,
        help: options.help ?? "",
        min: options.min,
        max: options.max,
        type: kindOf(initial, options.type),
        defaultValue: initial,
        get: read,
        set: (next: unknown) => {
          context.access.set(owner!, next as V);
          if (context.kind === "field")
            changed(next);
        },
      };
      ConsoleSystem.register(entry);

      if ((flags & ConVarFlags.Saved) !== 0) {
        const stored = savedStore().tryGetString(name);
        const restored = stored === null ? undefined : parseConsoleValue(stored, entry.type);
        if (restored !== undefined)
          context.access.set(owner, restored as V);
      }
    });

    if (context.kind === "accessor" && value) {
      return {
        get(this: C): V {
          return value.get.call(this);
        },
        set(this: C, next: V): void {
          const clamped: unknown = typeof next === "number" ? clampNumber(next, options.min, options.max) : next;

          const previous = value.get.call(this);
          value.set.call(this, clamped as V);
          if (previous !== clamped)
            changed(clamped);
        },
      };
    }
  };
}

/**
 * Register a static method as a console command (engine `[ConCmd]`):
 * `@conCmd("vast.give", { flags: ConVarFlags.Admin, args: ["string", "int"] }) static give(name: string, count = 1)`.
 * Console arguments parse by {@link ConsoleOptions.args}; missing trailing arguments take the method's defaults, and a
 * line missing an argument that has none is refused with a warning, as the engine does.
 */
export function conCmd(name: string, flagsOrOptions?: ConVarFlags | ConsoleOptions, maybeOptions?: ConsoleOptions) {
  const options = optionsOf(flagsOrOptions, maybeOptions);
  return function (method: Function, context: ClassMethodDecoratorContext): void {
    if (!context.static)
      throw new Error(`@conCmd(${name}) must decorate a static method`);

    context.addInitializer(function (this: unknown) {
      const owner = this;
      ConsoleSystem.register({
        kind: "command",
        name,
        flags: options.flags ?? 0,
        help: options.help ?? "",
        args: options.args ?? [],
        required: method.length,
        invoke: (args) => (method as unknown as (...a: unknown[]) => unknown).apply(owner, args),
      });
    });
  };
}
