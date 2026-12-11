import { CloudflareError, type CloudflareClient } from "./cloudflare-api.ts";

/** Logs one line. */
type Log = (line: string) => void;

/** One line of Check Setup or Test Token: green (true), red (false) or a note (null), with the exact fix when red. */
export interface SetupCheck {
  /** Passed, failed, or informational. */
  ok: boolean | null;
  /** What was checked. */
  label: string;
  /** What was found, and the fix when it failed. */
  detail: string;
}

/** A zone the token can see. */
export interface ZoneInfo {
  /** Zone id. */
  id: string;
  /** Zone name (the registered domain). */
  name: string;
  /** The account that owns the zone, when Cloudflare says. */
  account?: { id: string; name: string };
}

/** One permission of the single API token Deploy needs, as the dashboard's Create Token page names it. */
export interface TokenPermission {
  /** Account or Zone. */
  scope: "Account" | "Zone";
  /** Permission group. */
  name: string;
  /** Level. */
  level: "Read" | "Write" | "Purge";
  /** The permission's row in Cloudflare's token permission picker, e.g. "DNS". */
  picker: string;
  /** The boxes to tick on that row, e.g. "Read and Edit". */
  ticks: string;
  /** What Deploy does with it. */
  why: string;
  /** Which target needs it. */
  target: "workers" | "pages" | "both" | "desktop";
}

/** The token's permissions (docs/deploy-cloudflare.md lists the same). Zone permissions are for the domain's zone. */
export const TOKEN_PERMISSIONS: readonly TokenPermission[] = [
  { scope: "Account", name: "Workers Scripts", level: "Write", picker: "Workers Scripts", ticks: "Edit", why: "upload and deploy Worker versions, create the Worker, attach the Custom Domain", target: "workers" },
  { scope: "Account", name: "Workers R2 Storage", level: "Write", picker: "Workers R2 Storage", ticks: "Edit", why: "Desktop App only: create the R2 bucket, attach its Custom Domain and upload the desktop installer", target: "desktop" },
  { scope: "Account", name: "Account Settings", level: "Read", picker: "Account Settings", ticks: "Read", why: "optional: list the account; without it the account is found from the zone", target: "both" },
  { scope: "Zone", name: "Zone", level: "Read", picker: "Zone", ticks: "Read", why: "find the zone of the Custom Domain and the game server host by name", target: "both" },
  { scope: "Zone", name: "DNS", level: "Write", picker: "DNS", ticks: "Read and Edit", why: "create or update the game server's A and AAAA records (DNS only)", target: "both" },
  { scope: "Zone", name: "Config Rules", level: "Write", picker: "Config Rules", ticks: "Edit", why: "Configuration Rules: turn Rocket Loader and Email Obfuscation off for the client's host", target: "both" },
  { scope: "Zone", name: "Response Compression", level: "Write", picker: "Response Compression", ticks: "Edit", why: "Brotli for the client's meshes (model/gltf-binary)", target: "both" },
  { scope: "Account", name: "Cloudflare Pages", level: "Write", picker: "Cloudflare Pages", ticks: "Edit", why: "Pages target only: upload and deploy", target: "pages" },
  { scope: "Zone", name: "Cache Purge", level: "Purge", picker: "Cache Purge", ticks: "Purge", why: "Pages target only: purge the changed page URLs", target: "pages" },
];

/**
 * A permission as Cloudflare's token permission picker shows it: the row and its tick boxes, and whether it belongs
 * in a policy for the zone or the account (`DNS: Read and Edit (zone)`). Zone rows such as DNS only appear in a policy
 * scoped to a zone, not in an "Entire Account" policy, which lists account-level products instead (Account DNS
 * Settings, DNS Firewall, DNS View).
 */
export function permissionName(p: TokenPermission): string {
  return `${p.picker}: ${p.ticks} (${p.scope.toLowerCase()})`;
}

/** How to add a permission to the token, in the picker's own terms. */
export function permissionHowTo(p: TokenPermission): string {
  return p.scope === "Zone"
    ? `in a permission policy scoped to your zone (choose the zone, not "Entire Account"), tick ${p.ticks} on "${p.picker}"`
    : `in a permission policy for the account, tick ${p.ticks} on "${p.picker}"`;
}

