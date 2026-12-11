export type LogLevel = "trace" | "info" | "warning" | "error";

/** One captured log line, as delivered to listeners such as the editor console. */
export interface LogEntry {
  level: LogLevel;
  message: string;
  time: number;
  stack?: string;
}

type LogListener = (entry: LogEntry) => void;

const listeners = new Set<LogListener>();

function safeString(value: unknown): string {
  try {
    if (value !== null && typeof value === "object" && value.toString !== Object.prototype.toString)
      return String(value);

    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function format(args: unknown[]): string {
  return args.map((a) => (typeof a === "string" ? a : a instanceof Error ? a.message : safeString(a))).join(" ");
}

function emit(level: LogLevel, args: unknown[]): void {
  const error = args.find((a): a is Error => a instanceof Error);
  const entry: LogEntry = { level, message: format(args), time: Date.now(), stack: error?.stack };

  const sink = level === "error" ? console.error : level === "warning" ? console.warn : level === "trace" ? console.debug : console.log;
  if (error)
    sink(entry.message, error);
  else
    sink(entry.message);

  for (const listener of listeners)
    listener(entry);
}

/** Engine `Log`. Port `Log.Info(x)` as `Log.info(x)`. */
export const Log = {
  trace: (...args: unknown[]) => emit("trace", args),
  info: (...args: unknown[]) => emit("info", args),
  warning: (...args: unknown[]) => emit("warning", args),
  error: (...args: unknown[]) => emit("error", args),

  /** Subscribe to every log line. Returns an unsubscribe function. */
  listen(listener: LogListener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
