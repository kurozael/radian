import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProjectInfo } from "@radianengine/build";
import type { ProjectPaths } from "../paths.ts";
import type { BuildJob } from "../builder.ts";
import { blake3Hex, pagesAssetKey } from "./blake3.ts";
import { CloudflareClient } from "./cloudflare-api.ts";
import { startCloudflarePublish, startDeploy, startDesktopPublish, startSteamPublish, spawnCommand, parseHelperOutput, serverListWarnings, targetForHost } from "./deploy.ts";
import { CommandAbortedError } from "./command.ts";
import { fakeSteamCmd, fakeSteamworks } from "./fake-steam.ts";
import { readLastDeploy } from "./last-deploy.ts";
import { desktopDownloadUrlOf } from "./desktop-publish.ts";
import { promoteWorker, stageWorker } from "./workers-publish.ts";
import { checkSetup, helperHash } from "./deploy.ts";
import { checkCloudflare, customDomainState, ensureCustomDomain, ensureDnsRecords, ensureZoneRules, resolveAccount, zoneCandidates } from "./cloudflare-setup.ts";
import { generateOpenSshEd25519, openSshPublicLine, sshFingerprint } from "../settings/openssh.ts";
import { applyGameDns } from "./setup.ts";
import { parseKeyscan, scanHostKeys, type CommandRunner } from "./host-keys.ts";
import { FakeCloudflare, headersFor } from "./fake-cloudflare.ts";
import { adaptUnit, countdownLine, deployConf, nginxSite } from "./host-files.ts";
import { cacheClassOf, contentTypeFor, pagesHeadersFile, planPages, type PagesDeployState } from "./pages-plan.ts";
import { promotePages, readPagesState, stagePages, uploadBuckets } from "./pages-publish.ts";
import { REMOTE_HELPER } from "./remote-helper.ts";
import type { CloudflareTargetSettings, DeployHostSettings, DeploySettingsValues, SteamTargetSettings } from "./settings.ts";
import type { RemoteShell } from "./ssh.ts";

/** Official BLAKE3 test vectors (input byte i is i % 251), first 32 bytes of output. */
const VECTORS: Array<[number, string]> = [
  [0, "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262"],
  [1, "2d3adedff11b61f14c886e35afa036736dcd87a74d27b5c1510225d0f592e213"],
  [64, "4eed7141ea4a5cd4b788606bd23f46e212af9cacebacdc7d1f4c6dc7f2511b98"],
  [1023, "10108970eeda3eb932baac1428c7a2163b0e924c9a9e25b35bba72b28f70bd11"],
  [1024, "42214739f095a406f3fc83deb889744ac00df831c10daa55189b5d121c855af7"],
  [1025, "d00278ae47eb27b34faecf67b4fe263f82d5412916c1ffd97c8cb7fb814b8444"],
  [2049, "5f4d72f40d7a5f82b15ca2b2e44b1de3c2ef86c426c95c1af0b6879522563030"],
  [3072, "b98cb0ff3623be03326b373de6b9095218513e64f1ee2edd2525c7ad1e5cffd2"],
  [4097, "9b4052b38f1c5fc8b1f9ff7ac7b27cd242487b3d890d15c96a1c25b8aa0fb995"],
  [8193, "bab6c09cb8ce8cf459261398d2e7aef35700bf488116ceb94a36d0f5f1b7bc3b"],
  [31744, "62b6960e1a44bcc1eb1a611a8d6235b6b4b78f32e7abc4fb4c6cdcce94895c47"],
  [102400, "bc3e3d41a1146b069abffad3c0d44860cf664390afce4d9661f7902e7943e085"],
];

describe("BLAKE3", () => {
  it("matches the official test vectors", () => {
    for (const [length, hash] of VECTORS) {
      const input = new Uint8Array(length);
      for (let i = 0; i < length; i++)
        input[i] = i % 251;

      expect(blake3Hex(input), `input length ${length}`).toBe(hash);
    }
  });

  it("names Pages blobs from the base64 text and the extension, 32 hex digits", () => {
    const data = Buffer.from("hello");
    expect(pagesAssetKey(data, "assets/a.json")).toBe(blake3Hex(Buffer.from(`${data.toString("base64")}json`)).slice(0, 32));
    expect(pagesAssetKey(data, "assets/a.json")).not.toBe(pagesAssetKey(data, "assets/a.txt"));
    expect(pagesAssetKey(data, "_headers")).toMatch(/^[0-9a-f]{32}$/);
  });
});

let root: string;

/** Write a client folder like publish-client makes. */
function writeClient(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, ...path.split("/").slice(0, -1)), { recursive: true });
    writeFileSync(join(dir, ...path.split("/")), text);
  }
}

/** A build folder with a client. */
function makeBuild(version: string, files: Record<string, string>): string {
  const dir = join(root, "builds", version);
  writeClient(join(dir, "client"), files);
  writeFileSync(join(dir, "build.json"), JSON.stringify({ version, target: "linux-x64", serverArchive: null }));
  return dir;
}

/** Client files of build `n`: the bundle and the page change every build, one texture stays. */
function clientFiles(n: number): Record<string, string> {
  return {
    "index.html": `<html><script type="application/json">{"build":"b${n}"}</script><script src="static/index-${n}.js"></script></html>`,
    "index.html.br": "precompressed",
    "sw.js": `// sw ${n}`,
    _headers: "/*\n  X: y\n",
    [`static/index-${n}.js`]: `console.log(${n});`,
    [`static/index-${n}.js.map`]: "{}",
    "assets/manifest.json": JSON.stringify({ version: 1, assets: [{ path: "data/x.json", hash: `h${n}` }] }),
    "assets/data/x.json": JSON.stringify({ n }),
    "assets/_compiled/t/abc.ktx2": "KTX2 texture bytes",
    [`assets/_packs/boot.p${n}.json`]: JSON.stringify({ version: 1, files: {} }),
  };
}

