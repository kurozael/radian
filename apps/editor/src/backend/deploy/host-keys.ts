import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sshFingerprint } from "../settings/openssh.ts";

/** A host key the server offered, with the fingerprint to compare against its console. */
export interface ScannedKey {
  /** `ssh-ed25519 AAAA...` (what Host Keys stores). */
  line: string;
  /** Key type. */
  type: string;
  /** `SHA256:...`, as `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` prints it on the server. */
  fingerprint: string;
}

/** Runs a local program and returns its output (tests pass a fake). */
export type CommandRunner = (command: string, args: string[], timeoutMs: number) => Promise<{ code: number; stdout: string; stderr: string }>;

/** Spawn a program without a shell. */
export const runCommand: CommandRunner = (command, args, timeoutMs) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: `${command} could not start: ${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });

/** Host key types in order of preference. */
const PREFERRED = ["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "rsa-sha2-512", "rsa-sha2-256", "ssh-rsa"];

/** The keys in `ssh-keyscan` output (`<host> <type> <base64>` lines), best type first. */
export function parseKeyscan(output: string): ScannedKey[] {
  const keys: ScannedKey[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const parts = raw.trim().split(/\s+/);
    if (parts.length < 3 || raw.startsWith("#"))
      continue;

    const line = `${parts[1]} ${parts[2]}`;
    const fingerprint = sshFingerprint(line);
    if (fingerprint && PREFERRED.includes(parts[1]) && !keys.some((k) => k.line === line))
      keys.push({ line, type: parts[1], fingerprint });
  }

  return keys.sort((a, b) => PREFERRED.indexOf(a.type) - PREFERRED.indexOf(b.type));
}

/** The host name and port ssh would connect to for a destination (resolving ~/.ssh/config aliases with `ssh -G`). */
export async function resolveDestination(destination: string, port: number, run: CommandRunner = runCommand): Promise<{ hostname: string; port: number }> {
  const host = destination.includes("@") ? destination.slice(destination.lastIndexOf("@") + 1) : destination;
  const result = await run("ssh", ["-G", ...(port && port !== 22 ? ["-p", String(port)] : []), "--", destination], 10_000);
  const config = new Map(result.stdout.split(/\r?\n/).map((l) => [l.slice(0, l.indexOf(" ")), l.slice(l.indexOf(" ") + 1).trim()] as const));
  return { hostname: config.get("hostname") || host, port: Number(config.get("port")) || port || 22 };
}

/**
 * Ask the server for its host keys (`ssh-keyscan`), for trust on first use: the editor shows the fingerprint, the user
 * confirms it (ideally against the server's console) and the key is pinned. Nothing is trusted by this call.
 */
export async function scanHostKeys(destination: string, port: number, run: CommandRunner = runCommand): Promise<{ hostname: string; port: number; keys: ScannedKey[] }> {
  if (!/^[A-Za-z0-9_.@:-]+$/.test(destination) || destination.startsWith("-"))
    throw new Error(`"${destination}" is not an ssh destination`);

  const target = await resolveDestination(destination, port, run);
  const result = await run("ssh-keyscan", ["-T", "10", "-p", String(target.port), "-t", "ed25519,ecdsa,rsa", target.hostname], 20_000);
  let keys = parseKeyscan(result.stdout);
  let failure = result.stderr.trim().split(/\r?\n/).filter((l) => !l.startsWith("#")).pop() || `ssh-keyscan exited with ${result.code}`;
  if (keys.length === 0) {
    // Windows' ssh-keyscan (OpenSSH_for_Windows 9.5) fails with "choose_kex: unsupported KEX method" against servers
    // that offer the post-quantum sntrup761/mlkem key exchange (Ubuntu 24.04 and newer); ssh itself negotiates fine.
    const viaSsh = await hostKeysViaSsh(target.hostname, target.port, run);
    keys = viaSsh.keys;
    if (keys.length === 0 && viaSsh.error)
      failure = `${failure}; ssh: ${viaSsh.error}`;
  }
  if (keys.length === 0)
    throw new Error(`${target.hostname}:${target.port} offered no host key (${failure}): check the address, the port and the provider's firewall`);

  return { ...target, keys };
}

/** Host key algorithm groups `hostKeysViaSsh` asks for, one connection each, best first. */
const SSH_KEY_GROUPS = ["ssh-ed25519", "ecdsa-sha2-nistp256,ecdsa-sha2-nistp384,ecdsa-sha2-nistp521", "rsa-sha2-512,rsa-sha2-256"];

/**
 * The server's host keys read by `ssh` itself: it connects with a throwaway known_hosts file and `accept-new`, records
 * the key the server proves during key exchange, then stops at authentication (no credentials are offered). Used when
 * ssh-keyscan can't negotiate; nothing is trusted by this call either.
 */
export async function hostKeysViaSsh(hostname: string, port: number, run: CommandRunner = runCommand): Promise<{ keys: ScannedKey[]; error: string }> {
  const dir = await mkdtemp(join(tmpdir(), "vast-hostkey-"));
  const file = join(dir, "known_hosts");
  let error = "";
  try {
    for (const algorithms of SSH_KEY_GROUPS) {
      const result = await run("ssh", [
        "-o", "BatchMode=yes",
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", `UserKnownHostsFile=${file}`,
        "-o", `GlobalKnownHostsFile=${file}`,
        "-o", `HostKeyAlgorithms=${algorithms}`,
        "-o", "PreferredAuthentications=none",
        "-o", "ConnectTimeout=10",
        "-p", String(port),
        "--", `hostkey-probe@${hostname}`, "exit",
      ], 20_000);
      const lines = result.stderr.trim().split(/\r?\n/).filter((l) => l && !/^Warning: Permanently added/.test(l));
      if (lines.length)
        error = lines.pop()!;
    }
    const text = await readFile(file, "utf8").catch(() => "");
    return { keys: parseKeyscan(text), error };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
