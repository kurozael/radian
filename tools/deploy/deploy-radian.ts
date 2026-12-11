import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const STAGE_DIR = join(REPO_ROOT, "builds", "radian-web");
const SITE_DIST = join(REPO_ROOT, "apps", "site", "dist");
const EDITOR_DIST = join(REPO_ROOT, "apps", "editor", "dist-web");
const NGINX_CONF = join(REPO_ROOT, "tools", "deploy", "radian-nginx.conf");

interface DeployOptions {
  host: string;
  user: string;
  port: number;
  key?: string;
  domain: string;
  remoteBase: string;
  project: string;
  originCert?: string;
  originKey?: string;
  buildOnly: boolean;
  dryRun: boolean;
  setup: boolean;
  preview: boolean;
  previewPort: number;
  skipBuild: boolean;
}

function parseArgs(argv: string[]): DeployOptions {
  const get = (flag: string): string | undefined => {
    const idx = argv.findIndex((a) => a === flag || a.startsWith(`${flag}=`));
    if (idx < 0) return undefined;
    const eq = argv[idx].indexOf("=");
    return eq >= 0 ? argv[idx].slice(eq + 1) : argv[idx + 1];
  };
  const has = (flag: string) => argv.includes(flag);

  return {
    host: get("--host") ?? process.env.RADIAN_DEPLOY_HOST ?? "",
    user: get("--user") ?? process.env.RADIAN_DEPLOY_USER ?? "root",
    port: Number(get("--port") ?? process.env.RADIAN_DEPLOY_PORT ?? "22"),
    key: get("--key") ?? process.env.RADIAN_DEPLOY_KEY,
    domain: get("--domain") ?? process.env.RADIAN_DOMAIN ?? "radianengine.com",
    remoteBase: get("--remote-dir") ?? process.env.RADIAN_REMOTE_DIR ?? "/var/www/radianengine.com",
    project: get("--project") ?? process.env.RADIAN_DEMO_PROJECT ?? "examples/sandbox",
    originCert: get("--origin-cert") ?? process.env.RADIAN_ORIGIN_CERT,
    originKey: get("--origin-key") ?? process.env.RADIAN_ORIGIN_KEY,
    buildOnly: has("--build-only"),
    dryRun: has("--dry-run"),
    setup: has("--setup"),
    preview: has("--preview"),
    previewPort: Number(get("--preview-port") ?? "4180"),
    skipBuild: has("--skip-build"),
  };
}

function runOrThrow(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env): void {
  const res = spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    env,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (res.status !== 0)
    throw new Error(`${cmd} ${args.join(" ")} exited with code ${res.status ?? 1}`);
}

function buildAndStage(opts: DeployOptions): void {
  console.log("[radian] 1/3 Building Radian website (@radian/site)...");
  runOrThrow("npm", ["run", "build", "-w", "@radian/site"]);

  console.log(`[radian] 2/3 Building hosted WebGPU editor (${opts.project}, base=/editor/)...`);
  runOrThrow("npm", ["run", "build", "-w", "@radian/editor"], {
    ...process.env,
    VAST_PROJECT: opts.project,
    VITE_EDITOR_WEB: "1",
    VITE_EDITOR_BASE: "/editor/",
    VITE_EDITOR_OUT_DIR: "dist-web",
  });

  console.log(`[radian] 3/3 Staging unified release bundle into ${STAGE_DIR}...`);
  rmSync(STAGE_DIR, { recursive: true, force: true });
  mkdirSync(STAGE_DIR, { recursive: true });
  cpSync(SITE_DIST, STAGE_DIR, { recursive: true });
  cpSync(EDITOR_DIST, join(STAGE_DIR, "editor"), { recursive: true });

  console.log("[radian] Staged bundle ready:");
  console.log(`  /         -> ${STAGE_DIR}/index.html`);
  console.log(`  /editor/  -> ${STAGE_DIR}/editor/index.html`);
}

function sshBaseArgs(opts: DeployOptions): string[] {
  const args = [
    "-p", String(opts.port),
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ConnectTimeout=10",
  ];
  if (opts.key)
    args.push("-i", opts.key);
  args.push(`${opts.user}@${opts.host}`);
  return args;
}

function runSshCommand(opts: DeployOptions, remoteScript: string): void {
  const args = [...sshBaseArgs(opts), remoteScript];
  const res = spawnSync("ssh", args, { cwd: REPO_ROOT, stdio: "inherit" });
  if (res.status !== 0)
    throw new Error(`SSH command on ${opts.user}@${opts.host} failed with exit code ${res.status ?? 1}`);
}

