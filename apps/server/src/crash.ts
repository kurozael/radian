import type { EventEmitter } from "node:events";
import { Log } from "@radianengine/engine";

/** What {@link installCrashHandlers} needs from the server. */
export interface CrashHandlerOptions {
  /**
   * The server's graceful shutdown: stop the ticks, save the world (with its commit check), tell the clients why, then
   * exit with `exitCode`. It must handle being called while a shutdown is already running (exit at once).
   */
  shutdown: (signal: string, exitCode: number, reason: string) => Promise<void>;
  /** Milliseconds the shutdown may take before the process is ended regardless (the shutdown's own watchdog is shorter). */
  timeoutMs: number;
  /** Ends the process (default `process.exit`). */
  exit?: (code: number) => void;
  /** Arms a one-shot timer (default `setTimeout`, unref'd so it never keeps the process alive). */
  setTimer?: (fn: () => void, ms: number) => void;
}

/** Counters the status endpoint reports, so a server that is logging failures is noticed before it crashes. */
export interface CrashCounters {
  /** Promise rejections nobody handled since the process started (logged, the server keeps running). */
  unhandledRejections: number;
  /** Synchronous exceptions that reached the event loop (the first ends the process after a save). */
  uncaughtExceptions: number;
}

/** Exit code after an uncaught exception: a failure, so the service manager restarts the server. */
export const EXIT_CRASH = 1;

/** The disconnect reason clients get when the server goes down after an uncaught exception. */
export const CRASH_DISCONNECT_REASON = "Server error";

/** A one-line description of an error for the log: its stack when it has one. */
function describe(error: unknown): string {
  if (error instanceof Error)
    return error.stack ?? `${error.name}: ${error.message}`;

  return String(error);
}

/**
 * Install the process-level handlers the tick-level guards cannot replace. Every tick, system, component, entity, RPC
 * body and network message already runs inside its own try/catch, so game code throwing costs one frame of one
 * object; what still ends a Node process is a synchronous throw from a callback nothing wraps (a datachannel event,
 * an http handler, a worker message, a timer). Without a handler that loses everything since the last periodic save.
 *
 * - `uncaughtException`: logged with its origin and stack, then the same graceful shutdown a SIGTERM runs (the save with
 *   its commit check, clients told why), exiting {@link EXIT_CRASH} so systemd's `Restart=on-failure` brings the server
 *   back. A second exception while that runs exits at once; a hard timer exits if the shutdown hangs. Nothing tries to
 *   carry on: after an arbitrary throw the process state is unknown, and a restart on a saved world is the safe answer.
 * - `unhandledRejection`: logged with context and counted. The server keeps running: an unawaited `async` in game code
 *   (a backend POST that failed, a resource that did not load) is the engine's "log and continue" case and is never a
 *   reason to drop two thousand players.
 */
export function installCrashHandlers(target: EventEmitter, options: CrashHandlerOptions): CrashCounters {
  const counters: CrashCounters = { unhandledRejections: 0, uncaughtExceptions: 0 };
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms).unref());
  let crashing = false;

  target.on("unhandledRejection", (reason: unknown, promise: unknown) => {
    counters.unhandledRejections++;
    void promise;
    Log.error(`[Server] unhandled rejection in game code (${counters.unhandledRejections} since start): ${describe(reason)}`);
  });

  target.on("uncaughtException", (error: unknown, origin: string) => {
    counters.uncaughtExceptions++;
    Log.error(`[Server] uncaught exception (${origin ?? "uncaughtException"}): ${describe(error)}`);
    if (crashing) {
      Log.error("[Server] a second uncaught exception while shutting down after the first - exiting now");
      exit(EXIT_CRASH);
      return;
    }

    crashing = true;
    Log.error(`[Server] saving the world and exiting ${EXIT_CRASH} so the service manager restarts the server`);
    setTimer(() => {
      Log.error(`[Server] the shutdown after the crash took longer than ${options.timeoutMs} ms - exiting`);
      exit(EXIT_CRASH);
    }, options.timeoutMs);

    options.shutdown("uncaughtException", EXIT_CRASH, CRASH_DISCONNECT_REASON).catch((shutdownError: unknown) => {
      Log.error(`[Server] the shutdown after the crash failed: ${describe(shutdownError)}`);
      exit(EXIT_CRASH);
    });
  });

  return counters;
}
