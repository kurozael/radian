import type { ProjectPaths } from "../paths.ts";
import { settingsStore } from "../settings/publish.ts";
import { resolve4 } from "node:dns/promises";
import { CloudflareError, type CloudflareClient } from "./cloudflare-api.ts";
import { backendRequirements, customDomainState, denied, ensureCustomDomain, ensureDnsRecords, ensureZoneRules, findZone, resolveAccount, type SetupCheck, type ZoneInfo } from "./cloudflare-setup.ts";
import type { DeploySettingsValues } from "./settings.ts";

/** Logs one line. */
type Log = (line: string) => void;

/** What Deploy found on Cloudflare before it changes anything. */
export interface CloudflareContext {
  /** The account in use. */
  account: { id: string; name: string };
  /** Zone of the Custom Domain, or null when there is none or the token's account does not own it. */
  clientZone: ZoneInfo | null;
  /** Zone of the game server's host name, or null. */
  gameZone: ZoneInfo | null;
  /** Zone of the desktop R2 download domain, or null when unset or not in this account. */
  desktopZone: ZoneInfo | null;
}

/**
 * Find the account (from the token unless the Account ID is set) and the zones of the Custom Domain and the game
 * server's host name. Reads only. A Custom Domain whose zone is not in the account cannot be attached: the live check
 * then uses workers.dev and the log says how to attach the domain by hand.
 */
export async function discoverCloudflare(client: CloudflareClient, settings: DeploySettingsValues, log: Log): Promise<CloudflareContext> {
  const account = await resolveAccount(client, settings.cloudflare.accountId, [settings.cloudflare.customDomain, settings.host.signalingHost, settings.cloudflare.desktopDomain]);
  client.setAccount(account.id);
  log(`  Account: ${account.name === account.id ? account.id : `${account.name} (found from the token)`}`);
  const { customDomain, desktopDomain } = settings.cloudflare;
  const clientZone = customDomain ? await findZone(client, customDomain) : null;
  if (customDomain && !clientZone) {
    log(`  Warning: no zone for ${customDomain} in this account: Deploy cannot attach it, so the site is checked on workers.dev. Add the domain's zone to this Cloudflare account (or attach ${customDomain} to the Worker by hand under Settings > Domains & Routes)`);
    if (settings.cloudflare.target === "workers" && settings.cloudflare.siteUrl === `https://${customDomain}`)
      settings.cloudflare.siteUrl = "";
  }

  if (clientZone && settings.cloudflare.target === "pages" && !settings.cloudflare.zoneId)
    settings.cloudflare.zoneId = clientZone.id;

  const signaling = settings.host.signalingHost;
  const gameZone = signaling ? (clientZone && (signaling === clientZone.name || signaling.endsWith(`.${clientZone.name}`)) ? clientZone : await findZone(client, signaling)) : null;
  const desktopZone = desktopDomain
    ? (clientZone && (desktopDomain === clientZone.name || desktopDomain.endsWith(`.${clientZone.name}`)) ? clientZone : await findZone(client, desktopDomain))
    : null;
  if (clientZone) {
    log(`  Zone of ${customDomain}: ${clientZone.name}`);
    if (settings.cloudflare.target === "workers") {
      const state = await customDomainState(client, customDomain, settings.cloudflare.workerName);
      if (state.state === "conflict")
        throw new Error(`${customDomain} is already a Custom Domain of the Worker "${state.service}", not "${settings.cloudflare.workerName}". Remove it there first (Workers & Pages > ${state.service} > Settings > Domains & Routes), or change Project Settings > Cloudflare > Custom Domain`);

      log(`  Custom Domain ${customDomain}: ${state.state === "attached" ? `attached to ${settings.cloudflare.workerName}` : "not attached yet (attached after the upload)"}`);
    }
  }

  if (signaling)
    log(gameZone ? `  Zone of ${signaling}: ${gameZone.name}` : `  No zone for ${signaling} in this account: point its A/AAAA records at the game server yourself`);

  if (desktopDomain)
    log(desktopZone ? `  Zone of ${desktopDomain}: ${desktopZone.name}` : `  No zone for ${desktopDomain} in this account: add its domain to Cloudflare to attach the R2 custom domain`);

  return { account, clientZone, gameZone, desktopZone };
}

/**
 * Attach the Custom Domain to the Worker (after the Worker exists) and set the client host's zone rules. Idempotent;
 * stops with a clear message when another Worker holds the domain.
 */
export async function applyClientDomain(client: CloudflareClient, settings: DeploySettingsValues, context: CloudflareContext, log: Log): Promise<void> {
  const { customDomain, target, workerName } = settings.cloudflare;
  if (!customDomain || !context.clientZone)
    return;

  if (target === "workers")
    await ensureCustomDomain(client, workerName, customDomain, context.clientZone, log);

  await ensureZoneRules(client, context.clientZone, customDomain, log);
}

/**
 * Point the game server's host name at the machine's addresses (DNS only unless signaling is proxied). A token without
 * DNS (Read and Edit, in a policy for the zone) can't do it: then a record set by hand that already resolves to the machine is accepted, and
 * anything else stops with what to set.
 */