function buildHttpOnlyNginxConfig(domain: string, remoteBase: string): string {
  return `# HTTP-only fallback config for ${domain} (Cloudflare Flexible SSL)
# Once /etc/ssl/cloudflare/${domain}.pem and .key are installed, re-run: npm run deploy:radian -- --setup
server {
    listen 80;
    listen [::]:80;
    server_name ${domain} www.${domain};

    root ${remoteBase}/current;
    index index.html;

    server_tokens off;

    access_log /var/log/nginx/${domain}.access.log;
    error_log  /var/log/nginx/${domain}.error.log;

    add_header X-Content-Type-Options "nosniff" always;
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;

    include /etc/nginx/mime.types;
    types {
        application/wasm                      wasm;
        application/json                      scene prefab model mat sound;
        model/gltf-binary                     glb;
    }

    location = /editor { return 301 /editor/; }
    location ^~ /editor/assets/ { try_files $uri =404; add_header Cache-Control "public, max-age=31536000, immutable" always; }
    location ^~ /editor/sandbox/ { try_files $uri =404; add_header Cache-Control "no-cache" always; }
    location ^~ /editor/ { try_files $uri $uri/ /editor/index.html; add_header Cache-Control "no-cache" always; }
    location ^~ /assets/ { try_files $uri =404; add_header Cache-Control "public, max-age=31536000, immutable" always; }
    location ~ /\\.(?!well-known/) { deny all; }
    location / { try_files $uri $uri/ /index.html; add_header Cache-Control "no-cache" always; }

    gzip on;
    gzip_vary on;
    gzip_min_length 512;
    gzip_types text/plain text/css text/javascript application/javascript application/json application/wasm image/svg+xml;
}
`;
}

function setupRemoteServer(opts: DeployOptions): void {
  console.log(`[radian] Provisioning Nginx vhost on ${opts.user}@${opts.host} for ${opts.domain} (preserving existing sites)...`);

  const httpsConf = readFileSync(NGINX_CONF, "utf8")
    .replace(/radianengine\.com/g, opts.domain)
    .replace(/\/var\/www\/radianengine\.com/g, opts.remoteBase);
  const httpsB64 = Buffer.from(httpsConf, "utf8").toString("base64");
  const httpB64 = Buffer.from(buildHttpOnlyNginxConfig(opts.domain, opts.remoteBase), "utf8").toString("base64");

  const certUploadSteps: string[] = [];
  if (opts.originCert && opts.originKey) {
    const certB64 = readFileSync(opts.originCert).toString("base64");
    const keyB64 = readFileSync(opts.originKey).toString("base64");
    certUploadSteps.push(
      "mkdir -p /etc/ssl/cloudflare",
      `echo '${certB64}' | base64 -d > /etc/ssl/cloudflare/${opts.domain}.pem`,
      `echo '${keyB64}' | base64 -d > /etc/ssl/cloudflare/${opts.domain}.key`,
      `chmod 644 /etc/ssl/cloudflare/${opts.domain}.pem && chmod 600 /etc/ssl/cloudflare/${opts.domain}.key`,
    );
  }

  const setupScript = [
    "set -euo pipefail",
    "export DEBIAN_FRONTEND=noninteractive",
    "if ! command -v nginx >/dev/null 2>&1; then apt-get update -y && apt-get install -y nginx; fi",
    `mkdir -p ${opts.remoteBase}/releases`,
    ...certUploadSteps,
    `if [ -f /etc/ssl/cloudflare/${opts.domain}.pem ] && [ -f /etc/ssl/cloudflare/${opts.domain}.key ]; then ` +
      `echo '${httpsB64}' | base64 -d > /etc/nginx/sites-available/${opts.domain}; ` +
      `echo '[radian] Enabled HTTPS (443) + HTTP->HTTPS redirect using Cloudflare Origin Certificate'; ` +
      `else ` +
      `echo '${httpB64}' | base64 -d > /etc/nginx/sites-available/${opts.domain}; ` +
      `echo '[radian] Enabled HTTP (80) vhost (add /etc/ssl/cloudflare/${opts.domain}.{pem,key} and re-run --setup for Full Strict SSL)'; ` +
      `fi`,
    `ln -sfn /etc/nginx/sites-available/${opts.domain} /etc/nginx/sites-enabled/${opts.domain}`,
    "nginx -t",
    "systemctl enable --now nginx",
    "systemctl reload nginx",
  ].join(" && ");

  runSshCommand(opts, setupScript);
}

