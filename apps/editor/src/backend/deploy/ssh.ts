import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

/** What one remote command returned. */
export interface RemoteResult {
  /** Exit code (255 is ssh's own failure: connection, host key, authentication). */
  code: number;
  /** Standard output. */
  stdout: string;
  /** Standard error. */
  stderr: string;
}

/** A shell on the game server host. Deploy only talks to it through this, so tests use a fake. */
export interface RemoteShell {
  /** Run one command line (already quoted for a POSIX shell). `inputFile` is streamed to its standard input. */
  run(command: string, options?: { inputFile?: string; timeoutMs?: number; onLine?: (line: string) => void }): Promise<RemoteResult>;
  /** Remove anything held locally for the connection (temporary key files). */
  close(): Promise<void>;
  /** The destination, for logs. */
  readonly destination: string;
}

/** Quote one word for a POSIX shell. */
export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:@=+-]+$/.test(value) ? value : `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** The icacls arguments that leave a file readable by its owner only: no inherited entries, full control for the user. */
export function ownerOnlyAclArgs(file: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const user = env.USERDOMAIN && env.USERNAME ? `${env.USERDOMAIN}\\${env.USERNAME}` : env.USERNAME || userInfo().username;
  return [file, "/inheritance:r", "/grant:r", `${user}:F`];
}

/**
 * Make a private key file owner-only. chmod does nothing on Windows, where the file inherits the temp folder's access
 * list, and Windows' OpenSSH then refuses the key ("UNPROTECTED PRIVATE KEY FILE ... bad permissions"); icacls drops
 * the inherited entries and grants only the current user.
 */
export async function restrictToOwner(file: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform !== "win32")
    return;

  await new Promise<void>((resolve, reject) => {
    const child = spawn("icacls", ownerOnlyAclArgs(file), { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`icacls could not make the deploy key owner-only (exit ${code}): ${stderr.trim()}`))));
  });
}

/** The alias pinned host keys are recorded under, whatever name or address reaches the host. */
const HOST_KEY_ALIAS = "deploy-target";

/** Options for {@link SystemSsh}. */
export interface SystemSshOptions {
  /** `user@host`, `host` or a ~/.ssh/config alias. */
  destination: string;
  /** Port, 0 or 22 to leave it to ssh. */
  port: number;
  /** Public host key lines (`ssh-ed25519 AAAA...`). Required: nothing else is trusted. */
  hostKeys: string[];
  /** Private key text, or "" for ssh-agent and ~/.ssh/config. */
  privateKey: string;
  /** Its passphrase, or "". */
  passphrase: string;
  /** ssh executable (default `ssh` from PATH). */
  ssh?: string;
}

/**
 * The system's OpenSSH client, so the user's agent, ~/.ssh/config, ProxyJump and hardware keys work. The host key is
 * pinned: a temporary known_hosts file holds only the configured keys and StrictHostKeyChecking refuses any other. A
 * private key from Project Settings is written to an owner-only temporary file for the life of this object and
 * deleted by {@link close}; a passphrase reaches ssh through SSH_ASKPASS and an environment variable of the ssh
 * process only, never a command line or a log.
 */
export class SystemSsh implements RemoteShell {
  readonly destination: string;
  private dir: string | null = null;
  private args: string[] | null = null;
  private env: NodeJS.ProcessEnv = {};

  constructor(private readonly options: SystemSshOptions) {
    if (options.hostKeys.length === 0)
      throw new Error("No pinned host key: set Project Settings > Game Server Host > Host Keys");

    if (!/^[A-Za-z0-9_.@:-]+$/.test(options.destination) || options.destination.startsWith("-"))
      throw new Error(`"${options.destination}" is not an ssh destination`);

    this.destination = options.destination;
  }

  /** The temporary folder, known_hosts and key files, and ssh's arguments. */
  private async prepare(): Promise<string[]> {
    if (this.args)
      return this.args;

    this.dir = await mkdtemp(join(tmpdir(), "deploy-ssh-"));
    await chmod(this.dir, 0o700);
    const knownHosts = join(this.dir, "known_hosts");
    await writeFile(knownHosts, this.options.hostKeys.map((key) => `${HOST_KEY_ALIAS} ${key.trim()}\n`).join(""), { mode: 0o600 });
    const args = [
      "-o", `UserKnownHostsFile=${knownHosts}`,
      "-o", `GlobalKnownHostsFile=${knownHosts}`,
      "-o", `HostKeyAlias=${HOST_KEY_ALIAS}`,
      "-o", "StrictHostKeyChecking=yes",
      "-o", "UpdateHostKeys=no",
      "-o", "ConnectTimeout=20",
      "-o", "ServerAliveInterval=15",
      "-o", "ServerAliveCountMax=4",
      "-o", "LogLevel=ERROR",
    ];
    if (this.options.port && this.options.port !== 22)
      args.push("-p", String(this.options.port));

    if (this.options.privateKey) {
      const keyFile = join(this.dir, "id");
      await writeFile(keyFile, `${this.options.privateKey.replace(/\r\n/g, "\n").trim()}\n`, { mode: 0o600 });
      await chmod(keyFile, 0o600);
      await restrictToOwner(keyFile);
      args.push("-i", keyFile, "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none");
    }

    if (this.options.passphrase) {
      // ssh asks SSH_ASKPASS for the passphrase; the helper prints it from this process's environment.
      const askpass = join(this.dir, process.platform === "win32" ? "askpass.cmd" : "askpass.sh");
      const script = "process.stdout.write(process.env.DEPLOY_SSH_PASSPHRASE||String())";
      await writeFile(askpass, process.platform === "win32" ? `@"${process.execPath}" -e ${script}\r\n` : `#!/bin/sh\nexec "${process.execPath}" -e '${script}'\n`, { mode: 0o700 });
      this.env = { SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: "force", DISPLAY: process.env.DISPLAY ?? ":0", DEPLOY_SSH_PASSPHRASE: this.options.passphrase };
    } else {
      args.push("-o", "BatchMode=yes");
    }

    this.args = args;
    return args;
  }

  async run(command: string, options: { inputFile?: string; timeoutMs?: number; onLine?: (line: string) => void } = {}): Promise<RemoteResult> {
    const args = [...(await this.prepare()), "--", this.destination, command];
    return new Promise((resolve, reject) => {
      const child = spawn(this.options.ssh ?? "ssh", args, { env: { ...process.env, ...this.env }, stdio: [options.inputFile ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true });
      let stdout = "";
      let stderr = "";
      let partial = "";
      child.stdout!.on("data", (chunk: Buffer) => {
        const text = chunk.toString();
        stdout += text;
        if (options.onLine) {
          const lines = (partial + text).split(/\r?\n/);
          partial = lines.pop() ?? "";
          for (const line of lines)
            options.onLine(line);
        }
      });
      child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      const timer = options.timeoutMs ? setTimeout(() => child.kill(), options.timeoutMs) : null;
      child.on("error", (error) => reject(new Error(`ssh could not start: ${error.message} (install the OpenSSH client)`)));
      child.on("close", (code) => {
        if (timer)
          clearTimeout(timer);

        if (partial && options.onLine)
          options.onLine(partial);

        resolve({ code: code ?? 1, stdout, stderr });
      });
      if (options.inputFile && child.stdin)
        createReadStream(options.inputFile).pipe(child.stdin);
    });
  }

  async close(): Promise<void> {
    if (this.dir)
      await rm(this.dir, { recursive: true, force: true });

    this.dir = null;
    this.args = null;
    this.env = {};
  }
}