/** Cloudflare target for tests (Pages unless overridden). */
function target(overrides: Partial<CloudflareTargetSettings> = {}): CloudflareTargetSettings {
  return { target: "pages", workerName: "game", customDomain: "", accountId: "0123456789abcdef0123456789abcdef", project: "game", productionBranch: "main", previewBranch: "deploy-check", siteUrl: "https://play.example.test", zoneId: "fedcba9876543210fedcba9876543210", keepPrevious: 2, publishDesktopOnDeploy: false, desktopBucket: "game-downloads", desktopDomain: "", desktopInstallerName: "Game-Setup.exe", ...overrides };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "deploy-test-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("Pages plan", () => {
  it("classifies files, skips precompressed copies, source maps and control files", async () => {
    const dir = makeBuild("b1", clientFiles(1));
    const plan = await planPages({ clientDir: join(dir, "client"), build: "b1", previous: null, keepPrevious: 2 });
    const paths = plan.files.map((f) => f.path).sort();
    expect(paths).toEqual(["assets/_compiled/t/abc.ktx2", "assets/_packs/boot.p1.json", "assets/data/x.json", "assets/manifest.json", "index.html", "static/index-1.js", "sw.js"]);
    expect(plan.skipped.map((s) => s.path).sort()).toEqual(["_headers", "index.html.br", "static/index-1.js.map"]);
    expect(plan.files.find((f) => f.path === "assets/_compiled/t/abc.ktx2")?.contentType).toBe("image/ktx2");
    expect(plan.purge).toEqual(["/", "/assets/manifest.json", "/index.html", "/sw.js"]);
    expect(plan.errors).toEqual([]);
  });

  it("diffs against the last deployment, carries hashed files over and purges only changed unversioned URLs", async () => {
    const first = await planPages({ clientDir: join(makeBuild("b1", clientFiles(1)), "client"), build: "b1", previous: null, keepPrevious: 2 });
    const previous: PagesDeployState = { version: 1, deployments: [{ build: "b1", id: "d1", at: "", files: Object.fromEntries(first.files.map((f) => [f.path, { key: f.key, sha256: f.sha256, size: f.size, contentType: f.contentType }])) }] };
    const second = await planPages({ clientDir: join(makeBuild("b2", clientFiles(2)), "client"), build: "b2", previous, keepPrevious: 2 });
    expect(second.added.sort()).toEqual(["assets/_packs/boot.p2.json", "static/index-2.js"]);
    expect(second.changed.sort()).toEqual(["assets/data/x.json", "assets/manifest.json", "index.html", "sw.js"]);
    expect(second.carried.map((f) => f.path).sort()).toEqual(["assets/_packs/boot.p1.json", "static/index-1.js"]);
    expect(second.removed).toEqual([]);
    expect(second.upload.map((f) => f.path)).not.toContain("assets/_compiled/t/abc.ktx2");
    expect(second.purge).toEqual(["/", "/assets/data/x.json", "/assets/manifest.json", "/index.html", "/sw.js"]);

    const none = await planPages({ clientDir: join(root, "builds", "b2", "client"), build: "b2", previous, keepPrevious: 0 });
    expect(none.carried).toEqual([]);
    expect(none.removed.sort()).toEqual(["assets/_packs/boot.p1.json", "static/index-1.js"]);
  });

  it("refuses files over Pages' 25 MiB limit", async () => {
    const dir = makeBuild("big", { "index.html": "x", "assets/big.png": "" });
    truncateSync(join(dir, "client", "assets", "big.png"), 26 * 1024 * 1024);
    const plan = await planPages({ clientDir: join(dir, "client"), build: "big", previous: null, keepPrevious: 0 });
    expect(plan.errors.join()).toMatch(/assets\/big\.png is 26\.0 MiB/);
  });

  it("writes non-overlapping cache rules: immutable never meets no-cache", () => {
    const file = pagesHeadersFile("default-src 'self'; connect-src 'self' https://vastmmo.test");
    expect(file.split("\n").filter((l) => /^\//.test(l)).length).toBeLessThanOrEqual(100);
    const cases: Array<[string, RegExp]> = [
      ["/", /^no-cache$/],
      ["/index.html", /^no-cache$/],
      ["/sw.js", /^no-cache$/],
      ["/assets/manifest.json", /^no-cache$/],
      ["/static/index-abc.js", /^public, max-age=31536000, immutable$/],
      ["/assets/_compiled/t/abc.ktx2", /^public, max-age=31536000, immutable, no-transform$/],
      ["/assets/_compiled/m/abc.glb", /^public, max-age=31536000, immutable$/],
      ["/assets/_packs/boot.abc.json", /^public, max-age=31536000, immutable$/],
    ];
    for (const [path, expected] of cases)
      expect(headersFor(file, path)["cache-control"], path).toMatch(expected);
    expect(headersFor(file, "/")["x-frame-options"]).toBe("DENY");
    // The policy is on the HTML document only: a worker takes the policy of its own script, and the asset worker needs none.
    expect(headersFor(file, "/")["content-security-policy"]).toBe("default-src 'self'; connect-src 'self' https://vastmmo.test");
    expect(headersFor(file, "/index.html")["content-security-policy"]).toBe("default-src 'self'; connect-src 'self' https://vastmmo.test");
    expect(headersFor(file, "/static/index-abc.js")["content-security-policy"]).toBeUndefined();
    expect(headersFor(file, "/sw.js")["content-security-policy"]).toBeUndefined();
    expect(headersFor(file, "/static/index-abc.js")["x-content-type-options"]).toBe("nosniff");
    // Without a policy given, the default one still forbids framing and plugins.
    expect(headersFor(pagesHeadersFile(), "/")["content-security-policy"]).toMatch(/frame-ancestors 'none'/);

    expect(headersFor(file, "/assets/models/ship.prefab")["cache-control"]).toBeUndefined();
    expect(cacheClassOf("assets/_compiled/m/x.glb")).toBe("immutable");
    expect(contentTypeFor("x.wasm")).toBe("application/wasm");
    expect(contentTypeFor("x.glb")).toBe("model/gltf-binary");
  });

  it("splits uploads into buckets by size and count", () => {
    const files = Array.from({ length: 2500 }, (_, i) => ({ path: `f${i}`, key: `${i}`, sha256: "", size: 10, contentType: "", cache: "revalidate" as const, source: "x" }));
    expect(uploadBuckets(files).map((b) => b.length)).toEqual([1000, 1000, 500]);
    const big = Array.from({ length: 3 }, (_, i) => ({ ...files[0], key: `b${i}`, size: 20 * 1024 * 1024 }));
    expect(uploadBuckets(big).map((b) => b.length)).toEqual([1, 1, 1]);
  });
});

describe("Pages publish against a fake Cloudflare", () => {
  it("uploads missing blobs, checks a preview, then promotes without uploading, purges and verifies", async () => {
    const cf = new FakeCloudflare("game", "https://play.example.test");
    const client = new CloudflareClient({ token: cf.token, accountId: target().accountId, fetch: cf.fetch });
    const stateFile = join(root, "state.json");
    const lines: string[] = [];

    const plan1 = await planPages({ clientDir: join(makeBuild("b1", clientFiles(1)), "client"), build: "b1", previous: null, keepPrevious: 2 });
    const staged1 = await stagePages(client, target(), plan1, (l) => lines.push(l), cf.fetch);
    expect(cf.production).toBeNull();
    await promotePages(client, target(), staged1, (l) => lines.push(l), cf.fetch, stateFile, null);
    expect(cf.production?.branch).toBe("main");
    const routes = cf.calls.map((c) => c.route);
    const order = ["GET /accounts/:account/pages/projects/game", "POST /pages/assets/check-missing", "POST /pages/assets/upload", "POST /pages/assets/upsert-hashes", "POST /accounts/:account/pages/projects/game/deployments", "POST /accounts/:account/pages/projects/game/deployments", "POST /zones/:zone/purge_cache"];
    expect(routes.filter((r) => order.includes(r))).toEqual(order);
    expect(cf.deployments.map((d) => d.branch)).toEqual(["deploy-check", "main"]);
    expect(cf.purged).toContain("https://play.example.test/index.html");

    // The second build: only what changed is sent; the old bundle stays for open pages.
    cf.calls.length = 0;
    cf.purged.length = 0;
    const previous = await readPagesState(stateFile);
    const plan2 = await planPages({ clientDir: join(makeBuild("b2", clientFiles(2)), "client"), build: "b2", previous, keepPrevious: 2 });
    const staged2 = await stagePages(client, target(), plan2, (l) => lines.push(l), cf.fetch);
    const uploaded = cf.calls.filter((c) => c.route === "POST /pages/assets/upload").flatMap((c) => (c.body as Array<{ key: string }>).map((f) => f.key));
    const had = new Set(plan1.files.map((f) => f.key));
    const changedKeys = plan2.files.filter((f) => f.source && (plan2.added.includes(f.path) || plan2.changed.includes(f.path)) && !had.has(f.key)).map((f) => f.key);
    expect(new Set(uploaded)).toEqual(new Set(changedKeys));
    expect(cf.production?.manifest["/index.html"]).toBe(plan1.files.find((f) => f.path === "index.html")?.key);
    await promotePages(client, target(), staged2, () => {}, cf.fetch, stateFile, previous);
    expect(cf.production?.manifest["/static/index-1.js"]).toBeDefined();
    expect(cf.production?.manifest["/static/index-2.js"]).toBeDefined();
    expect(cf.purged.sort()).toEqual(["https://play.example.test/", "https://play.example.test/assets/data/x.json", "https://play.example.test/assets/manifest.json", "https://play.example.test/index.html", "https://play.example.test/sw.js"]);
    expect((await readPagesState(stateFile))?.deployments.map((d) => d.build)).toEqual(["b2", "b1"]);
    expect(lines.join("\n")).not.toContain(cf.token);
  });

  it("dry-runs without credentials or network", async () => {
    const build = makeBuild("b1", clientFiles(1));
    const paths = testPaths();
    const lines: string[] = [];
    const { done } = startCloudflarePublish(paths, { dryRun: true, buildDir: build, onLog: (l) => lines.push(l.text) }, { settings: settings(), fetch: (() => { throw new Error("no network in a dry run"); }) as unknown as typeof fetch });
    const job = await done;
    expect(job.status).toBe("succeeded");
    expect(lines.join("\n")).toMatch(/Dry run: nothing was uploaded or purged/);
    expect(lines.join("\n")).toMatch(/Purge 4 unversioned URL/);
  });
});

/** Paths of a throwaway project (its per-user folder never exists, so no real secrets are read). */
function testPaths(): ProjectPaths {
  const project = { title: "Test Game", org: "test", ident: `deploytest${Date.now()}`, file: join(root, "game.project.json"), directory: root, assets: join(root, "assets"), json: { ServerList: { Servers: ["https://game.example.test"] } } } as unknown as ProjectInfo;
  return { root, project, assets: join(root, "assets"), builds: join(root, "builds") };
}

/** Host settings for tests. */
function hostSettings(overrides: Partial<DeployHostSettings> = {}): DeployHostSettings {
  return {
    sshHost: "deploy@203.0.113.10", sshPort: 22, hostKeys: ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyOnly"], service: "game-server", releaseRoot: "/opt/game-server", dataDir: "/var/lib/game-server",
    healthUrl: "", countdownCommand: "game.restart_in {seconds}", countdownSeconds: 30, keepReleases: 5, keepBackups: 20, runChecks: false, signalingHost: "game.example.test", nginx: "cloudflare-origin",
    letsEncryptEmail: "", originCertificate: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----", gamePort: 7777, udpPortRange: "40000-42999", listenAddress: "127.0.0.1", trustProxy: true, allowedOrigins: ["https://play.example.test"], hasPrivateKey: false,
    manageHost: false, deployUser: "deploy", publicIp: "",
    ...overrides,
  };
}

/** Settings for tests (no Steam App ID, so a Full Deploy skips Steam unless `steam` says otherwise). */
function settings(host: Partial<DeployHostSettings> = {}, cloudflare: Partial<CloudflareTargetSettings> = {}, steam: Partial<SteamTargetSettings> = {}): DeploySettingsValues {
  return {
    cloudflare: target(cloudflare),
    hasToken: true,
    host: hostSettings(host),
    steam: {
      appId: 0,
      windowsDepotId: 0,
      macDepotId: 0,
      linuxDepotId: 0,
      branch: "",
      steamCmdPath: "",
      publishOnDeploy: true,
      promoteLiveOnDeploy: false,
      promoteLiveSteamId: "",
      hasBuildUsername: false,
      hasPublisherApiKey: false,
      ...steam,
    },
    notes: [],
  };
}

/** A scripted host: records every command and answers like the helper would. */
/** The helper command a remote command line runs, or "" (payload helper or the installed one). */
function helperName(command: string): string {
  return /(?:helper\.sh'?|-deploy) \S+ (\w+)/.exec(command)?.[1] ?? "";
}

class FakeHost implements RemoteShell {
  readonly destination = "fake-host";
  readonly commands: string[] = [];
  /** Each command with the login that ran it. */
  readonly byLogin: Array<{ login: string; command: string }> = [];
  closed = false;
  /** Whether host setup has run (the deploy user can run the installed helper). */
  setUp = false;
  /** The OS setup reports. */
  os = "Debian 12";

  constructor(private readonly failAt: string | null = null) {}

  /** Helper commands in the order they ran. */
  get helperCommands(): string[] {
    return this.commands.map((c) => helperName(c) || "upload");
  }

  /** A shell for one login, recording which login ran what. */
  as(login: string): RemoteShell {
    return { destination: login, run: (command: string) => {
      this.byLogin.push({ login, command });
      return this.answer(command, login);
    }, close: () => this.close() };
  }

  async run(command: string): Promise<{ code: number; stdout: string; stderr: string }> {
    return this.answer(command, "admin@fake");
  }

  /** Record a command and answer like the host would for this login. */
  async answer(command: string, login: string): Promise<{ code: number; stdout: string; stderr: string }> {
    this.commands.push(command);
    if (command.startsWith("mkdir -p"))
      return { code: 0, stdout: "/home/deploy/.game-server-deploy/x\n", stderr: "" };

    if (command === "id -u")
      return { code: 0, stdout: login.startsWith("root@") ? "0\n" : "1000\n", stderr: "" };

    if (command.startsWith("sha256sum "))
      return this.setUp && login.startsWith("deploy@") ? { code: 0, stdout: `${helperHash()}  /usr/local/sbin/game-server-deploy\nSUDO_OK\n`, stderr: "" } : { code: login.startsWith("deploy@") ? 255 : 0, stdout: "", stderr: "Permission denied (publickey)." };

    const name = helperName(command);
    if (name === this.failAt)
      return { code: 1, stdout: "", stderr: `ERROR ${name} failed on purpose` };

    if (name === "bootstrap") {
      const debian = this.os.startsWith("Debian") || this.os.startsWith("Ubuntu");
      if (debian && command.includes(" apply"))
        this.setUp = true;

      return { code: 0, stdout: debian ? `PLAN os ok ${this.os}\nPLAN packages create apt-get install nginx certbot\nPLAN deploy-user create deploy\nPLAN sudo create /etc/sudoers.d/game-server-deploy\nRESULT ok\n` : `PLAN os error ${this.os}: Deploy sets up Debian and Ubuntu only\n`, stderr: "" };
    }

    const answers: Record<string, string> = {
      inspect: "HELPER_VERSION=2\nOS=Debian 12\nOS_ID=debian\nPUBLIC_IPV4=203.0.113.10\nPUBLIC_IPV6=2001:db8::10\nARCH=x86_64\nLIBC=glibc\nNODE=v24.11.0\nSYSTEMD=yes\nSERVICE_ACTIVE=active\nCURRENT=/opt/game-server/releases/old\nFIREWALL=ufw\nNGINX=1.22.1",
      provision: "PLAN user ok game-server exists\nPLAN nginx-site create /etc/nginx/sites-available/game-server.conf\nPLAN nginx-other-sites ok left alone: example.test www.example.test",
      countdown: "RESULT sent",
      stop: "RESULT 0",
      backup: "RESULT /var/backups/game-server/data-1-old.tar.gz",
      switch: "RESULT /opt/game-server/releases/old",
      start: "RESULT active",
      health: "RESULT v2",
      rollback: "RESULT /opt/game-server/releases/old",
    };
    return { code: 0, stdout: `${answers[name] ?? "RESULT ok"}\n`, stderr: "" };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

/** A fake build that writes a client and a server archive. */
function fakeBuild(paths: ProjectPaths) {
  return async (): Promise<BuildJob> => {
    const dir = makeBuild("v2", clientFiles(2));
    mkdirSync(join(dir, "server"), { recursive: true });
    writeFileSync(join(dir, "server", "game-server.service"), "[Service]\nWorkingDirectory=/opt/game-server/current\nStateDirectory=game-server\nEnvironment=VAST_DATA=/var/lib/game-server\n");
    writeFileSync(join(dir, "game-server-v2-linux-x64.tar.gz"), "archive");
    writeFileSync(join(dir, "build.json"), JSON.stringify({ version: "v2", target: "linux-x64", serverArchive: "game-server-v2-linux-x64.tar.gz" }));
    return { id: "v2", version: "v2", project: "test.game", target: "linux-x64", status: "succeeded", startedAt: 0, log: [], outputDir: dir, archive: join(dir, "game-server-v2-linux-x64.tar.gz") } as BuildJob;
  };
}

describe("Deploy", () => {
  it("stages the client, installs the release, restarts with a countdown, then promotes the client", async () => {
    const paths = testPaths();
    const cf = new FakeCloudflare("game", "https://play.example.test");
    const host = new FakeHost();
    const lines: string[] = [];
    const { done } = startDeploy(paths, { onLog: (l) => lines.push(l.text) }, { settings: settings(), secret: (_type, name) => (name === "apiToken" ? cf.token : name === "originPrivateKey" ? "-----BEGIN PRIVATE KEY-----\nSECRETKEYMATERIAL0123456789\n-----END PRIVATE KEY-----" : ""), fetch: cf.fetch, shell: () => host, build: fakeBuild(paths) });
    const job = await done;
    expect(job.status, lines.join("\n")).toBe("succeeded");
    expect(host.helperCommands.filter((c) => c !== "upload")).toEqual(["inspect", "provision", "install", "provision", "countdown", "stop", "backup", "switch", "start", "health", "prune", "cleanup"]);
    expect(host.commands.filter((c) => c.includes(" provision ")).map((c) => c.split(" ").pop())).toEqual(["check", "apply"]);
    expect(host.commands.every((c) => !c.includes("SECRETKEYMATERIAL"))).toBe(true);
    expect(lines.join("\n")).not.toContain("SECRETKEYMATERIAL");
    expect(lines.join("\n")).not.toContain(cf.token);
    // The preview existed before the stop; production only after the health check.
    const previewIndex = lines.findIndex((l) => l.includes("Deploying build v2 to the"));
    const stopIndex = lines.findIndex((l) => l.startsWith("  Stopped"));
    const productionIndex = lines.findIndex((l) => l.includes("Deploying build v2 to production"));
    expect(previewIndex).toBeGreaterThan(-1);
    expect(stopIndex).toBeGreaterThan(previewIndex);
    expect(productionIndex).toBeGreaterThan(stopIndex);
    expect(cf.production?.branch).toBe("main");
    expect(host.closed).toBe(true);
  });

  it("rolls the server back with the data backup and keeps the old page when the new release fails its health check", async () => {
    const paths = testPaths();
    const cf = new FakeCloudflare("game", "https://play.example.test");
    const host = new FakeHost("health");
    const lines: string[] = [];
    const { done } = startDeploy(paths, { onLog: (l) => lines.push(l.text) }, { settings: settings(), secret: (_t, name) => (name === "apiToken" ? cf.token : ""), fetch: cf.fetch, shell: () => host, build: fakeBuild(paths) });
    const job = await done;
    expect(job.status).toBe("failed");
    const rollback = host.commands.find((c) => / rollback/.test(c)) ?? "";
    expect(rollback).toContain("/var/backups/game-server/data-1-old.tar.gz");
    expect(cf.production).toBeNull();
    expect(cf.deployments.map((d) => d.branch)).toEqual(["deploy-check"]);
    expect(lines.join("\n")).toMatch(/The old page is still live/);
  });

  it("changes nothing live when the host is not ready", async () => {
    const paths = testPaths();
    const cf = new FakeCloudflare("game", "https://play.example.test");
    const host = new FakeHost("provision");
    const { done } = startDeploy(paths, {}, { settings: settings(), secret: (_t, name) => (name === "apiToken" ? cf.token : ""), fetch: cf.fetch, shell: () => host, build: fakeBuild(paths) });
    expect((await done).status).toBe("failed");
    expect(host.helperCommands).not.toContain("stop");
    expect(host.helperCommands).not.toContain("rollback");
    expect(cf.deployments).toEqual([]);
  });

  it("dry-runs every step and writes the host files without secrets, connecting to nothing", async () => {
    const paths = testPaths();
    makeBuild("v1", clientFiles(1));
    const lines: string[] = [];
    const { done } = startDeploy(paths, { dryRun: true, onLog: (l) => lines.push(l.text) }, { settings: settings(), secret: () => { throw new Error("a dry run reads no secrets"); }, shell: () => { throw new Error("a dry run opens no ssh"); }, fetch: (() => { throw new Error("no network"); }) as unknown as typeof fetch });
    expect((await done).status, lines.join("\n")).toBe("succeeded");
    const text = lines.join("\n");
    expect(text).toMatch(/systemctl stop game-server/);
    expect(text).toMatch(/Dry run: nothing was built, uploaded, connected to or changed/);
  });
});

describe("Host files", () => {
  it("renders the nginx site with Cloudflare real-IP only when proxied, and only signaling routes", () => {
    const proxied = nginxSite(hostSettings(), "Test", ["173.245.48.0/20"]);
    expect(proxied).toContain("server_name game.example.test;");
    expect(proxied).toContain("set_real_ip_from 173.245.48.0/20;");
    expect(proxied).toContain("real_ip_header CF-Connecting-IP;");
    expect(proxied).toContain("location = /status");
    expect(proxied).toContain("location = /profile");
    expect(proxied).toContain("location /queue/");
    expect(proxied).toContain("location /rtc/");
    expect(proxied).toContain("proxy_pass http://127.0.0.1:7777;");
    // Request limits: zones in the http context (the top of the included file), applied to the status poll and the offer.
    expect(proxied).toContain("limit_req_zone $binary_remote_addr zone=game_server_status:1m rate=2r/s;");
    expect(proxied).toContain("limit_req_zone $binary_remote_addr zone=game_server_offer:1m rate=20r/m;");
    expect(proxied.indexOf("limit_req_zone")).toBeLessThan(proxied.indexOf("server {"));
    expect(proxied).toContain("location = /status {\n        limit_req zone=game_server_status burst=10 nodelay;");
    expect(proxied).toContain("location = /rtc/offer {\n        limit_req zone=game_server_offer burst=20 nodelay;");
    expect(proxied).toContain("limit_req_status 429;");
    expect(proxied).toContain("/etc/ssl/game-server/origin.pem");
    const direct = nginxSite(hostSettings({ nginx: "letsencrypt" }), "Test", ["173.245.48.0/20"]);
    expect(direct).not.toContain("set_real_ip_from");
    expect(direct).toContain("/etc/letsencrypt/live/game.example.test/fullchain.pem");
  });

  it("quotes deploy.conf values and fills the countdown", () => {
    const conf = deployConf(hostSettings({ countdownCommand: "say 'hi' {seconds}" }), { version: "v2", archive: "a.tar.gz", countdownLine: countdownLine(hostSettings({ countdownCommand: "say 'hi' {seconds}" })), nodeMajor: 24 });
    expect(conf).toContain(`COUNTDOWN_LINE='say '"'"'hi'"'"' 30'`);
    expect(conf).toContain("UDP_RANGE=40000-42999");
    expect(countdownLine(hostSettings({ countdownCommand: "x\ny" }))).toBe("");
  });

  it("moves the unit's folders to the configured ones", () => {
    const unit = "WorkingDirectory=/opt/game-server/current\nStateDirectory=game-server\nStateDirectoryMode=0750\nEnvironment=VAST_DATA=/var/lib/game-server\n";
    const moved = adaptUnit(unit, hostSettings({ releaseRoot: "/srv/game", dataDir: "/data/game" }));
    expect(moved).toContain("WorkingDirectory=/srv/game/current");
    expect(moved).toContain("ReadWritePaths=/data/game");
    expect(moved).toContain("Environment=VAST_DATA=/data/game");
    expect(moved).not.toContain("StateDirectory");
  });

  it("keeps AF_NETLINK in server.service RestrictAddressFamilies so Linux ICE candidate gathering works", () => {
    const template = readFileSync(join(process.cwd(), "apps/server/deploy/server.service"), "utf8");
    const line = template.split(/\r?\n/).find((l) => l.startsWith("RestrictAddressFamilies="));
    expect(line).toBeDefined();
    expect(line).toContain("AF_INET");
    expect(line).toContain("AF_INET6");
    expect(line).toContain("AF_UNIX");
    expect(line).toContain("AF_NETLINK");
  });

  it("parses helper output and picks the server target from the host", () => {
    const parsed = parseHelperOutput("ARCH=aarch64\nPLAN nginx create x y\nRESULT done\nnoise");
    expect(parsed.facts.ARCH).toBe("aarch64");
    expect(parsed.plan).toEqual([{ item: "nginx", action: "create", detail: "x y" }]);
    expect(parsed.result).toBe("done");
    expect(targetForHost({ ARCH: "x86_64", LIBC: "glibc" })).toBe("linux-x64");
    expect(targetForHost({ ARCH: "x86_64", LIBC: "musl" })).toBe("linux-x64-musl");
    expect(targetForHost({ ARCH: "aarch64" })).toBe("linux-arm64");
    expect(() => targetForHost({ ARCH: "armv7l" })).toThrow();
  });

  it("warns when the Server List cannot work from an https page", () => {
    const paths = testPaths();
    (paths.project.json as unknown as { ServerList: { Servers: string[] } }).ServerList.Servers = ["http://{host}:7777"];
    expect(serverListWarnings(paths, settings()).join()).toMatch(/no https:\/\/ game server/);
    expect(serverListWarnings(testPaths(), settings({ allowedOrigins: ["https://other.test"] })).join()).toMatch(/Allowed Origins does not list/);
  });

  it("ships a helper script bash accepts", () => {
    expect(REMOTE_HELPER).not.toContain("\\${");
    // Only a real GNU bash can check it: on Windows `bash` may be the WSL launcher, which fails without a distribution.
    const version = spawnSync("bash", ["--version"], { encoding: "utf8" });
    if (version.error || !/GNU bash/.test(version.stdout ?? ""))
      return;

    const bash = spawnSync("bash", ["-n"], { input: REMOTE_HELPER, encoding: "utf8" });

    expect(bash.status, bash.stderr).toBe(0);
  });
});

/** Workers settings for tests: the Worker "game" on example.workers.dev, no custom domain. */
function workersTarget(overrides: Partial<CloudflareTargetSettings> = {}): CloudflareTargetSettings {
  return target({ target: "workers", siteUrl: "https://game.example.workers.dev", zoneId: "", ...overrides });
}

/** No waiting between check attempts. */
const QUICK = { attempts: 1, delayMs: 0 };

describe("Workers static assets publish against a fake Cloudflare", () => {
  it("uploads only missing files, uploads an undeployed version, checks its preview, then deploys it at 100% without a purge", async () => {
    const cf = new FakeCloudflare("game", "https://game.example.workers.dev");
    const client = new CloudflareClient({ token: cf.token, accountId: target().accountId, fetch: cf.fetch });
    const stateFile = join(root, "workers-state.json");
    const lines: string[] = [];
    const log = (l: string) => lines.push(l);

    // An earlier version is live (created by hand in the dashboard).
    const plan0 = await planPages({ clientDir: join(makeBuild("b0", clientFiles(0)), "client"), build: "b0", previous: null, keepPrevious: 2, platform: "Workers" });
    const staged0 = await stageWorker(client, workersTarget(), plan0, log, cf.fetch, QUICK);
    await promoteWorker(client, workersTarget(), staged0, log, cf.fetch, join(root, "unused.json"), null, QUICK);
    const before = cf.liveVersion?.id;
    cf.calls.length = 0;

    const plan1 = await planPages({ clientDir: join(makeBuild("b1", clientFiles(1)), "client"), build: "b1", previous: null, keepPrevious: 2, platform: "Workers" });
    const staged1 = await stageWorker(client, workersTarget(), plan1, log, cf.fetch, QUICK);
    // Uploaded but not deployed: production still serves the old version, the preview serves the new one.
    expect(cf.liveVersion?.id).toBe(before);
    expect(staged1.previousVersionId).toBe(before);
    expect(staged1.previewUrl).toBe(`https://${staged1.versionId.slice(0, 8)}-game.example.workers.dev`);
    const version = cf.versions.at(-1)!;
    expect(version.metadata).toMatchObject({ assets: { config: { html_handling: "auto-trailing-slash", not_found_handling: "none" } }, annotations: { "workers/tag": "b1" } });
    expect(version.metadata).not.toHaveProperty("main_module");
    expect(version.headers).toBe(pagesHeadersFile());
    expect(version.manifest["/_headers"]).toBeUndefined();

    await promoteWorker(client, workersTarget(), staged1, log, cf.fetch, stateFile, null, QUICK);
    expect(cf.liveVersion?.id).toBe(staged1.versionId);
    expect(cf.workerDeployments[0].versions).toEqual([{ version_id: staged1.versionId, percentage: 100 }]);
    const routes = cf.calls.map((c) => c.route);
    const order = ["GET /accounts/:account/workers/scripts/game/deployments", "POST /accounts/:account/workers/scripts/game/assets-upload-session", "POST /accounts/:account/workers/assets/upload?base64=true", "POST /accounts/:account/workers/scripts/game/versions", "POST /accounts/:account/workers/scripts/game/deployments"];
    expect(routes.filter((r) => order.includes(r)).filter((r, i, all) => all.indexOf(r) === i)).toEqual(order);
    expect(routes.some((r) => r.includes("purge_cache"))).toBe(false);
    // Only files Cloudflare lacked went up: the texture of build 0 was not sent again.
    const uploaded = cf.calls.filter((c) => c.route.endsWith("upload?base64=true")).length;
    expect(uploaded).toBeGreaterThan(0);
    const texture = plan1.files.find((f) => f.path === "assets/_compiled/t/abc.ktx2")!;
    expect(cf.versions[0].manifest["/assets/_compiled/t/abc.ktx2"]).toBe(texture.key);

    // The next build carries the hashed files of b1 so open pages keep loading them.
    const previous = await readPagesState(stateFile);
    const plan2 = await planPages({ clientDir: join(makeBuild("b2", clientFiles(2)), "client"), build: "b2", previous, keepPrevious: 2, platform: "Workers" });
    const staged2 = await stageWorker(client, workersTarget(), plan2, log, cf.fetch, QUICK);
    await promoteWorker(client, workersTarget(), staged2, log, cf.fetch, stateFile, previous, QUICK);
    expect(cf.liveVersion?.manifest["/static/index-1.js"]).toBeDefined();
    expect(cf.liveVersion?.manifest["/static/index-2.js"]).toBeDefined();
    expect((await readPagesState(stateFile))?.deployments.map((d) => [d.build, d.id])).toEqual([["b2", staged2.versionId], ["b1", staged1.versionId]]);

    // Served with the right cache rules: immutable hashed files, no-transform KTX2, revalidated shell.
    const live = (path: string) => cf.fetch(`https://game.example.workers.dev${path}`);
    expect((await live("/assets/_compiled/t/abc.ktx2")).headers.get("cache-control")).toBe("public, max-age=31536000, immutable, no-transform");
    expect((await live("/static/index-2.js")).headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect((await live("/sw.js")).headers.get("cache-control")).toBe("no-cache");
    expect((await live("/")).headers.get("cache-control")).toBe("no-cache");

    const text = lines.join("\n");
    expect(text).not.toContain(cf.token);
    expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]+\.eyJ/);
  });

  it("deploys the previous version again when the live site does not serve the new build", async () => {
    const cf = new FakeCloudflare("game", "https://game.example.workers.dev");
    const client = new CloudflareClient({ token: cf.token, accountId: target().accountId, fetch: cf.fetch });
    const plan0 = await planPages({ clientDir: join(makeBuild("b0", clientFiles(0)), "client"), build: "b0", previous: null, keepPrevious: 2, platform: "Workers" });
    await promoteWorker(client, workersTarget(), await stageWorker(client, workersTarget(), plan0, () => {}, cf.fetch, QUICK), () => {}, cf.fetch, join(root, "s.json"), null, QUICK);
    const good = cf.liveVersion!.id;
    cf.workers.breakLivePath = "/sw.js";

    const plan1 = await planPages({ clientDir: join(makeBuild("b1", clientFiles(1)), "client"), build: "b1", previous: null, keepPrevious: 2, platform: "Workers" });
    const staged = await stageWorker(client, workersTarget(), plan1, () => {}, cf.fetch, QUICK);
    await expect(promoteWorker(client, workersTarget(), staged, () => {}, cf.fetch, join(root, "s2.json"), null, QUICK)).rejects.toThrow(/previous version is live again/);
    expect(cf.liveVersion?.id).toBe(good);
    expect(cf.workerDeployments.slice(0, 2).map((d) => d.versions[0].version_id)).toEqual([good, staged.versionId]);
    expect(await readPagesState(join(root, "s2.json"))).toBeNull();
  });

  it("refuses a version whose preview does not serve the build and never deploys it", async () => {
    const cf = new FakeCloudflare("game", "https://game.example.workers.dev");
    const client = new CloudflareClient({ token: cf.token, accountId: target().accountId, fetch: cf.fetch });
    const plan = await planPages({ clientDir: join(makeBuild("b1", clientFiles(1)), "client"), build: "b1", previous: null, keepPrevious: 2, platform: "Workers" });
    const broken = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      return url.includes("-game.example.workers.dev") ? new Response("nope", { status: 404 }) : cf.fetch(input, init);
    }) as typeof fetch;
    await expect(stageWorker(client, workersTarget(), plan, () => {}, broken, QUICK)).rejects.toThrow(/was not deployed; production is unchanged/);
    expect(cf.workerDeployments).toEqual([]);
  });

  it("checks after the switch when preview URLs are off, creates a missing Worker, and uploads one file per request when asked", async () => {
    const off = new FakeCloudflare("game", "https://game.example.workers.dev", undefined, { previews: false });
    const offClient = new CloudflareClient({ token: off.token, accountId: target().accountId, fetch: off.fetch });
    const lines: string[] = [];
    const plan = await planPages({ clientDir: join(makeBuild("b1", clientFiles(1)), "client"), build: "b1", previous: null, keepPrevious: 2, platform: "Workers" });
    const staged = await stageWorker(offClient, workersTarget(), plan, (l) => lines.push(l), off.fetch, QUICK);
    expect(staged.previewUrl).toBeNull();
    expect(lines.join("\n")).toMatch(/Preview URLs are off/);
    await promoteWorker(offClient, workersTarget(), staged, () => {}, off.fetch, join(root, "off.json"), null, QUICK);
    expect(off.liveVersion?.id).toBe(staged.versionId);

    const missing = new FakeCloudflare("game", "https://game.example.workers.dev", undefined, { workerExists: false, singleAssetUploads: true });
    const missingClient = new CloudflareClient({ token: missing.token, accountId: target().accountId, fetch: missing.fetch });
    const plan2 = await planPages({ clientDir: join(root, "builds", "b1", "client"), build: "b1", previous: null, keepPrevious: 2, platform: "Workers" });
    const created = await stageWorker(missingClient, workersTarget(), plan2, () => {}, missing.fetch, QUICK);
    expect(created.created).toBe(true);
    expect(missing.calls.some((c) => c.route === "PUT /accounts/:account/workers/scripts/game")).toBe(true);
    expect(missing.calls.filter((c) => c.route === "POST /accounts/:account/workers/assets/upload/:hash").length).toBe(plan2.files.length);
    await promoteWorker(missingClient, workersTarget(), created, () => {}, missing.fetch, join(root, "new.json"), null, QUICK);
    expect(missing.liveVersion?.id).toBe(created.versionId);
  });

  it("dry-runs the Workers plan without credentials or network", async () => {
    const build = makeBuild("b1", clientFiles(1));
    const lines: string[] = [];
    const { done } = startCloudflarePublish(testPaths(), { dryRun: true, buildDir: build, onLog: (l) => lines.push(l.text) }, { settings: settings({ allowedOrigins: ["https://game.example.workers.dev"] }, workersTarget()), fetch: (() => { throw new Error("no network in a dry run"); }) as unknown as typeof fetch });
    expect((await done).status).toBe("succeeded");
    const text = lines.join("\n");
    expect(text).toMatch(/Cloudflare Worker game \(static assets only, no script\)/);
    expect(text).toMatch(/No cache purge/);
    expect(text).not.toMatch(/Purge \d+ unversioned/);
  });
});

/** A Worker with one live version, as the user's dashboard-created Worker has. */
async function liveWorker(): Promise<FakeCloudflare> {
  const cf = new FakeCloudflare("game", "https://game.example.workers.dev");
  const client = new CloudflareClient({ token: cf.token, accountId: target().accountId, fetch: cf.fetch });
  const plan = await planPages({ clientDir: join(makeBuild("v1", clientFiles(1)), "client"), build: "v1", previous: null, keepPrevious: 2, platform: "Workers" });
  await promoteWorker(client, workersTarget(), await stageWorker(client, workersTarget(), plan, () => {}, cf.fetch, QUICK), () => {}, cf.fetch, join(root, "seed.json"), null, QUICK);
  cf.calls.length = 0;
  return cf;
}

describe("Deploy to a Worker", () => {
  it("uploads the version before the stop and deploys it only after the new server is healthy", async () => {
    const cf = await liveWorker();
    const before = cf.liveVersion!.id;
    const host = new FakeHost();
    const atStop: string[] = [];
    const run = host.run.bind(host);
    host.run = async (command: string) => {
      if (/helper\.sh \S+ stop/.test(command))
        atStop.push(cf.liveVersion?.id ?? "", String(cf.versions.length));

      return run(command);
    };
    const lines: string[] = [];
    const paths = testPaths();
    const { done } = startDeploy(paths, { onLog: (l) => lines.push(l.text) }, { settings: settings({ allowedOrigins: ["https://game.example.workers.dev"] }, workersTarget()), secret: (_t, name) => (name === "apiToken" ? cf.token : ""), fetch: cf.fetch, shell: () => host, build: fakeBuild(paths), workerChecks: QUICK });
    const job = await done;
    expect(job.status, lines.join("\n")).toBe("succeeded");
    // At the stop the new version existed (2 versions) but production was still the old one.
    expect(atStop).toEqual([before, "2"]);
    expect(cf.liveVersion?.id).not.toBe(before);
    expect(cf.liveVersion?.manifest["/static/index-2.js"]).toBeDefined();
    expect(lines.join("\n")).not.toContain(cf.token);
  });

  it("keeps the old Worker version live when the new server fails its health check", async () => {
    const cf = await liveWorker();
    const before = cf.liveVersion!.id;
    const host = new FakeHost("health");
    const lines: string[] = [];
    const paths = testPaths();
    const { done } = startDeploy(paths, { onLog: (l) => lines.push(l.text) }, { settings: settings({ allowedOrigins: ["https://game.example.workers.dev"] }, workersTarget()), secret: (_t, name) => (name === "apiToken" ? cf.token : ""), fetch: cf.fetch, shell: () => host, build: fakeBuild(paths), workerChecks: QUICK });
    expect((await done).status).toBe("failed");
    expect(host.helperCommands).toContain("rollback");
    expect(cf.liveVersion?.id).toBe(before);
    expect(cf.calls.some((c) => c.route === "POST /accounts/:account/workers/scripts/game/deployments")).toBe(false);
    expect(lines.join("\n")).toMatch(/The old page is still live on Cloudflare \(Worker game\)/);
    expect(lines.join("\n")).not.toContain(cf.token);
  });

  it("rolls the server back too when the live site fails its check after the switch", async () => {
    const cf = await liveWorker();
    const before = cf.liveVersion!.id;
    cf.workers.breakLivePath = "/sw.js";
    const host = new FakeHost();
    const paths = testPaths();
    const { done } = startDeploy(paths, {}, { settings: settings({ allowedOrigins: ["https://game.example.workers.dev"] }, workersTarget()), secret: (_t, name) => (name === "apiToken" ? cf.token : ""), fetch: cf.fetch, shell: () => host, build: fakeBuild(paths), workerChecks: QUICK });
    expect((await done).status).toBe("failed");
    expect(cf.liveVersion?.id).toBe(before);
    expect(host.helperCommands).toContain("rollback");
  });
});

describe("Cloudflare setup against a fake Cloudflare", () => {
  /** A client on the fake with the account set. */
  function setupClient(cf: FakeCloudflare): CloudflareClient {
    return new CloudflareClient({ token: cf.token, accountId: cf.accounts[0].id, fetch: cf.fetch });
  }

  const zone = { id: "fedcba9876543210fedcba9876543210", name: "example.test" };

  it("attaches a missing Custom Domain, skips an attached one and stops on one another Worker holds", async () => {
    const cf = new FakeCloudflare("game", "https://play.example.test");
    const client = setupClient(cf);
    const lines: string[] = [];
    expect(await customDomainState(client, "play.example.test", "game")).toEqual({ state: "missing" });
    await ensureCustomDomain(client, "game", "play.example.test", zone, (l) => lines.push(l));
    expect(cf.domains).toEqual([{ id: "dom-1", hostname: "play.example.test", service: "game", zone_id: zone.id }]);
    expect(cf.dns).toEqual([]);

    cf.calls.length = 0;
    await ensureCustomDomain(client, "game", "play.example.test", zone, (l) => lines.push(l));
    expect(cf.calls.some((c) => c.route.startsWith("PUT"))).toBe(false);
    expect(lines.at(-1)).toMatch(/ok\s+Custom Domain play\.example\.test is attached/);

    cf.domains[0].service = "other-worker";
    await expect(ensureCustomDomain(client, "game", "play.example.test", zone, () => {})).rejects.toThrow(/already a Custom Domain of the Worker "other-worker"/);
    expect(cf.domains[0].service).toBe("other-worker");
  });

  it("creates and then updates the game server's DNS-only records, and refuses a CNAME", async () => {
    const cf = new FakeCloudflare("game", "https://play.example.test");
    const client = setupClient(cf);
    await ensureDnsRecords(client, zone, "game.example.test", { ipv4: "203.0.113.10", ipv6: "2001:db8::10" }, () => {});
    expect(cf.dns.map((r) => [r.type, r.name, r.content, r.proxied])).toEqual([["A", "game.example.test", "203.0.113.10", false], ["AAAA", "game.example.test", "2001:db8::10", false]]);
    cf.calls.length = 0;
    await ensureDnsRecords(client, zone, "game.example.test", { ipv4: "203.0.113.10", ipv6: "2001:db8::10" }, () => {});
    expect(cf.calls.filter((c) => !c.route.startsWith("GET"))).toEqual([]);
    await ensureDnsRecords(client, zone, "game.example.test", { ipv4: "203.0.113.99", ipv6: null }, () => {});
    expect(cf.dns.filter((r) => r.type === "A").map((r) => r.content)).toEqual(["203.0.113.99"]);

    cf.dns.push({ id: "c1", zone: zone.id, type: "CNAME", name: "cname.example.test", content: "elsewhere.test", proxied: true });
    await expect(ensureDnsRecords(client, zone, "cname.example.test", { ipv4: "203.0.113.10", ipv6: null }, () => {})).rejects.toThrow(/has a CNAME record/);
  });

  it("adds its zone rules next to other rules, once", async () => {
    const cf = new FakeCloudflare("game", "https://play.example.test");
    const client = setupClient(cf);
    cf.rulesets.set(`${zone.id}:http_config_settings`, [{ id: "theirs", ref: "someone_else", expression: "true", action: "set_config", action_parameters: { rocket_loader: true } }]);
    await ensureZoneRules(client, zone, "play.example.test", () => {});
    const config = cf.rulesets.get(`${zone.id}:http_config_settings`)!;
    expect(config.map((r) => r.ref)).toEqual(["someone_else", "deploy_play_example_test_client_config"]);
    expect(config[1]).toMatchObject({ action: "set_config", action_parameters: { rocket_loader: false, email_obfuscation: false }, expression: '(http.host eq "play.example.test")' });
    expect(cf.rulesets.get(`${zone.id}:http_response_compression`)?.[0]).toMatchObject({ action: "compress_response", action_parameters: { algorithms: [{ name: "brotli" }, { name: "gzip" }, { name: "auto" }] } });
    cf.calls.length = 0;
    await ensureZoneRules(client, zone, "play.example.test", () => {});
    expect(cf.calls.filter((c) => c.route.startsWith("PUT"))).toEqual([]);
    expect(zoneCandidates("play.example.test")).toEqual(["play.example.test", "example.test"]);
  });

  it("finds the account from the zone when the token has no Account Settings permission", async () => {
    const cf = new FakeCloudflare("game", "https://play.example.test");
    cf.accountOwnedToken = true;
    cf.denied.add("Account Settings");
    const client = new CloudflareClient({ token: cf.token, accountId: "", fetch: cf.fetch });
    expect(await client.verifyToken()).toBe("active");
    expect(await resolveAccount(client, "", ["play.example.test"])).toEqual({ id: cf.accounts[0].id, name: "Test Account" });
    const checks = await checkCloudflare(new CloudflareClient({ token: cf.token, accountId: "", fetch: cf.fetch }), { accountId: "", target: "workers", workerName: "game", pagesProject: "", customDomain: "play.example.test", signalingHost: "game.example.test" });
    expect(checks.find((c) => c.label === "Account")).toMatchObject({ ok: true, detail: expect.stringContaining("found from its zone") });
    expect(checks.filter((c) => c.ok === false)).toEqual([]);
  });

  it("skips the optional zone rules when the token can't set them", async () => {
    const cf = new FakeCloudflare("game", "https://play.example.test");
    cf.denied.add("Config Rules");
    cf.denied.add("Response Compression");
    const client = new CloudflareClient({ token: cf.token, accountId: cf.accounts[0].id, fetch: cf.fetch });
    const lines: string[] = [];
    await ensureZoneRules(client, { id: cf.zones[0].id, name: cf.zones[0].name }, "play.example.test", (l) => lines.push(l));
    expect(lines).toEqual([
      expect.stringMatching(/^ {2}skip {3}http_config_settings rule for play.example.test: the token lacks Config Rules: Edit \(zone\)/),
      expect.stringMatching(/^ {2}skip {3}http_response_compression rule for play.example.test: the token lacks Response Compression: Edit \(zone\)/),
    ]);
    expect(cf.rulesets.size).toBe(0);
  });

  it("accepts a game server A record set by hand when the token can't edit DNS, and says what to set otherwise", async () => {
    const cf = new FakeCloudflare("game", "https://play.example.test");
    cf.denied.add("DNS");
    const client = new CloudflareClient({ token: cf.token, accountId: cf.accounts[0].id, fetch: cf.fetch });
    const settings = { host: { signalingHost: "game.example.test", publicIp: "", nginx: "letsencrypt" } } as unknown as DeploySettingsValues;
    const context = { account: cf.accounts[0], clientZone: null, gameZone: { id: cf.zones[0].id, name: cf.zones[0].name }, desktopZone: null };
    const facts = { PUBLIC_IPV4: "203.0.113.7", PUBLIC_IPV6: "none" };
    const lines: string[] = [];
    await applyGameDns(client, settings, context, facts, (l) => lines.push(l), async () => ["203.0.113.7"]);
    expect(lines).toEqual([expect.stringMatching(/ok {5}DNS A game\.example\.test -> 203\.0\.113\.7 \(set by hand/)]);
    await expect(applyGameDns(client, settings, context, facts, () => {}, async () => ["198.51.100.1"]))
      .rejects.toThrow(/set an A record game.example.test -> 203.0.113.7 with the proxy off/);
    expect(cf.dns).toEqual([]);
  });

  it("Test Token accepts an account-owned token, which only the account's verify route knows", async () => {
    const cf = new FakeCloudflare("game", "https://play.example.test");
    cf.accountOwnedToken = true;
    const client = new CloudflareClient({ token: `  ${cf.token}\n`, accountId: "", fetch: cf.fetch });
    expect(await client.verifyToken()).toBe("active");
    const checks = await checkCloudflare(client, { accountId: "", target: "workers", workerName: "game", pagesProject: "", customDomain: "play.example.test", signalingHost: "game.example.test" });
    expect(checks.find((c) => c.label === "Token is valid")).toMatchObject({ ok: true, detail: "active" });
  });

  it("Test Token lists exactly the missing permissions and creates nothing", async () => {
    const cf = new FakeCloudflare("game", "https://play.example.test");
    cf.denied.add("DNS");
    cf.denied.add("Response Compression");
    const checks = await checkCloudflare(new CloudflareClient({ token: cf.token, accountId: "", fetch: cf.fetch }), { accountId: "", target: "workers", workerName: "game", pagesProject: "", customDomain: "play.example.test", signalingHost: "game.example.test" });
    const failed = checks.filter((c) => c.ok === false).map((c) => c.label);
    expect(failed).toEqual(["Token: DNS: Read and Edit (zone)"]);
    expect(checks.find((c) => c.label === "Token: DNS: Read and Edit (zone)")?.detail).toMatch(/^Missing Read and Edit on "DNS": edit the token and, in a permission policy scoped to your zone .* Or set the A record game\.example\.test/);
    // The zone rules are optimisations: missing permission is a note, not a failure.
    expect(checks.find((c) => c.label === "Token: Response Compression: Edit (zone)")).toMatchObject({ ok: null, detail: expect.stringMatching(/^optional, not granted: Deploy skips this rule/) });
    expect(checks.find((c) => c.label === "Custom Domain play.example.test")?.detail).toMatch(/not attached yet/);
    expect(cf.domains).toEqual([]);
    expect(cf.dns).toEqual([]);
    expect(cf.rulesets.size).toBe(0);
  });
});

describe("OpenSSH keys", () => {
  it("generates an OpenSSH Ed25519 key whose public line and fingerprint parse", () => {
    const key = generateOpenSshEd25519("test");
    expect(key).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+\n-----END OPENSSH PRIVATE KEY-----$/);
    const line = openSshPublicLine(key, "deploy")!;
    expect(line).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]+=* deploy$/);
    expect(sshFingerprint(line)).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    const check = spawnSync("ssh-keygen", ["-y", "-f", "/dev/stdin"], { input: `${key}\n`, encoding: "utf8" });
    if (!check.error && check.status === 0)
      expect(check.stdout.trim().split(" ").slice(0, 2).join(" ")).toBe(line.split(" ").slice(0, 2).join(" "));
  });

  it("reads ssh-keyscan output, best key type first", () => {
    const keys = parseKeyscan("# host:22 SSH-2.0\nhost ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ==\nhost ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA==\n");
    expect(keys.map((k) => k.type)).toEqual(["ssh-ed25519", "ssh-rsa"]);
    expect(keys[0].fingerprint).toMatch(/^SHA256:/);
  });

  it("falls back to ssh itself when ssh-keyscan can't negotiate (Windows' keyscan vs post-quantum key exchange)", async () => {
    const calls: string[][] = [];
    const run: CommandRunner = async (command, args) => {
      calls.push([command, ...args]);
      if (command === "ssh" && args[0] === "-G")
        return { code: 0, stdout: "hostname 203.0.113.7\nport 22\n", stderr: "" };
      if (command === "ssh-keyscan")
        return { code: 1, stdout: "", stderr: "# 203.0.113.7:22 SSH-2.0-OpenSSH_9.6p1\nchoose_kex: unsupported KEX method sntrup761x25519-sha512@openssh.com\n" };
      // ssh with a throwaway known_hosts records the key the server proved, then fails authentication.
      const file = args.find((a) => a.startsWith("UserKnownHostsFile="))!.slice("UserKnownHostsFile=".length);
      if (args.includes("HostKeyAlgorithms=ssh-ed25519"))
        await appendFile(file, "203.0.113.7 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA==\n");
      return { code: 255, stdout: "", stderr: "hostkey-probe@203.0.113.7: Permission denied (publickey).\n" };
    };
    const result = await scanHostKeys("root@203.0.113.7", 22, run);
    expect(result.keys.map((k) => k.type)).toEqual(["ssh-ed25519"]);
    const ssh = calls.filter((c) => c[0] === "ssh" && c[1] !== "-G");
    expect(ssh).toHaveLength(3);
    expect(ssh[0]).toEqual(expect.arrayContaining(["BatchMode=yes", "StrictHostKeyChecking=accept-new", "PreferredAuthentications=none"]));
  });
});