/** Whether a probe's answer means the token lacks the permission. */
export function denied(answer: { status: number; codes: number[] }): boolean {
  return answer.status === 401 || answer.status === 403 || answer.codes.includes(10000) || answer.codes.includes(9109);
}

/**
 * The account to use: the configured Account ID, else the one account the token can list (Account Settings Read),
 * else the account that owns the zone of one of `hosts` (Zone Read is enough, so a token with only zone permissions
 * works). Several accounts need the Account ID.
 */
export async function resolveAccount(client: CloudflareClient, configured: string, hosts: string[] = []): Promise<{ id: string; name: string }> {
  if (configured)
    return { id: configured, name: configured };

  const accounts = await client.accounts().catch((error) => {
    if (error instanceof CloudflareError && denied(error))
      return [] as Array<{ id: string; name: string }>;

    throw error;
  });
  if (accounts.length === 1)
    return accounts[0];

  if (accounts.length === 0) {
    for (const host of hosts.filter(Boolean)) {
      const zone = await findZone(client, host).catch(() => null);
      if (zone?.account)
        return zone.account;
    }

    throw new Error("Deploy can't tell which Cloudflare account to use: give the token Zone: Read in a policy for your zone (the account is found from it), or set Project Settings > Cloudflare > Account ID (Advanced)");
  }

  throw new Error(`The API token reaches ${accounts.length} accounts (${accounts.map((a) => a.name).join(", ")}): set Project Settings > Cloudflare > Account ID (Advanced) to the one that owns the Worker`);
}

/** Names that could be the zone of a host, most specific first: play.vastmmo.com, vastmmo.com. */
export function zoneCandidates(hostname: string): string[] {
  const labels = hostname.toLowerCase().replace(/\.$/, "").split(".");
  const out: string[] = [];
  for (let i = 0; i <= labels.length - 2; i++)
    out.push(labels.slice(i).join("."));

  return out;
}

/** The zone a host name belongs to, if the token can see it. */
export async function findZone(client: CloudflareClient, hostname: string): Promise<ZoneInfo | null> {
  for (const name of zoneCandidates(hostname)) {
    const zone = (await client.zonesNamed(name)).find((z) => z.name === name);
    if (zone)
      return { id: zone.id, name: zone.name, ...(zone.account?.id ? { account: { id: zone.account.id, name: zone.account.name || zone.account.id } } : {}) };
  }

  return null;
}

/** Where a Custom Domain stands: attached to this Worker, free, or attached to another Worker. */
export type DomainState = { state: "attached" } | { state: "missing" } | { state: "conflict"; service: string };

/** Whether `hostname` is a Custom Domain of `worker`, of another Worker, or of none. */
export async function customDomainState(client: CloudflareClient, hostname: string, worker: string): Promise<DomainState> {
  const domain = (await client.workerDomains(hostname)).find((d) => d.hostname.toLowerCase() === hostname.toLowerCase());
  if (!domain)
    return { state: "missing" };

  return domain.service === worker ? { state: "attached" } : { state: "conflict", service: domain.service };
}

/**
 * Make `hostname` a Custom Domain of the Worker: nothing when it already is, a clear stop when another Worker has it.
 * Cloudflare creates the DNS record and the certificate itself, so no DNS record is written here.
 */
export async function ensureCustomDomain(client: CloudflareClient, worker: string, hostname: string, zone: ZoneInfo, log: Log): Promise<void> {
  const state = await customDomainState(client, hostname, worker);
  if (state.state === "attached") {
    log(`  ok     Custom Domain ${hostname} is attached to the Worker ${worker}`);
    return;
  }

  if (state.state === "conflict")
    throw new Error(`${hostname} is already a Custom Domain of the Worker "${state.service}", not "${worker}". Remove it there first (Workers & Pages > ${state.service} > Settings > Domains & Routes), or change Project Settings > Cloudflare > Custom Domain`);

  log(`  create Custom Domain ${hostname} on the Worker ${worker} (zone ${zone.name}); Cloudflare adds its DNS record and certificate`);
  await client.attachWorkerDomain(hostname, worker, zone.id);
}

/** The comment Deploy puts on records it manages. */
const MANAGED = "Managed by Deploy (game server signaling)";

