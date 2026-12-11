import { shellQuote } from "./ssh.ts";
import type { DeployHostSettings } from "./settings.ts";

/**
 * Cloudflare's published IP ranges (https://www.cloudflare.com/ips/, also `GET /client/v4/ips`), used for nginx's
 * real-IP trust when the signaling host is proxied. Deploy fetches the current list when it can and falls back to
 * this copy.
 */
export const CLOUDFLARE_IP_RANGES = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18",
  "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
  "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
];

/** Fetch Cloudflare's current IP ranges, or null when the API does not answer. */
export async function fetchCloudflareRanges(fetchImpl: typeof fetch): Promise<string[] | null> {
  try {
    const response = await fetchImpl("https://api.cloudflare.com/client/v4/ips", { signal: AbortSignal.timeout(8000) });
    const json = (await response.json()) as { result?: { ipv4_cidrs?: string[]; ipv6_cidrs?: string[] } };
    const ranges = [...(json.result?.ipv4_cidrs ?? []), ...(json.result?.ipv6_cidrs ?? [])].filter((r) => /^[0-9a-f.:]+\/\d+$/i.test(r));
    return ranges.length > 10 ? ranges : null;
  } catch {
    return null;
  }
}

/** The proxy directives every location forwarding to the game server shares. */
function proxyBlock(port: number): string[] {
  return [
    `        proxy_pass http://127.0.0.1:${port};`,
    "        proxy_http_version 1.1;",
    '        proxy_set_header Connection "";',
    "        proxy_set_header Host $host;",
    "        # One hop: the game server (--trust-proxy) reads the client address from the last X-Forwarded-For entry.",
    "        proxy_set_header X-Forwarded-For $remote_addr;",
    "        proxy_set_header X-Forwarded-Proto $scheme;",
    "        proxy_connect_timeout 5s;",
    "        proxy_send_timeout 30s;",
    "        proxy_read_timeout 30s;",
  ];
}

/**
 * The nginx site for the signaling host: port 80 redirects (and answers ACME challenges), port 443 terminates TLS and
 * forwards only `GET /status` and `/rtc/*` (the offer and its CORS preflight) to the game server on 127.0.0.1. With
 * Cloudflare in front the client address comes from CF-Connecting-IP, trusted from Cloudflare's ranges only and set
 * in this server block, so other sites on the machine are unaffected. WebRTC media never passes through here: it goes
 * straight to the UDP range at the address in the server's ICE candidates.
 */
export function nginxSite(host: DeployHostSettings, title: string, ranges: readonly string[]): string {
  const cert = host.nginx === "letsencrypt" ? `/etc/letsencrypt/live/${host.signalingHost}/fullchain.pem` : `/etc/ssl/${host.service}/origin.pem`;
  const key = host.nginx === "letsencrypt" ? `/etc/letsencrypt/live/${host.signalingHost}/privkey.pem` : `/etc/ssl/${host.service}/origin.key`;
  const zone = host.service.replace(/[^A-Za-z0-9_]/g, "_");
  const lines = [
    `# Managed by Deploy for ${host.service}: ${title} game server signaling on ${host.signalingHost}.`,
    "# Deploy rewrites this file from Project Settings > Game Server Host (a changed file is backed up to",
    `# /var/backups/${host.service}/config-<version>/ first). Other nginx sites are never touched.`,
    "",
    "# Per-address request limits (an included site file sits in the http context, where the zones must be declared).",
    "# A status poll is cheap but public; an offer costs the game server ICE gathering and a UDP socket. Behind Cloudflare",
    "# the address is the visitor's (real_ip below runs before these). A refused request gets 429.",
    `limit_req_zone $binary_remote_addr zone=${zone}_status:1m rate=2r/s;`,
    `limit_req_zone $binary_remote_addr zone=${zone}_offer:1m rate=20r/m;`,
    "limit_req_status 429;",
    "",
    "server {",
    "    listen 80;",
    "    listen [::]:80;",
    `    server_name ${host.signalingHost};`,
    "",
    "    location /.well-known/acme-challenge/ {",
    `        root /var/www/${host.service}-acme;`,
    "    }",
    "",
    "    location / {",
    "        return 301 https://$host$request_uri;",
    "    }",
    "}",
    "",
    "server {",
    "    listen 443 ssl;",
    "    listen [::]:443 ssl;",
    `    server_name ${host.signalingHost};`,
    "",
    `    ssl_certificate ${cert};`,
    `    ssl_certificate_key ${key};`,
    "    ssl_protocols TLSv1.2 TLSv1.3;",
    "",
  ];
  if (host.nginx === "cloudflare-origin") {
    lines.push("    # Proxied by Cloudflare: the visitor's address is CF-Connecting-IP, believed only from Cloudflare's ranges.");
    for (const range of ranges)
      lines.push(`    set_real_ip_from ${range};`);

    lines.push("    real_ip_header CF-Connecting-IP;", "");
  }

  lines.push(
    "    # An offer is a few kB of SDP and a sign-in token.",
    "    client_max_body_size 64k;",
    "    client_body_timeout 10s;",
    "",
    "    location = /status {",
    `        limit_req zone=${zone}_status burst=10 nodelay;`,
    ...proxyBlock(host.gamePort),
    "    }",
    "",
    "    location = /profile {",
    `        limit_req zone=${zone}_status burst=10 nodelay;`,
    ...proxyBlock(host.gamePort),
    "    }",
    "",
    "    location /queue/ {",
    `        limit_req zone=${zone}_status burst=10 nodelay;`,
    ...proxyBlock(host.gamePort),
    "    }",
    "",
    "    # One offer per connection attempt: a reconnecting client retries every couple of seconds, a LAN of players behind",
    "    # one address joins within the burst, and anything hammering the offer endpoint waits.",
    "    location = /rtc/offer {",
    `        limit_req zone=${zone}_offer burst=20 nodelay;`,
    ...proxyBlock(host.gamePort),
    "    }",
    "",
    "    location /rtc/ {",
    ...proxyBlock(host.gamePort),
    "    }",
    "",
    "    location / {",
    "        return 404;",
    "    }",
    "}",
    "",
  );
  return lines.join("\n");
}

