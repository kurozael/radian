import { chmodSync, existsSync, lstatSync, unlinkSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { createInterface } from "node:readline";

/**
 * A local console for tools on the same machine (Deploy's restart countdown): a Unix socket whose lines each run as
 * console commands, like lines typed on the server's standard input, which systemd does not attach. The socket is
 * created owner-only (mode 600), so only the service user and root can use it; under systemd it lives in the unit's
 * RuntimeDirectory (/run/<service>/console.sock). Lines longer than 4 kB and connections beyond a few are refused.
 */
export function openConsoleSocket(path: string, run: (line: string) => void, log: (message: string) => void): { close(): void } | null {
  if (process.platform === "win32") {
    log(`[Server] --console-socket is for Linux and macOS; ignoring ${path}`);
    return null;
  }

  if (existsSync(path)) {
    if (!lstatSync(path).isSocket())
      throw new Error(`--console-socket ${path} exists and is not a socket`);

    unlinkSync(path);
  }

  const server: Server = createServer({ allowHalfOpen: false }, (socket) => {
    socket.setTimeout(10_000, () => socket.destroy());
    const lines = createInterface({ input: socket, terminal: false, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (line.length > 4096) {
        socket.destroy();
        return;
      }

      if (line.trim().length > 0)
        run(line);
    });
    socket.on("error", () => socket.destroy());
  });
  server.maxConnections = 4;
  server.listen(path, () => {
    chmodSync(path, 0o600);
    log(`[Server] console socket at ${path}`);
  });
  server.on("error", (error) => log(`[Server] console socket ${path} failed: ${error.message}`));
  return {
    close: () => {
      server.close();
      try {
        unlinkSync(path);
      } catch {
        // Already gone.
      }
    },
  };
}