/**
 * Point the game server's host name at the machine: an A record for its IPv4 address and an AAAA record for its IPv6
 * address, DNS only (grey cloud: WebRTC and signaling go straight to the machine). Existing records are updated in place;
 * a CNAME on the name stops it.
 */
export async function ensureDnsRecords(client: CloudflareClient, zone: ZoneInfo, host: string, ips: { ipv4: string | null; ipv6: string | null }, log: Log, proxied = false): Promise<void> {
  const cname = await client.dnsRecords(zone.id, host, "CNAME");
  if (cname.length > 0)
    throw new Error(`${host} has a CNAME record (to ${cname[0].content}); delete it in DNS > Records so Deploy can point ${host} at the game server`);

  for (const [type, ip] of [["A", ips.ipv4], ["AAAA", ips.ipv6]] as const) {
    if (!ip)
      continue;

    const records = await client.dnsRecords(zone.id, host, type);
    const record = records[0];
    if (record && record.content === ip && !!record.proxied === proxied) {
      log(`  ok     DNS ${type} ${host} -> ${ip} (${proxied ? "proxied" : "DNS only"})`);
      continue;
    }

    if (record) {
      log(`  update DNS ${type} ${host}: ${record.content}${record.proxied ? " (proxied)" : ""} -> ${ip} (${proxied ? "proxied" : "DNS only"})`);
      await client.updateDnsRecord(zone.id, record.id, { content: ip, proxied, ttl: 1, comment: MANAGED });
    } else {
      log(`  create DNS ${type} ${host} -> ${ip} (${proxied ? "proxied" : "DNS only"})`);
      await client.createDnsRecord(zone.id, { type, name: host, content: ip, proxied, ttl: 1, comment: MANAGED });
    }
  }
}

/** A rule reference for a host: lowercase letters, digits and underscores. */
function ruleRef(host: string, what: string): string {
  return `deploy_${host.toLowerCase().replace(/[^a-z0-9]+/g, "_")}_${what}`;
}

/** The zone rules the client's host gets, by phase. */
export function clientZoneRules(host: string): Array<{ phase: string; rule: Record<string, unknown> }> {
  return [
    {
      phase: "http_config_settings",
      rule: { ref: ruleRef(host, "client_config"), description: `Managed by Deploy: ${host} game client (Rocket Loader and Email Obfuscation off)`, expression: `(http.host eq "${host}")`, action: "set_config", action_parameters: { rocket_loader: false, email_obfuscation: false }, enabled: true },
    },
    {
      phase: "http_response_compression",
      rule: { ref: ruleRef(host, "client_meshes"), description: `Managed by Deploy: Brotli for ${host} meshes (model/gltf-binary)`, expression: `(http.host eq "${host}" and http.response.content_type.media_type eq "model/gltf-binary")`, action: "compress_response", action_parameters: { algorithms: [{ name: "brotli" }, { name: "gzip" }, { name: "auto" }] }, enabled: true },
    },
  ];
}

/** The fields of a rule Deploy compares and sends back (read-only fields like version and last_updated dropped). */
function ruleBody(rule: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ["id", "ref", "description", "expression", "action", "action_parameters", "enabled", "logging"])
    if (rule[key] !== undefined)
      out[key] = rule[key];

  return out;
}

/** Whether two rules do the same (ignoring ids). */
function sameRule(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const pick = (r: Record<string, unknown>) => JSON.stringify([r.expression, r.action, r.action_parameters, r.enabled !== false, r.description]);
  return pick(a) === pick(b);
}

/** The token permission each zone rule phase needs, by picker name. */
const PHASE_PERMISSION: Record<string, string> = {
  http_config_settings: "Config Rules: Edit (zone)",
  http_response_compression: "Response Compression: Edit (zone)",
};

/** Whether an API error means the token lacks the permission (as {@link denied} reads a probe). */
function permissionError(error: unknown): boolean {
  return error instanceof CloudflareError && denied(error);
}

/**
 * Add or update Deploy's rules for the client's host in the zone's Configuration and Compression rulesets, keeping
 * every other rule as it is. Idempotent: unchanged rules are not sent. Both are optimisations, so a token without
 * the permission skips the rule with a note instead of stopping the deploy.
 */