/** The port-80-only site used once, to answer certbot's first HTTP-01 challenge before a certificate exists. */
export function nginxAcmeSite(host: DeployHostSettings): string {
  return [
    `# Managed by Deploy for ${host.service}: temporary site while certbot gets the first certificate for ${host.signalingHost}.`,
    "server {",
    "    listen 80;",
    "    listen [::]:80;",
    `    server_name ${host.signalingHost};`,
    "    location /.well-known/acme-challenge/ {",
    `        root /var/www/${host.service}-acme;`,
    "    }",
    "    location / {",
    "        return 404;",
    "    }",
    "}",
    "",
  ].join("\n");
}

/**
 * The Node release host setup installs when the machine has none (or an older major): the official linux tarball from
 * nodejs.org, checked against these SHA-256 sums (from https://nodejs.org/dist/v24.23.0/SHASUMS256.txt) before it is
 * unpacked. Update all three together.
 */
export const PINNED_NODE = {
  version: "24.23.0",
  sha256: {
    x64: "2fc22187ff0f84142061112bb34fa8e1f5161172f0735b8aa98ba45917fa2369",
    arm64: "2887a787e600588c0bac69748f8544b5627aff1e6957634225e6f59940297d7b",
  },
} as const;

/** `deploy.conf`: the helper's settings as shell assignments. Never holds a secret. */
export function deployConf(host: DeployHostSettings, values: { version: string; archive: string; countdownLine: string; nodeMajor: number }): string {
  const entries: Record<string, string | number> = {
    SERVICE: host.service,
    RELEASE_ROOT: host.releaseRoot,
    DATA_DIR: host.dataDir,
    VERSION: values.version,
    ARCHIVE: values.archive,
    GAME_PORT: host.gamePort,
    UDP_RANGE: host.udpPortRange.includes("-") ? host.udpPortRange : `${host.udpPortRange}-${host.udpPortRange}`,
    SIGNALING_HOST: host.signalingHost,
    NGINX_MODE: host.nginx,
    LE_EMAIL: host.letsEncryptEmail,
    KEEP_RELEASES: host.keepReleases,
    KEEP_BACKUPS: host.keepBackups,
    COUNTDOWN_LINE: values.countdownLine,
    COUNTDOWN_SECONDS: values.countdownLine ? host.countdownSeconds : 0,
    NODE_MAJOR: values.nodeMajor,
    NODE_VERSION: PINNED_NODE.version,
    NODE_SHA256_X64: PINNED_NODE.sha256.x64,
    NODE_SHA256_ARM64: PINNED_NODE.sha256.arm64,
    DEPLOY_USER: host.deployUser,
  };
  return `${Object.entries(entries).map(([key, value]) => `${key}=${shellQuote(String(value))}`).join("\n")}\n`;
}

/**
 * The published unit with the configured folders: `/opt/<service>` becomes the release root, and a data folder
 * outside /var/lib/<service> replaces StateDirectory with ReadWritePaths.
 */
export function adaptUnit(unit: string, host: DeployHostSettings): string {
  let text = unit.replaceAll(`/opt/${host.service}`, host.releaseRoot);
  if (host.dataDir !== `/var/lib/${host.service}`) {
    text = text.replace(`Environment=VAST_DATA=/var/lib/${host.service}`, `Environment=VAST_DATA=${host.dataDir}`);
    text = text.replace(/^StateDirectory=.*$/m, `ReadWritePaths=${host.dataDir}`).replace(/^StateDirectoryMode=.*\n/m, "");
  }

  return text;
}

/** The console line for the countdown, or "" when none is configured. */
export function countdownLine(host: DeployHostSettings): string {
  const line = host.countdownCommand.replaceAll("{seconds}", String(Math.max(0, Math.round(host.countdownSeconds))));
  return /[\r\n]/.test(line) ? "" : line;
}
