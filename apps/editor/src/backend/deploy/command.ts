/** Logs one line of a command's output. */
export type CommandLog = (line: string) => void;

/** How a local command is run beyond its arguments: a time limit, what it reads from stdin, and a prompt that aborts it. */
export interface CommandRunOptions {
  /** Kill the command and fail after this many milliseconds (no limit when absent). */
  timeoutMs?: number;
  /**
   * What the command reads from stdin. `ignore` closes it so a tool that asks for a password or a code (steamcmd with
   * an expired cached login) reads end-of-file and fails instead of waiting forever. Default: an open pipe.
   */
  stdin?: "ignore" | "pipe";
  /** Kill the command as soon as an output line matches, failing with `message` (an interactive prompt the run cannot answer). */
  abortOn?: { pattern: RegExp; message: string };
}

/**
 * Runs a local command, streaming its output lines, resolving on exit code 0 and rejecting otherwise (tests pass a fake).
 * Runners that ignore `options` still work for commands that never prompt.
 */
export type CommandRunner = (command: string, args: string[], log: CommandLog, options?: CommandRunOptions) => Promise<void>;

/** Thrown by a runner when a command was killed for a timeout or an aborting prompt, so callers can explain the hang. */
export class CommandAbortedError extends Error {
  /** @param reason Whether the time limit ran out or an output line matched the aborting prompt. */
  constructor(message: string, readonly reason: "timeout" | "prompt") {
    super(message);
    this.name = "CommandAbortedError";
  }
}