export async function ensureZoneRules(client: CloudflareClient, zone: ZoneInfo, host: string, log: Log): Promise<void> {
  for (const { phase, rule } of clientZoneRules(host)) {
    try {
      await ensurePhaseRule(client, zone, host, phase, rule, log);
    } catch (error) {
      if (!permissionError(error))
        throw error;

      log(`  skip   ${phase} rule for ${host}: the token lacks ${PHASE_PERMISSION[phase]} (optional: ${String(rule.description).replace(/^Managed by Deploy: /, "")})`);
    }
  }
}

/** Add or update one of Deploy's rules in a zone phase. */
async function ensurePhaseRule(client: CloudflareClient, zone: ZoneInfo, host: string, phase: string, rule: Record<string, unknown>, log: Log): Promise<void> {
  const existing = (await client.phaseRules(zone.id, phase)) ?? [];
  const index = existing.findIndex((r) => r.ref === rule.ref);
  if (index >= 0 && sameRule(existing[index], rule)) {
    log(`  ok     ${phase} rule for ${host}`);
    return;
  }

  const rules = existing.map(ruleBody);
  if (index >= 0)
    rules[index] = { ...rule, id: existing[index].id };
  else
    rules.push(rule);

  log(`  ${index >= 0 ? "update" : "create"} ${phase} rule for ${host}: ${String(rule.description)}`);
  await client.putPhaseRules(zone.id, phase, rules);
}

/** The registrable part of a host, approximated as its last two labels (enough for same-site checks of .com hosts). */
function siteOfHost(host: string): string {
  return host.toLowerCase().split(".").slice(-2).join(".");
}

/**
 * What vast-backend's environment must hold for a client at `site` signing in through `issuer` (never changed by Deploy):
 * the client's origin in GAME_CLIENT_ORIGINS, and SameSite=Lax when the client is on a subdomain of the backend's
 * site (same-site), None otherwise.
 */
export function backendRequirements(site: string, issuer: string): { origins: string; sameSite: "lax" | "none"; sameSiteReason: string } {
  const clientHost = /^https?:\/\/([^/:]+)/.exec(site)?.[1] ?? "";
  const issuerHost = /^https?:\/\/([^/:]+)/.exec(issuer)?.[1] ?? "";
  const workersDev = clientHost.endsWith(".workers.dev") || clientHost.endsWith(".pages.dev");
  const same = !!clientHost && !!issuerHost && !workersDev && siteOfHost(clientHost) === siteOfHost(issuerHost);
  return {
    origins: site,
    sameSite: same ? "lax" : "none",
    sameSiteReason: same ? `${clientHost} is same-site with ${issuerHost}, so the default Lax session cookie is sent` : `${clientHost || "the client"} is another site than ${issuerHost || "the backend"}: only SameSite=None cookies are sent, and browsers that block third-party cookies still drop them`,
  };
}

/** What Check Setup needs to know about the Cloudflare side. */
export interface CloudflareCheckOptions {
  /** Configured Account ID ("" to discover). */
  accountId: string;
  /** Workers or Pages. */
  target: "workers" | "pages";
  /** Worker name. */
  workerName: string;
  /** Pages project. */
  pagesProject: string;
  /** Custom Domain ("" for none). */
  customDomain: string;
  /** The game server's signaling host ("" for none). */
  signalingHost: string;
  /** Optional desktop R2 download domain ("" when desktop R2 publishing is not configured). */
  desktopDomain?: string;
  /** Optional desktop R2 bucket name. */
  desktopBucket?: string;
}

/**
 * Read-only checks of the token and the Cloudflare account: each permission Deploy uses (write permissions are probed
 * with requests Cloudflare rejects as invalid when allowed, so nothing is created), the zones, and the Custom Domain.
 */