export async function applyGameDns(client: CloudflareClient, settings: DeploySettingsValues, context: CloudflareContext, facts: Record<string, string>, log: Log, resolve: (host: string) => Promise<string[]> = resolve4): Promise<void> {
  const host = settings.host.signalingHost;
  if (!host || !context.gameZone)
    return;

  const usable = (ip: string | undefined) => (ip && ip !== "none" ? ip : null);
  const ipv4 = settings.host.publicIp && !settings.host.publicIp.includes(":") ? settings.host.publicIp : usable(facts.PUBLIC_IPV4);
  const ipv6 = usable(facts.PUBLIC_IPV6);
  if (!ipv4 && !ipv6)
    throw new Error(`The host reported no public address for ${host}: set Dedicated Server > Public IP`);

  const proxied = settings.host.nginx === "cloudflare-origin";
  try {
    await ensureDnsRecords(client, context.gameZone, host, { ipv4, ipv6 }, log, proxied);
  } catch (error) {
    if (!(error instanceof CloudflareError && denied(error)))
      throw error;

    const current = await resolve(host).catch(() => [] as string[]);
    if (!proxied && ipv4 && current.includes(ipv4)) {
      log(`  ok     DNS A ${host} -> ${ipv4} (set by hand; the token lacks DNS: Read and Edit for the zone)`);
      return;
    }

    throw new Error(`The token can't edit DNS, and ${host} resolves to ${current.join(", ") || "nothing"}. Either edit the token and, in a permission policy scoped to the zone (not "Entire Account"), tick Read and Edit on "DNS", or in Cloudflare (DNS > Records) set an A record ${host} -> ${ipv4 ?? "the server's IPv4"}${proxied ? " (proxied)" : " with the proxy off (DNS only, grey cloud)"}, then deploy again`);
  }
}

/** A secret the server needs that has a generator, by group and field. */
export interface GeneratedSecret {
  /** Group type. */
  type: string;
  /** Field name. */
  name: string;
  /** "Group > Field", for logs. */
  label: string;
  /** The variables it is exported as, by target. */
  env: Record<string, string[]>;
}

/**
 * Secrets exported to the server's environment (or Deploy's own, like the deploy user key) that are empty and have a
 * generator: `generate` false lists them, true generates and stores each in the per-user secret store. Values never
 * reach the log.
 */
export async function serverSecrets(paths: ProjectPaths, generate: boolean, extra: Array<{ type: string; name: string }> = []): Promise<GeneratedSecret[]> {
  const store = settingsStore(paths);
  const schema = await store.schema();
  if (!schema)
    return [];

  const out: GeneratedSecret[] = [];
  for (const group of schema.groups) {
    for (const field of group.fields) {
      const wanted = field.secret && field.generate && (Object.keys(field.env).some((target) => target === "server" || target.startsWith("server:")) || extra.some((e) => e.type === group.type && e.name === field.name));
      if (!wanted || (await store.secretValue(group.type, field)))
        continue;

      out.push({ type: group.type, name: field.name, label: `${group.title} > ${field.title}`, env: field.env });
      if (generate)
        await store.generate(group.type, field.name);
    }
  }

  return out;
}

/**
 * What another service's environment must hold for the published client, by variable: the client origins list and
 * the session cookie's SameSite, for every export target (other than the server) that has such variables. These are
 * never changed by Deploy: the editor shows them as one-line instructions.
 */
export async function backendInstructions(paths: ProjectPaths, site: string, desktopDownloadUrl = ""): Promise<SetupCheck[]> {
  const store = settingsStore(paths);
  const schema = await store.schema();
  const lines: SetupCheck[] = [];
  if (schema && site) {
    const serverPlan = schema.targets.some((t) => t.id === "server") ? await store.plan("server").catch(() => null) : null;
    const issuer = serverPlan?.entries.find((e) => /AUTH_ISSUER$/.test(e.name))?.value ?? "";
    for (const target of schema.targets.filter((t) => t.id !== "server")) {
      const plan = await store.plan(target.id).catch(() => null);
      if (!plan)
        continue;

      const origins = plan.entries.find((e) => /CLIENT_ORIGINS$/.test(e.name));
      const sameSite = plan.entries.find((e) => /COOKIE_SAMESITE$/.test(e.name));
      if (!origins && !sameSite)
        continue;

      const want = backendRequirements(site, String(issuer || "").trim());
      if (origins) {
        const listed = String(origins.value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        lines.push({ ok: listed.includes(site) ? true : false, label: `${target.title}: ${origins.name}`, detail: listed.includes(site) ? `includes ${site} in Project Settings; set the same on the live service by hand (Deploy never changes it)` : `must include ${site}: set ${origins.name}=${[...listed, site].join(",")} on the live service by hand, and in Project Settings so exports match` });
      }

      if (sameSite) {
        const value = String(sameSite.value ?? "").toLowerCase() || "lax";
        const needsNone = Boolean(desktopDownloadUrl) || want.sameSite === "none";
        const ok = needsNone ? value === "none" : true;
        const reason = desktopDownloadUrl ? "required so the standalone desktop app (vast-app://app) sends its session cookie cross-site over HTTPS" : want.sameSiteReason;
        lines.push({ ok, label: `${target.title}: ${sameSite.name}`, detail: `${needsNone ? "none" : want.sameSite} works (${reason})${ok ? "" : `; it is ${value} in Project Settings`}` });
      }
    }
  }

  if (desktopDownloadUrl) {
    lines.push({
      ok: null,
      label: "Website backend: DESKTOP_DOWNLOAD_URL",
      detail: `set DESKTOP_DOWNLOAD_URL=${desktopDownloadUrl} (and SESSION_COOKIE_SAMESITE=none) once on the website backend so the landing page shows the Download Desktop App button`,
    });
  }

  return lines;
}