describe("Deploy with machine setup and Cloudflare automation", () => {
  /** Settings for a fresh machine and a Worker with a Custom Domain on the fake zone. */
  function autoSettings(): DeploySettingsValues {
    return settings({ manageHost: true, sshHost: "root@203.0.113.10", signalingHost: "game.example.test", nginx: "letsencrypt", letsEncryptEmail: "ops@example.test", allowedOrigins: ["https://play.example.test"] }, workersTarget({ accountId: "", customDomain: "play.example.test", siteUrl: "https://play.example.test" }));
  }

  /** Secrets: the token and a deploy user key (generated like Project Settings does). */
  function secrets(cf: FakeCloudflare, key: string) {
    return (_type: string, name: string) => (name === "apiToken" ? cf.token : name === "deployUserKey" ? key : "");
  }

  it("sets a fresh machine up as root, then deploys as the deploy user, with DNS, Custom Domain and rules done", async () => {
    const cf = new FakeCloudflare("game", "https://play.example.test");
    const host = new FakeHost();
    const key = generateOpenSshEd25519();
    const lines: string[] = [];
    const paths = testPaths();
    const { done } = startDeploy(paths, { onLog: (l) => lines.push(l.text) }, { settings: autoSettings(), secret: secrets(cf, key), fetch: cf.fetch, shell: (h) => host.as(h.sshHost), build: fakeBuild(paths), workerChecks: QUICK });
    const job = await done;
    expect(job.status, lines.join("\n")).toBe("succeeded");
    const admin = host.byLogin.filter((c) => c.login === "root@203.0.113.10").map((c) => helperName(c.command)).filter(Boolean);
    expect(admin).toEqual(["bootstrap", "bootstrap", "cleanup"]);
    expect(host.byLogin.find((c) => helperName(c.command) === "bootstrap" && c.command.includes(" apply"))?.command).toContain("bash ");
    const asDeploy = host.byLogin.filter((c) => c.login === "deploy@203.0.113.10" && helperName(c.command) && !c.command.startsWith("sha256sum "));
    expect(asDeploy.every((c) => c.command.startsWith("sudo -n /usr/local/sbin/game-server-deploy "))).toBe(true);
    expect(asDeploy.map((c) => helperName(c.command))).toContain("switch");
    expect(cf.dns.map((r) => [r.type, r.name, r.content, r.proxied])).toEqual([["A", "game.example.test", "203.0.113.10", false], ["AAAA", "game.example.test", "2001:db8::10", false]]);
    expect(cf.domains.map((d) => [d.hostname, d.service])).toEqual([["play.example.test", "game"]]);
    expect(cf.rulesets.size).toBe(2);
    expect(cf.liveVersion?.manifest["/static/index-2.js"]).toBeDefined();
    const text = lines.join("\n");
    expect(text).toMatch(/Account: Test Account \(found from the token\)/);
    expect(text).not.toContain(cf.token);
    expect(text).not.toContain(key.split("\n")[1]);
    expect(host.commands.join("\n")).not.toContain(key.split("\n")[1]);

    // The second deploy finds the machine set up: no root login, nothing to change on Cloudflare's side.
    const again = new FakeHost();
    again.setUp = true;
    cf.calls.length = 0;
    const second = startDeploy(paths, {}, { settings: autoSettings(), secret: secrets(cf, key), fetch: cf.fetch, shell: (h) => again.as(h.sshHost), build: fakeBuild(paths), workerChecks: QUICK });
    expect((await second.done).status).toBe("succeeded");
    expect(again.byLogin.some((c) => c.login.startsWith("root@") && helperName(c.command))).toBe(false);
    expect(cf.calls.filter((c) => /dns_records|workers\/domains|rulesets/.test(c.route) && !c.route.startsWith("GET"))).toEqual([]);
  });

  it("stops before changing anything on an unsupported OS, and on a Custom Domain held by another Worker", async () => {
    const cf = new FakeCloudflare("game", "https://play.example.test");
    const host = new FakeHost();
    host.os = "Fedora Linux 41";
    const paths = testPaths();
    const lines: string[] = [];
    const first = startDeploy(paths, { onLog: (l) => lines.push(l.text) }, { settings: autoSettings(), secret: secrets(cf, generateOpenSshEd25519()), fetch: cf.fetch, shell: (h) => host.as(h.sshHost), build: fakeBuild(paths), workerChecks: QUICK });
    expect((await first.done).status).toBe("failed");
    expect(lines.join("\n")).toMatch(/Debian and Ubuntu only/);
    expect(host.byLogin.some((c) => / bootstrap 'apply'| bootstrap apply/.test(c.command))).toBe(false);
    expect(cf.versions).toEqual([]);

    const held = new FakeCloudflare("game", "https://play.example.test");
    held.domains.push({ id: "d0", hostname: "play.example.test", service: "other-worker", zone_id: "fedcba9876543210fedcba9876543210" });
    const ready = new FakeHost();
    ready.setUp = true;
    const second = startDeploy(paths, {}, { settings: autoSettings(), secret: secrets(held, generateOpenSshEd25519()), fetch: held.fetch, shell: (h) => ready.as(h.sshHost), build: fakeBuild(paths), workerChecks: QUICK });
    expect((await second.done).status).toBe("failed");
    expect(ready.helperCommands).not.toContain("stop");
    expect(held.workerDeployments).toEqual([]);
    expect(held.domains[0].service).toBe("other-worker");
  });

  it("dry-runs every automated step without secrets, ssh or network", async () => {
    const paths = testPaths();
    makeBuild("v1", clientFiles(1));
    const lines: string[] = [];
    const { done } = startDeploy(paths, { dryRun: true, onLog: (l) => lines.push(l.text) }, { settings: autoSettings(), secret: () => { throw new Error("a dry run reads no secrets"); }, shell: () => { throw new Error("a dry run opens no ssh"); }, fetch: (() => { throw new Error("no network"); }) as unknown as typeof fetch });
    expect((await done).status, lines.join("\n")).toBe("succeeded");
    const text = lines.join("\n");
    expect(text).toMatch(/Find the account from the token/);
    expect(text).toMatch(/Attach play\.example\.test to the Worker game as a Custom Domain/);
    expect(text).toMatch(/Point game\.example\.test at the game server: A \(and AAAA with IPv6\)/);
    expect(text).toMatch(/Node v24\.\d+\.\d+ from nodejs\.org/);
    expect(text).toMatch(/User deploy: key-only login/);
    expect(text).toMatch(/Machine setup/);
  });

  it("Check Setup reports the host key fingerprint to trust when none is pinned, read-only", async () => {
    const cf = new FakeCloudflare("game", "https://play.example.test");
    const base = autoSettings();
    base.host.hostKeys = [];
    const checks = await checkSetup(testPaths(), { settings: base, secret: secrets(cf, ""), fetch: cf.fetch, scan: async () => ({ hostname: "203.0.113.10", port: 22, keys: [{ line: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA==", type: "ssh-ed25519", fingerprint: "SHA256:abc" }] }) });
    expect(checks.find((c) => c.label === "Host key")?.detail).toMatch(/SHA256:abc/);
    expect(checks.filter((c) => c.label.startsWith("Token:")).every((c) => c.ok)).toBe(true);
    expect(cf.domains).toEqual([]);
    expect(cf.dns).toEqual([]);
  });
});

describe("Desktop installer Cloudflare R2 publish", () => {
  /** Extension expected by {@link findBuiltInstaller} on the host platform. */
  const platformExt = process.platform === "darwin" ? ".dmg" : process.platform === "linux" ? ".AppImage" : ".exe";

  /** Settings with a desktop R2 download domain configured. */
  function desktopSettings(overrides: Partial<CloudflareTargetSettings> = {}): DeploySettingsValues {
    return settings(
      { manageHost: false, sshHost: "", signalingHost: "game.example.test", allowedOrigins: ["https://play.example.test"] },
      workersTarget({
        accountId: "",
        customDomain: "play.example.test",
        siteUrl: "https://play.example.test",
        publishDesktopOnDeploy: true,
        desktopBucket: "game-downloads",
        desktopDomain: "downloads.example.test",
        desktopInstallerName: `Game-Setup${platformExt}`,
        ...overrides,
      }),
    );
  }

  /** Fake `pack-desktop.mjs` runner that writes a deterministic installer file into `--out-dir`. */
  function fakePacker(invocations: string[][], payload = "MZ-fake-desktop-installer-bytes") {
    return async (command: string, args: string[]) => {
      invocations.push([command, ...args]);
      const outIdx = args.indexOf("--out-dir");
      if (outIdx < 0 || !args[outIdx + 1])
        throw new Error("Expected --out-dir argument");

      const outDir = args[outIdx + 1];
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, `Game Setup 0.1.0${platformExt}`), payload);
    };
  }

  it("dry-runs desktop publish without secrets, network, or packaging", async () => {
    const paths = testPaths();
    const cfg = desktopSettings();
    const lines: string[] = [];
    const { done } = startDesktopPublish(paths, { dryRun: true, onLog: (l) => lines.push(l.text) }, {
      settings: cfg,
      secret: () => { throw new Error("a dry run reads no secrets"); },
      fetch: (() => { throw new Error("a dry run makes no network calls"); }) as unknown as typeof fetch,
      command: async () => { throw new Error("a dry run runs no commands"); },
    });
    const job = await done;
    expect(job.status, lines.join("\n")).toBe("succeeded");
    const text = lines.join("\n");
    expect(text).toMatch(/slim desktop launcher installer pointing at https:\/\/play\.example\.test/);
    expect(text).toMatch(/R2 bucket "game-downloads"/);
    expect(text).toContain(desktopDownloadUrlOf(cfg.cloudflare));
  });

  it("packages the slim launcher, creates the R2 bucket and custom domain, uploads the installer, and verifies HEAD", async () => {
    const cf = new FakeCloudflare("game", "https://play.example.test");
    const paths = testPaths();
    const cfg = desktopSettings();
    const invocations: string[][] = [];
    const lines: string[] = [];
    const { done } = startDesktopPublish(paths, { onLog: (l) => lines.push(l.text) }, {
      settings: cfg,
      secret: (_type, name) => (name === "apiToken" ? cf.token : ""),
      fetch: cf.fetch,
      command: fakePacker(invocations, "installer-v1"),
    });

    const job = await done;
    expect(job.status, lines.join("\n")).toBe("succeeded");
    expect(invocations).toHaveLength(1);
    expect(invocations[0]).toEqual(expect.arrayContaining(["--dist", "--launcher-only", "--update-url", "https://play.example.test"]));
    expect(cf.r2Buckets.has("game-downloads")).toBe(true);
    expect(cf.r2Domains.get("downloads.example.test")).toEqual({ bucket: "game-downloads", zoneId: cf.zones[0].id });

    const installerKey = `game-downloads/${cfg.cloudflare.desktopInstallerName}`;
    expect(cf.r2Objects.get(installerKey)?.data.toString("utf8")).toBe("installer-v1");
    const releaseObj = cf.r2Objects.get("game-downloads/desktop-release.json");
    expect(releaseObj).toBeDefined();
    const release = JSON.parse(releaseObj!.data.toString("utf8")) as { file: string; downloadUrl: string; updateUrl: string; sha256: string };
    expect(release.file).toBe(cfg.cloudflare.desktopInstallerName);
    expect(release.downloadUrl).toBe(`https://downloads.example.test/${cfg.cloudflare.desktopInstallerName}`);
    expect(release.updateUrl).toBe("https://play.example.test");
    expect(release.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(lines.join("\n")).toContain(`DESKTOP_DOWNLOAD_URL=${release.downloadUrl}`);

    // Second publish reuses the existing R2 bucket and custom domain without recreating them.
    cf.calls.length = 0;
    const second = startDesktopPublish(paths, {}, {
      settings: cfg,
      secret: (_type, name) => (name === "apiToken" ? cf.token : ""),
      fetch: cf.fetch,
      command: fakePacker(invocations, "installer-v2"),
    });
    expect((await second.done).status).toBe("succeeded");
    expect(cf.r2Objects.get(installerKey)?.data.toString("utf8")).toBe("installer-v2");
    expect(cf.calls.filter((c) => c.route.startsWith("POST /accounts/") && c.route.includes("/r2/buckets"))).toEqual([]);
  });

  it("automatically publishes the desktop installer during Cloudflare client upload when publishDesktopOnDeploy is enabled", async () => {
    const cf = new FakeCloudflare("game", "https://play.example.test");
    const paths = testPaths();
    const cfg = desktopSettings({ publishDesktopOnDeploy: true });
    const invocations: string[][] = [];
    const lines: string[] = [];
    const { done } = startCloudflarePublish(paths, { onLog: (l) => lines.push(l.text) }, {
      settings: cfg,
      secret: (_type, name) => (name === "apiToken" ? cf.token : ""),
      fetch: cf.fetch,
      build: fakeBuild(paths),
      command: fakePacker(invocations, "installer-auto"),
      workerChecks: QUICK,
    });

    const job = await done;
    expect(job.status, lines.join("\n")).toBe("succeeded");
    expect(cf.liveVersion?.manifest["/static/index-2.js"]).toBeDefined();
    expect(invocations).toHaveLength(1);
    expect(cf.r2Objects.get(`game-downloads/${cfg.cloudflare.desktopInstallerName}`)?.data.toString("utf8")).toBe("installer-auto");
  });

  it("Test Token checks Workers R2 Storage permission when a Desktop Download Domain is configured", async () => {
    const cf = new FakeCloudflare("game", "https://play.example.test");
    cf.denied.add("Workers R2 Storage");
    const client = new CloudflareClient({ token: cf.token, accountId: "", fetch: cf.fetch });
    const deniedChecks = await checkCloudflare(client, {
      accountId: "",
      target: "workers",
      workerName: "game",
      pagesProject: "",
      customDomain: "play.example.test",
      signalingHost: "",
      desktopDomain: "downloads.example.test",
      desktopBucket: "game-downloads",
    });
    expect(deniedChecks.find((c) => c.label === "Token: Workers R2 Storage: Edit (account)")).toMatchObject({ ok: false });

    cf.denied.delete("Workers R2 Storage");
    const grantedChecks = await checkCloudflare(client, {
      accountId: "",
      target: "workers",
      workerName: "game",
      pagesProject: "",
      customDomain: "play.example.test",
      signalingHost: "",
      desktopDomain: "downloads.example.test",
      desktopBucket: "game-downloads",
    });
    expect(grantedChecks.find((c) => c.label === "Token: Workers R2 Storage: Edit (account)")).toMatchObject({ ok: true });
    expect(grantedChecks.find((c) => c.label === "R2 Bucket game-downloads")).toMatchObject({ ok: null, detail: expect.stringMatching(/first desktop publish creates it/) });
  });

  it("spawnCommand runs process.execPath directly even when its path contains spaces", async () => {
    const out: string[] = [];
    const run = spawnCommand(root);
    await run(process.execPath, ["-e", "console.log('ok:' + process.argv[1])", "hello world"], (line) => out.push(line));
    expect(out.some((l) => l.includes("ok:hello world"))).toBe(true);
  });
});

describe("Full Deploy ships the Steam build in step with the server", () => {
  const KEY = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
  const APP = 3456780;
  const DEPOT = 3456781;

  /** Settings of a project on Steam: every depot id the same so the test does not depend on the host OS. */
  function steamSettings(overrides: Partial<SteamTargetSettings> = {}): DeploySettingsValues {
    const steamcmd = join(root, "steamcmd.exe");
    writeFileSync(steamcmd, "");
    return settings({ allowedOrigins: ["https://game.example.workers.dev"] }, workersTarget(), { appId: APP, windowsDepotId: DEPOT, macDepotId: DEPOT, linuxDepotId: DEPOT, steamCmdPath: steamcmd, promoteLiveOnDeploy: true, hasBuildUsername: true, hasPublisherApiKey: true, ...overrides });
  }

  /** The secrets a Steam deploy reads. */
  function steamSecrets(cf: FakeCloudflare) {
    return (_type: string, name: string) => (name === "apiToken" ? cf.token : name === "buildUsername" ? "vast_builder" : name === "publisherApiKey" ? KEY : "");
  }

  /** Everything one Steam deploy test needs: a live Worker, a fake Steamworks in front of it, a fake steamcmd and a host that reports the order of events. */
  async function steamDeploy(options: { failAt?: string | null; uploadOutput?: string[]; uploadFailure?: () => Error; live?: Record<string, number> } = {}) {
    const cf = await liveWorker();
    const steamworks = fakeSteamworks(options.live ?? { public: 100 }, cf.fetch);
    const events: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("SetAppBuildLive"))
        events.push("setlive");

      return steamworks.fetchImpl(input, init);
    }) as typeof fetch;
    const host = new FakeHost(options.failAt ?? null);
    const run = host.run.bind(host);
    host.run = async (command: string) => {
      const name = helperName(command);
      if (name === "stop" || name === "health" || name === "rollback")
        events.push(name);

      return run(command);
    };
    const steamcmd = fakeSteamCmd({ appId: APP, depotId: DEPOT, firstBuildId: 101, uploadOutput: options.uploadOutput, uploadFailure: options.uploadFailure, onSteamCmd: (args) => events.push(args.includes("+run_app_build") ? "steamcmd" : "steamcmd-login") });
    return { cf, steamworks, events, fetchImpl, host, steamcmd };
  }

  it("uploads the Steam build before the stop, sets it live only after the health check, records the deployed build and ships it again on a Steam retry", async () => {
    const paths = testPaths();
    const { cf, steamworks, events, fetchImpl, host, steamcmd } = await steamDeploy();
    const lines: string[] = [];
    const { done } = startDeploy(paths, { onLog: (l) => lines.push(l.text) }, { settings: steamSettings(), secret: steamSecrets(cf), fetch: fetchImpl, shell: () => host, build: fakeBuild(paths), command: steamcmd.command, workerChecks: QUICK, steamChecks: QUICK });
    const job = await done;
    const text = lines.join("\n");
    expect(job.status, text).toBe("succeeded");
    expect(events).toEqual(["steamcmd", "stop", "health", "setlive"]);
    expect(steamworks.state.live.public).toBe(101);
    expect(steamworks.state.setLive).toEqual([{ buildid: "101", betakey: "public" }]);
    expect(job.steam).toMatchObject({ build: "v2", buildId: 101, branch: "public", status: "live", previousBuildId: 100 });
    expect(await readLastDeploy(paths)).toMatchObject({ build: "v2", steam: { appId: APP, depotId: DEPOT, buildId: 101, status: "live", previousBuildId: 100 } });
    const upload = steamcmd.runs.find((r) => r.args.includes("+run_app_build"))!;
    expect(upload.options).toMatchObject({ stdin: "ignore" });
    expect(upload.options?.timeoutMs).toBeGreaterThan(0);
    expect(text).toMatch(/BuildID 101 is on Steamworks and not live/);
    expect(text).toMatch(/serves BuildID 100 before the switch/);
    expect(text).toMatch(/confirmed by Steamworks/);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("vast_builder");

    // A later Steam publish ships the build the server runs, not a new one.
    const retryLines: string[] = [];
    const retry = startSteamPublish(paths, { promoteSteamLive: false, onLog: (l) => retryLines.push(l.text) }, { settings: steamSettings(), secret: steamSecrets(cf), fetch: fetchImpl, build: async () => { throw new Error("a Steam retry must not build a new client"); }, command: steamcmd.command });
    expect((await retry.done).status, retryLines.join("\n")).toBe("succeeded");
    expect(retryLines.join("\n")).toMatch(/Shipping the deployed build v2/);
    expect(retryLines.join("\n")).toMatch(/Published Steam build v2 .*BuildID 102/);
    expect((await readLastDeploy(paths))?.steam).toMatchObject({ buildId: 102, status: "uploaded" });

    // Only --fresh-build builds anew, and says the result is newer than the server.
    const freshLines: string[] = [];
    const fresh = startSteamPublish(paths, { freshBuild: true, promoteSteamLive: false, onLog: (l) => freshLines.push(l.text) }, { settings: steamSettings(), secret: steamSecrets(cf), fetch: fetchImpl, build: fakeBuild(paths), command: steamcmd.command });
    expect((await fresh.done).status, freshLines.join("\n")).toBe("succeeded");
    expect(freshLines.join("\n")).toMatch(/Warning: building a new client/);
  });

  it("keeps the old Steam build live when the new server fails its health check", async () => {
    const paths = testPaths();
    const { cf, steamworks, events, fetchImpl, host, steamcmd } = await steamDeploy({ failAt: "health" });
    const lines: string[] = [];
    const { done } = startDeploy(paths, { onLog: (l) => lines.push(l.text) }, { settings: steamSettings(), secret: steamSecrets(cf), fetch: fetchImpl, shell: () => host, build: fakeBuild(paths), command: steamcmd.command, workerChecks: QUICK, steamChecks: QUICK });
    expect((await done).status).toBe("failed");
    expect(events).toEqual(["steamcmd", "stop", "health", "rollback"]);
    expect(steamworks.state.setLive).toEqual([]);
    expect(steamworks.state.live.public).toBe(100);
    expect(lines.join("\n")).toMatch(/Steam BuildID 101 is uploaded and not live: the branch still serves the old build/);
    expect(await readLastDeploy(paths)).toBeNull();
  });

  it("stops before anything changes when steamcmd exits 0 without a BuildID or asks for a password", async () => {
    const paths = testPaths();
    const quiet = await steamDeploy({ uploadOutput: ["Logging in user 'vast_builder' to Steam Public...OK", "Uploading content..."] });
    const lines: string[] = [];
    const { done } = startDeploy(paths, { onLog: (l) => lines.push(l.text) }, { settings: steamSettings(), secret: steamSecrets(quiet.cf), fetch: quiet.fetchImpl, shell: () => quiet.host, build: fakeBuild(paths), command: quiet.steamcmd.command, workerChecks: QUICK, steamChecks: QUICK });
    expect((await done).status).toBe("failed");
    expect(quiet.events).toEqual(["steamcmd"]);
    expect(quiet.host.helperCommands).not.toContain("install");
    expect(quiet.cf.liveVersion?.manifest["/static/index-2.js"]).toBeUndefined();
    expect(lines.join("\n")).toMatch(/without printing a BuildID/);
    expect(lines.join("\n")).toMatch(/Nothing live was changed/);

    const expired = await steamDeploy({ uploadOutput: ["Logging in user 'vast_builder' to Steam Public...", "password:"], uploadFailure: () => new CommandAbortedError("steamcmd asked for a password or Steam Guard code: the cached login of the build account has expired. Refresh the cached login", "prompt") });
    const expiredLines: string[] = [];
    const second = startDeploy(paths, { onLog: (l) => expiredLines.push(l.text) }, { settings: steamSettings(), secret: steamSecrets(expired.cf), fetch: expired.fetchImpl, shell: () => expired.host, build: fakeBuild(paths), command: expired.steamcmd.command, workerChecks: QUICK, steamChecks: QUICK });
    expect((await second.done).status).toBe("failed");
    expect(expired.events).toEqual(["steamcmd"]);
    expect(expiredLines.join("\n")).toMatch(/cached login of the build account has expired/);
  });

  it("puts the previous Steam build back and reports the failure when the branch does not take the new build, leaving the healthy server live", async () => {
    const paths = testPaths();
    const { cf, steamworks, events, fetchImpl, host, steamcmd } = await steamDeploy();
    steamworks.state.stuck = true;
    const lines: string[] = [];
    const { done } = startDeploy(paths, { onLog: (l) => lines.push(l.text) }, { settings: steamSettings(), secret: steamSecrets(cf), fetch: fetchImpl, shell: () => host, build: fakeBuild(paths), command: steamcmd.command, workerChecks: QUICK, steamChecks: QUICK });
    const job = await done;
    expect(job.status).toBe("failed");
    expect(steamworks.state.setLive).toEqual([{ buildid: "101", betakey: "public" }, { buildid: "100", betakey: "public" }]);
    expect(events).not.toContain("rollback");
    expect(cf.liveVersion?.manifest["/static/index-2.js"]).toBeDefined();
    expect(job.steam).toMatchObject({ build: "v2", buildId: 101, status: "failed" });
    expect(lines.join("\n")).toMatch(/BuildID 100 is live again/);
    expect(lines.join("\n")).toMatch(/a store publish failed: Steam:/);
    expect(await readLastDeploy(paths)).toMatchObject({ build: "v2", steam: { status: "failed", buildId: 101 } });
  });

  it("leaves the promotion by hand when Promote live is off and refuses to promote without the Publisher Web API Key", async () => {
    const paths = testPaths();
    const manual = await steamDeploy();
    const lines: string[] = [];
    const { done } = startDeploy(paths, { promoteSteamLive: false, onLog: (l) => lines.push(l.text) }, { settings: steamSettings(), secret: steamSecrets(manual.cf), fetch: manual.fetchImpl, shell: () => manual.host, build: fakeBuild(paths), command: manual.steamcmd.command, workerChecks: QUICK, steamChecks: QUICK });
    const job = await done;
    expect(job.status, lines.join("\n")).toBe("succeeded");
    expect(manual.steamworks.state.setLive).toEqual([]);
    expect(job.steam).toMatchObject({ status: "uploaded", buildId: 101 });
    expect(lines.join("\n")).toMatch(/set it live on Steamworks > SteamPipe > Builds now/);

    const noKey = await steamDeploy();
    const noKeyLines: string[] = [];
    const refused = startDeploy(paths, { onLog: (l) => noKeyLines.push(l.text) }, { settings: steamSettings({ hasPublisherApiKey: false }), secret: steamSecrets(noKey.cf), fetch: noKey.fetchImpl, shell: () => noKey.host, build: fakeBuild(paths), command: noKey.steamcmd.command, workerChecks: QUICK, steamChecks: QUICK });
    expect((await refused.done).status).toBe("failed");
    expect(noKey.events).toEqual([]);
    expect(noKeyLines.join("\n")).toMatch(/Publisher Web API Key .* is required to set the Steam build live from a Full Deploy/);
  });

  it("skips Steam for a project without an App ID even though Include Steam Build In Full Deploy is on", async () => {
    const paths = testPaths();
    const cf = await liveWorker();
    const host = new FakeHost();
    const lines: string[] = [];
    const { done } = startDeploy(paths, { onLog: (l) => lines.push(l.text) }, { settings: settings({ allowedOrigins: ["https://game.example.workers.dev"] }, workersTarget()), secret: (_t, name) => (name === "apiToken" ? cf.token : ""), fetch: cf.fetch, shell: () => host, build: fakeBuild(paths), command: async () => { throw new Error("no local command should run"); }, workerChecks: QUICK });
    expect((await done).status, lines.join("\n")).toBe("succeeded");
    expect(lines.join("\n")).toMatch(/Steam is skipped: .* App ID is not set/);
  });
});