async function uploadRelease(opts: DeployOptions): Promise<void> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
  const releaseDir = `${opts.remoteBase}/releases/${stamp}`;

  const remoteUnpack = [
    "set -euo pipefail",
    `mkdir -p ${releaseDir}`,
    `tar -xzf - -C ${releaseDir}`,
    `ln -sfn ${releaseDir} ${opts.remoteBase}/current`,
    `ls -1dt ${opts.remoteBase}/releases/* | tail -n +6 | xargs -r rm -rf`,
    "echo '[radian] Verifying local Nginx routes...'",
    `if [ -f /etc/ssl/cloudflare/${opts.domain}.pem ]; then ` +
      `curl -skfI --resolve ${opts.domain}:443:127.0.0.1 https://${opts.domain}/ | head -n 1 && ` +
      `curl -skfI --resolve ${opts.domain}:443:127.0.0.1 https://${opts.domain}/editor/ | head -n 1 && ` +
      `curl -skfI --resolve ${opts.domain}:443:127.0.0.1 https://${opts.domain}/editor/sandbox/project.json | head -n 1; ` +
      `else ` +
      `curl -sfI -H 'Host: ${opts.domain}' http://127.0.0.1/ | head -n 1 && ` +
      `curl -sfI -H 'Host: ${opts.domain}' http://127.0.0.1/editor/ | head -n 1 && ` +
      `curl -sfI -H 'Host: ${opts.domain}' http://127.0.0.1/editor/sandbox/project.json | head -n 1; ` +
      `fi`,
  ].join(" && ");

  console.log(`[radian] Uploading release ${stamp} -> ${opts.user}@${opts.host}:${releaseDir} ...`);

  await new Promise<void>((resolveDone, rejectDone) => {
    const tar = spawn("tar", ["-czf", "-", "-C", STAGE_DIR, "."], { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "inherit"] });
    const ssh = spawn("ssh", [...sshBaseArgs(opts), remoteUnpack], { cwd: REPO_ROOT, stdio: ["pipe", "inherit", "inherit"] });

    tar.stdout.pipe(ssh.stdin);

    let failed = false;
    const fail = (err: Error) => {
      if (failed) return;
      failed = true;
      rejectDone(err);
    };

    tar.on("error", fail);
    ssh.on("error", fail);
    tar.on("close", (code) => {
      if (code !== 0) fail(new Error(`tar exited with code ${code}`));
    });
    ssh.on("close", (code) => {
      if (code !== 0) fail(new Error(`ssh upload exited with code ${code}`));
      else if (!failed) resolveDone();
    });
  });

  console.log(`[radian] Deployed successfully!`);
  console.log(`  Site:   https://${opts.domain}/`);
  console.log(`  Editor: https://${opts.domain}/editor/`);
}

function startLocalPreview(port: number): void {
  const MIME: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".scene": "application/json; charset=utf-8",
    ".prefab": "application/json; charset=utf-8",
    ".model": "application/json; charset=utf-8",
    ".mat": "application/json; charset=utf-8",
    ".wasm": "application/wasm",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".woff2": "font/woff2",
    ".glb": "model/gltf-binary",
  };

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/editor") {
      res.writeHead(301, { Location: "/editor/" });
      res.end();
      return;
    }

    let rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    if (!rel || rel.endsWith("/"))
      rel += "index.html";

    let file = resolve(STAGE_DIR, rel);
    if (!file.startsWith(STAGE_DIR)) {
      res.statusCode = 400;
      res.end("Bad request");
      return;
    }

    if (!existsSync(file) || statSync(file).isDirectory()) {
      file = url.pathname.startsWith("/editor/")
        ? join(STAGE_DIR, "editor", "index.html")
        : join(STAGE_DIR, "index.html");
    }

    res.setHeader("Content-Type", MIME[extname(file).toLowerCase()] ?? "application/octet-stream");
    res.setHeader("Cache-Control", "no-store");
    res.end(readFileSync(file));
  });

  server.listen(port, "127.0.0.1", () => {
    console.log(`[radian] Local staged preview running:`);
    console.log(`  Site:   http://127.0.0.1:${port}/`);
    console.log(`  Editor: http://127.0.0.1:${port}/editor/`);
  });
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  if (!opts.skipBuild)
    buildAndStage(opts);

  if (opts.preview) {
    startLocalPreview(opts.previewPort);
    return;
  }

  if (opts.buildOnly) {
    console.log("[radian] --build-only set; skipping SSH upload.");
    return;
  }

  if (opts.dryRun) {
    console.log("[radian] --dry-run plan:");
    console.log(`  Host:       ${opts.user}@${opts.host}:${opts.port}`);
    console.log(`  Domain:     ${opts.domain}`);
    console.log(`  Remote Dir: ${opts.remoteBase}`);
    console.log(`  Setup:      ${opts.setup ? "yes (configure Nginx vhost safely alongside existing sites)" : "no (pass --setup on first deploy)"}`);
    console.log(`  Origin TLS: ${opts.originCert && opts.originKey ? `${opts.originCert} + ${opts.originKey}` : "auto-detect /etc/ssl/cloudflare/<domain>.{pem,key}"}`);
    console.log(`  Stage Dir:  ${STAGE_DIR}`);
    return;
  }

  if (!opts.host)
    throw new Error("Missing deploy host: pass --host <ip-or-hostname> or set RADIAN_DEPLOY_HOST");

  if (opts.setup)
    setupRemoteServer(opts);

  await uploadRelease(opts);
}

main().catch((err) => {
  console.error(`[radian] Deploy failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
