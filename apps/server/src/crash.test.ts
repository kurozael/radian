import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { CRASH_DISCONNECT_REASON, EXIT_CRASH, installCrashHandlers } from "./crash.ts";

/** A fake process: the handlers' emitter plus what they asked of it. */
function fakeProcess() {
  const target = new EventEmitter();
  const exits: number[] = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const shutdowns: Array<{ signal: string; exitCode: number; reason: string }> = [];
  let shutdownResult: Promise<void> = Promise.resolve();
  const counters = installCrashHandlers(target, {
    shutdown: (signal, exitCode, reason) => {
      shutdowns.push({ signal, exitCode, reason });
      return shutdownResult;
    },
    timeoutMs: 35_000,
    exit: (code) => void exits.push(code),
    setTimer: (fn, ms) => void timers.push({ fn, ms }),
  });
  return { target, exits, timers, shutdowns, counters, failShutdown: (error: Error) => (shutdownResult = Promise.reject(error)) };
}

describe("crash handlers", () => {
  it("logs and counts unhandled rejections without ending the process", () => {
    const p = fakeProcess();
    p.target.emit("unhandledRejection", new Error("backend down"), Promise.resolve());
    p.target.emit("unhandledRejection", "plain reason", Promise.resolve());
    expect(p.counters.unhandledRejections).toBe(2);
    expect(p.shutdowns).toEqual([]);
    expect(p.exits).toEqual([]);
  });

  it("runs the saving shutdown once on an uncaught exception, with a hard exit timer", () => {
    const p = fakeProcess();
    p.target.emit("uncaughtException", new Error("datachannel callback threw"), "uncaughtException");
    expect(p.counters.uncaughtExceptions).toBe(1);
    expect(p.shutdowns).toEqual([{ signal: "uncaughtException", exitCode: EXIT_CRASH, reason: CRASH_DISCONNECT_REASON }]);
    expect(p.timers.map((t) => t.ms)).toEqual([35_000]);
    expect(p.exits).toEqual([]);

    // The shutdown hangs: the timer ends the process.
    p.timers[0].fn();
    expect(p.exits).toEqual([EXIT_CRASH]);
  });

  it("exits at once on a second exception while the first shutdown runs", () => {
    const p = fakeProcess();
    p.target.emit("uncaughtException", new Error("first"), "uncaughtException");
    p.target.emit("uncaughtException", new Error("second"), "uncaughtException");
    expect(p.shutdowns.length).toBe(1);
    expect(p.exits).toEqual([EXIT_CRASH]);
  });

  it("exits when the shutdown itself fails", async () => {
    const p = fakeProcess();
    p.failShutdown(new Error("save threw"));
    p.target.emit("uncaughtException", new Error("boom"), "uncaughtException");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(p.exits).toEqual([EXIT_CRASH]);
  });
});