export async function checkCloudflare(client: CloudflareClient, options: CloudflareCheckOptions): Promise<SetupCheck[]> {
  const checks: SetupCheck[] = [];
  const need = (p: TokenPermission) => p.target === "both" || p.target === options.target;
  const perm = (name: string) => TOKEN_PERMISSIONS.find((p) => p.name === name)!;
  const optional = (p: TokenPermission, ok: boolean) => checks.push({ ok: ok ? true : null, label: `Token: ${permissionName(p)}`, detail: ok ? p.why : `optional, not granted: Deploy skips this rule (${p.why}). To have it set, edit the token and, ${permissionHowTo(p)}` });
  const add = (p: TokenPermission, ok: boolean, detail = "") => checks.push({ ok, label: `Token: ${permissionName(p)}`, detail: ok ? detail || p.why : `Missing. Edit the token and, ${permissionHowTo(p)}: ${p.why}` });

  try {
    const status = await client.verifyToken();
    checks.push({ ok: status === "active", label: "Token is valid", detail: status === "active" ? "active" : `status ${status}: create a new token` });
    if (status !== "active")
      return checks;
  } catch (error) {
    checks.push({ ok: false, label: "Token is valid", detail: `${error instanceof Error ? error.message : String(error)}. Paste the token's secret value Cloudflare showed when you created it (not its ID, and not the Global API Key), from My Profile > API Tokens or Manage Account > Account API Tokens` });
    return checks;
  }

  let accountId = options.accountId;
  const accounts = await client.probe("GET", "/accounts?per_page=50");
  const list = Array.isArray(accounts.result) ? (accounts.result as Array<{ id: string; name: string }>) : [];
  if (!accountId) {
    if (list.length === 1) {
      accountId = list[0].id;
      add(perm("Account Settings"), true, `account ${list[0].name}`);
    } else if (list.length > 1) {
      checks.push({ ok: false, label: "Account", detail: `the token reaches ${list.length} accounts (${list.map((a) => a.name).join(", ")}): set Account ID under Advanced` });
      return checks;
    } else {
      // A token with only zone permissions: the account is the owner of the Custom Domain's or game host's zone.
      let owner: { id: string; name: string } | null = null;
      for (const host of [options.customDomain, options.signalingHost].filter(Boolean)) {
        owner = (await findZone(client, host).catch(() => null))?.account ?? null;
        if (owner)
          break;
      }
      if (!owner) {
        checks.push({ ok: false, label: "Account", detail: "can't tell which account to use: give the token Zone: Read in a policy for your zone (the account is found from it), or set Account ID under Advanced" });
        return checks;
      }

      accountId = owner.id;
      checks.push({ ok: true, label: "Account", detail: `${owner.name}, found from its zone (Account Settings: Read is not needed)` });
    }
  }

  client.setAccount(accountId);
  if (options.target === "workers") {
    const scripts = await client.probe("GET", `/accounts/${accountId}/workers/scripts`);
    const write = await client.probe("PUT", `/accounts/${accountId}/workers/domains`, {});
    add(perm("Workers Scripts"), !denied(scripts) && !denied(write));
    if (!denied(scripts)) {
      const names = Array.isArray(scripts.result) ? (scripts.result as Array<{ id: string }>).map((s) => s.id) : [];
      checks.push({ ok: null, label: `Worker ${options.workerName}`, detail: names.includes(options.workerName) ? "exists; Deploy uploads new versions to it" : "does not exist yet; the first publish creates it" });
    }
  } else {
    const project = await client.probe("GET", `/accounts/${accountId}/pages/projects/${encodeURIComponent(options.pagesProject)}`);
    add(perm("Cloudflare Pages"), !denied(project), project.status === 404 ? `the project ${options.pagesProject} does not exist: create it (Workers & Pages > Create > Pages > Upload assets)` : "");
  }

  const zonesProbe = await client.probe("GET", "/zones?per_page=1");
  if (need(perm("Zone")) && (options.customDomain || options.signalingHost))
    add(perm("Zone"), !denied(zonesProbe));

  const zones = new Map<string, ZoneInfo | null>();
  for (const host of [options.customDomain, options.signalingHost].filter(Boolean)) {
    const zone = denied(zonesProbe) ? null : await findZone(client, host);
    zones.set(host, zone);
    checks.push({ ok: !!zone, label: `Zone of ${host}`, detail: zone ? zone.name : `no zone for ${host} in the token's zone resources: add the domain to Cloudflare in this account and include it under the token's Zone Resources` });
  }

  const zoneIds = [...new Set([...zones.values()].filter((z): z is ZoneInfo => !!z).map((z) => z.id))];
  if (zoneIds.length > 0) {
    const zoneId = zones.get(options.signalingHost)?.id ?? zoneIds[0];
    if (options.signalingHost && zones.get(options.signalingHost)) {
      const read = await client.probe("GET", `/zones/${zoneId}/dns_records?per_page=1`);
      const write = await client.probe("POST", `/zones/${zoneId}/dns_records`, {});
      const missing = [...(denied(read) ? ["Read"] : []), ...(denied(write) ? ["Edit"] : [])];
      if (missing.length === 0)
        add(perm("DNS"), true);
      else
        checks.push({ ok: false, label: `Token: ${permissionName(perm("DNS"))}`, detail: `Missing ${missing.join(" and ")} on "DNS": edit the token and, ${permissionHowTo(perm("DNS"))}. The DNS rows of an "Entire Account" policy (Account DNS Settings, DNS Firewall, DNS View) are other products. Or set the A record ${options.signalingHost} -> the server's IPv4 yourself in DNS > Records with the proxy off (DNS only); Deploy then accepts it` });
    }

    const clientZone = options.customDomain ? zones.get(options.customDomain) : null;
    if (clientZone) {
      const config = await client.probe("PUT", `/zones/${clientZone.id}/rulesets/phases/http_config_settings/entrypoint`, { rules: "permission-check" });
      optional(perm("Config Rules"), !denied(config));
      const compression = await client.probe("PUT", `/zones/${clientZone.id}/rulesets/phases/http_response_compression/entrypoint`, { rules: "permission-check" });
      optional(perm("Response Compression"), !denied(compression));
    }
  }

  if (options.target === "workers" && options.customDomain && zones.get(options.customDomain) && !denied(await client.probe("GET", `/accounts/${accountId}/workers/domains?per_page=1`))) {
    const state = await customDomainState(client, options.customDomain, options.workerName);
    checks.push(state.state === "conflict"
      ? { ok: false, label: `Custom Domain ${options.customDomain}`, detail: `attached to the Worker "${state.service}": remove it there (Workers & Pages > ${state.service} > Settings > Domains & Routes) or change Custom Domain` }
      : { ok: true, label: `Custom Domain ${options.customDomain}`, detail: state.state === "attached" ? `attached to ${options.workerName}` : `not attached yet; Deploy attaches it to ${options.workerName}` });
  }

  if (options.desktopDomain) {
    const r2Read = await client.probe("GET", `/accounts/${accountId}/r2/buckets`);
    const r2Write = await client.probe("POST", `/accounts/${accountId}/r2/buckets`, {});
    add(perm("Workers R2 Storage"), !denied(r2Read) && !denied(r2Write));
    const desktopZone = denied(zonesProbe) ? null : await findZone(client, options.desktopDomain);
    checks.push({
      ok: !!desktopZone,
      label: `Zone of ${options.desktopDomain}`,
      detail: desktopZone ? desktopZone.name : `no zone for ${options.desktopDomain} in the token's zone resources: include its domain under Zone Resources`,
    });
    if (!denied(r2Read) && options.desktopBucket) {
      const bucket = await client.r2Bucket(options.desktopBucket).catch(() => null);
      checks.push({
        ok: null,
        label: `R2 Bucket ${options.desktopBucket}`,
        detail: bucket ? "exists; Deploy uploads the desktop installer to it" : "does not exist yet; the first desktop publish creates it",
      });
    }
  }

  return checks;
}

/** The Cloudflare steps Deploy automates, for the dry run and the confirmation. */
export function cloudflareSetupSteps(options: { accountId: string; target: "workers" | "pages"; workerName: string; customDomain: string; signalingHost: string; proxied: boolean }): string[] {
  const steps = [options.accountId ? `Use account ${options.accountId}` : "Find the account from the token (Account ID only when it reaches several)"];
  if (options.customDomain) {
    steps.push(`Find the zone of ${options.customDomain} by name`);
    if (options.target === "workers")
      steps.push(`Attach ${options.customDomain} to the Worker ${options.workerName || "<Worker Name>"} as a Custom Domain if it is not (stop if another Worker has it); Cloudflare adds its DNS record and certificate`);

    steps.push(`Zone rules for ${options.customDomain}: Rocket Loader and Email Obfuscation off (Configuration Rule), Brotli for model/gltf-binary (Compression Rule); other rules are kept`);
  }

  if (options.signalingHost)
    steps.push(`Point ${options.signalingHost} at the game server: A (and AAAA with IPv6) records to the address the host reports, ${options.proxied ? "proxied" : "DNS only"}; created or updated in place`);

  return steps;
}
