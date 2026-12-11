import { CLOUDFLARE_API } from "./cloudflare-api.ts";

/** One recorded request to the fake. */
export interface FakeCall {
  /** `METHOD /path` (the API base and account id trimmed). */
  route: string;
  /** Parsed JSON body, when it had one. */
  body: unknown;
}

/** A deployment the fake holds. */
interface FakeDeployment {
  id: string;
  url: string;
  branch: string;
  manifest: Record<string, string>;
  headers: string;
}

/**
 * Header values `_headers` gives a path, the way Pages applies the file: every matching rule's headers, values of
 * the same header joined with commas. `*` in a rule matches any run of characters.
 */
export function headersFor(file: string, path: string): Record<string, string> {
  const out: Record<string, string> = {};
  let matching = false;
  for (const line of file.split("\n")) {
    if (!line.trim() || line.startsWith("#"))
      continue;

    if (!/^\s/.test(line)) {
      const pattern = new RegExp(`^${line.trim().replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
      matching = pattern.test(path);
      continue;
    }

    if (!matching)
      continue;

    const colon = line.indexOf(":");
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    out[name] = out[name] ? `${out[name]}, ${value}` : value;
  }

  return out;
}

/** A Worker version the fake holds: its asset manifest (path to hash) and `_headers`. */
export interface FakeWorkerVersion {
  /** Version id (UUID-like). */
  id: string;
  /** `/path` to asset hash. */
  manifest: Record<string, string>;
  /** The `_headers` text from `assets.config`. */
  headers: string;
  /** The upload's metadata, as sent. */
  metadata: Record<string, unknown>;
}

/** Options of the fake's Workers side. */
export interface FakeWorkersOptions {
  /** The Worker's name. */
  worker?: string;
  /** The account's workers.dev subdomain. */
  subdomain?: string;
  /** Whether the Worker exists before the test (default true, with no versions). */
  workerExists?: boolean;
  /** Whether preview URLs are on (default true). */
  previews?: boolean;
  /** Ask for one file per upload request (the JWT claim). */
  singleAssetUploads?: boolean;
  /** Serve this path from production with wrong bytes, to fail live checks. */
  breakLivePath?: string;
}

/** A base64url JWT-shaped token with a payload (unsigned: the fake only reads it back). */
function fakeJwt(payload: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "none" })}.${part(payload)}.fake`;
}

/**
 * An in-memory Cloudflare: Workers static assets (upload sessions, buckets, versions, deployments, workers.dev and
 * version preview URLs), the Pages project, Direct Upload asset store, deployments, purge, and the sites they serve
 * (`https://<worker>.<subdomain>.workers.dev`, `https://<version8>-<worker>.<subdomain>.workers.dev`,
 * `https://<id>.<project>.pages.dev`, `https://<project>.pages.dev` and the custom domain). Tests hand its
 * {@link fetch} to the uploader; nothing reaches the network.
 */
export class FakeCloudflare {
  /** Every API request, in order. */
  readonly calls: FakeCall[] = [];
  /** Blobs by key. */
  readonly blobs = new Map<string, { data: Buffer; contentType: string }>();
  /** Deployments, oldest first. */
  readonly deployments: FakeDeployment[] = [];
  /** Purged URLs. */
  readonly purged: string[] = [];
  /** The live production deployment. */
  production: FakeDeployment | null = null;
  /** Upload tokens handed out. */
  private tokens = 0;
  /** Workers: the asset store by hash. */
  readonly assets = new Map<string, { data: Buffer; contentType: string }>();
  /** Workers: upload sessions by upload JWT: the manifest and the hashes still to come. */
  private readonly sessions = new Map<string, { manifest: Record<string, string>; pending: Set<string>; completion: string }>();
  /** Workers: completion tokens to manifests. */
  private readonly completions = new Map<string, Record<string, string>>();
  /** Workers: versions, oldest first. */
  readonly versions: FakeWorkerVersion[] = [];
  /** Workers: deployments, newest first (as the API lists them). */
  readonly workerDeployments: Array<{ id: string; versions: Array<{ version_id: string; percentage: number }> }> = [];
  /** Workers: whether the Worker exists. */
  workerExists: boolean;
  /** Workers options. */
  readonly workers: Required<Omit<FakeWorkersOptions, "workerExists" | "breakLivePath">> & { breakLivePath: string | null };
  /** Accounts the token reaches. */
  accounts = [{ id: "0123456789abcdef0123456789abcdef", name: "Test Account" }];
  /** Zones the token reaches. */
  zones: Array<{ id: string; name: string; account?: { id: string; name: string } }> = [{ id: "fedcba9876543210fedcba9876543210", name: "example.test", account: { id: "0123456789abcdef0123456789abcdef", name: "Test Account" } }];
  /** Worker Custom Domains of the account. */
  readonly domains: Array<{ id: string; hostname: string; service: string; zone_id: string }> = [];
  /** DNS records. */
  readonly dns: Array<{ id: string; zone: string; type: string; name: string; content: string; proxied: boolean; comment?: string }> = [];
  /** Zone entry point rulesets by `zone:phase`. */
  readonly rulesets = new Map<string, Array<Record<string, unknown>>>();
  /** The token is account-owned (Manage Account > Account API Tokens): only the account's verify route accepts it. */
  accountOwnedToken = false;
  /** Permissions the token lacks (dashboard names: "Workers Scripts", "Workers R2 Storage", "Account Settings", "Zone", "DNS", "Config Rules", "Response Compression"). */
  readonly denied = new Set<string>();
  /** R2 buckets by name. */
  readonly r2Buckets = new Set<string>();
  /** R2 custom domains: domain -> { bucket, zoneId }. */
  readonly r2Domains = new Map<string, { bucket: string; zoneId: string }>();
  /** R2 stored objects: `bucket/key` -> { data, contentType }. */
  readonly r2Objects = new Map<string, { data: Buffer; contentType: string }>();

  constructor(readonly project: string, readonly siteUrl: string, readonly token = "test-token-not-real-0123456789abcdef", options: FakeWorkersOptions = {}) {
    this.workerExists = options.workerExists ?? true;
    this.workers = { worker: options.worker ?? project, subdomain: options.subdomain ?? "example", previews: options.previews ?? true, singleAssetUploads: options.singleAssetUploads ?? false, breakLivePath: options.breakLivePath ?? null };
  }

  /** The Worker version serving production (100% in the newest deployment). */
  get liveVersion(): FakeWorkerVersion | null {
    const id = this.workerDeployments[0]?.versions[0]?.version_id;
    return this.versions.find((v) => v.id === id) ?? null;
  }

  /** The fake fetch. */
  readonly fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.href.startsWith(CLOUDFLARE_API))
      return this.api(method, url.pathname.slice(new URL(CLOUDFLARE_API).pathname.length) + url.search, init);

    return this.site(url);
  }) as typeof fetch;

  /** An API envelope. */
  private ok(result: unknown, status = 200): Response {
    return new Response(JSON.stringify({ success: true, errors: [], result }), { status, headers: { "Content-Type": "application/json" } });
  }

  /** An API error. */
  private fail(status: number, message: string): Response {
    return new Response(JSON.stringify({ success: false, errors: [{ code: 10000 + status, message }], result: null }), { status });
  }

  private async api(method: string, path: string, init?: RequestInit): Promise<Response> {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    let body: unknown = null;
    if (typeof init?.body === "string")
      body = JSON.parse(init.body);

    const route = `${method} ${path.replace(/\/accounts\/[^/]+/, "/accounts/:account").replace(/\/zones\/[^/]+/, "/zones/:zone").replace(/\/deployments\/[^/]+/, "/deployments/:id").replace(/\/assets\/upload\/[0-9a-f]+$/, "/assets/upload/:hash")}`;
    this.calls.push({ route, body });

    if (!path.startsWith("/accounts/") || !path.includes("/workers/assets/upload")) {
      if (auth !== `Bearer ${this.token}` && !path.startsWith("/pages/assets/"))
        return this.fail(403, "bad token");

      const setup = this.setupApi(method, path.replace(/\/accounts\/[^/?]+/, "/accounts/:account"), body);
      if (setup)
        return setup;
    }

    const workers = await this.workersApi(method, path.replace(/\/accounts\/[^/]+/, "/accounts/:account"), auth, body, init);
    if (workers)
      return workers;

    if (path.startsWith("/pages/assets/")) {
      if (!auth.startsWith("Bearer jwt-"))
        return this.fail(401, "upload token required");

      const hashes = (body as { hashes?: string[] } | null)?.hashes ?? [];
      if (path === "/pages/assets/check-missing")
        return this.ok(hashes.filter((h) => !this.blobs.has(h)));

      if (path === "/pages/assets/upsert-hashes")
        return this.ok(true);

      if (path === "/pages/assets/upload") {
        for (const file of body as Array<{ key: string; value: string; metadata: { contentType: string }; base64: boolean }>)
          this.blobs.set(file.key, { data: Buffer.from(file.value, "base64"), contentType: file.metadata.contentType });

        return this.ok({ successful_key_count: (body as unknown[]).length });
      }
    }

    if (auth !== `Bearer ${this.token}`)
      return this.fail(403, "bad token");

    const projectPath = `/accounts/:account/pages/projects/${this.project}`;
    const normalized = path.replace(/\/accounts\/[^/]+/, "/accounts/:account");
    if (method === "GET" && normalized === projectPath)
      return this.ok({ name: this.project, subdomain: `${this.project}.pages.dev`, production_branch: "main", canonical_deployment: this.production ? { id: this.production.id } : null });

    if (method === "GET" && normalized === `${projectPath}/upload-token`)
      return this.ok({ jwt: `jwt-${++this.tokens}` });

    if (method === "POST" && normalized === `${projectPath}/deployments`) {
      const form = init?.body as FormData;
      const manifest = JSON.parse(String(form.get("manifest"))) as Record<string, string>;
      for (const key of Object.values(manifest))
        if (!this.blobs.has(key))
          return this.fail(400, `manifest names a missing blob ${key}`);

      const id = `d${this.deployments.length + 1}`;
      const branch = String(form.get("branch"));
      const headers = await (form.get("_headers") as File).text();
      const deployment: FakeDeployment = { id, url: `https://${id}.${this.project}.pages.dev`, branch, manifest, headers };
      this.deployments.push(deployment);
      if (branch === "main")
        this.production = deployment;

      return this.ok({ id, url: deployment.url, environment: branch === "main" ? "production" : "preview", latest_stage: { name: "deploy", status: "success" } });
    }

    if (method === "POST" && /\/zones\/[^/]+\/purge_cache$/.test(path)) {
      this.purged.push(...((body as { files: string[] }).files));
      return this.ok({ id: "purge" });
    }

    const r2 = this.r2Api(method, normalized, body, init);
    if (r2)
      return r2;

    return this.fail(404, `no route ${route}`);
  }

  /** R2 bucket, custom domain, and object upload routes, or null for unrelated paths. */
  private r2Api(method: string, normalized: string, body: unknown, init?: RequestInit): Response | null {
    if (!normalized.startsWith("/accounts/:account/r2/buckets"))
      return null;

    if (this.denied.has("Workers R2 Storage"))
      return this.deniedResponse();

    if (method === "GET" && normalized === "/accounts/:account/r2/buckets")
      return this.ok({ buckets: [...this.r2Buckets].map((name) => ({ name })) });

    if (method === "POST" && normalized === "/accounts/:account/r2/buckets") {
      const name = String((body as { name?: string })?.name ?? "").trim();
      if (!name)
        return this.fail(400, "bucket name is required");

      this.r2Buckets.add(name);
      return this.ok({ name });
    }

    const bucketMatch = /^\/accounts\/:account\/r2\/buckets\/([^/]+)(\/.*)?$/.exec(normalized);
    if (!bucketMatch)
      return null;

    const bucket = decodeURIComponent(bucketMatch[1]);
    const tail = bucketMatch[2] ?? "";
    if (method === "GET" && tail === "")
      return this.r2Buckets.has(bucket) ? this.ok({ name: bucket }) : this.fail(404, "bucket not found");

    if (tail === "/domains/custom") {
      if (!this.r2Buckets.has(bucket))
        return this.fail(404, "bucket not found");

      if (method === "GET") {
        const domains = [...this.r2Domains.entries()].filter(([, info]) => info.bucket === bucket).map(([domain, info]) => ({ domain, enabled: true, zoneId: info.zoneId }));
        return this.ok({ domains });
      }

      if (method === "POST") {
        const req = body as { domain?: string; zoneId?: string };
        if (!req.domain || !req.zoneId)
          return this.fail(400, "domain and zoneId are required");

        this.r2Domains.set(req.domain.toLowerCase(), { bucket, zoneId: req.zoneId });
        return this.ok({ domain: req.domain.toLowerCase(), enabled: true });
      }
    }

    if (method === "PUT" && tail.startsWith("/objects/")) {
      if (!this.r2Buckets.has(bucket))
        return this.fail(404, "bucket not found");

      const key = tail.slice("/objects/".length).split("/").map(decodeURIComponent).join("/");
      const raw = init?.body instanceof Uint8Array ? Buffer.from(init.body) : Buffer.from(String(init?.body ?? ""));
      const contentType = new Headers(init?.headers).get("content-type") ?? "application/octet-stream";
      this.r2Objects.set(`${bucket}/${key}`, { data: raw, contentType });
      return this.ok({ key, size: raw.byteLength });
    }

    return null;
  }

  /** A permission error, as Cloudflare answers a token without the permission. */
  private deniedResponse(): Response {
    return new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }], result: null }), { status: 403 });
  }

  /** Account, zone, Custom Domain, DNS and ruleset routes, or null for any other path. */
  private setupApi(method: string, path: string, body: unknown): Response | null {
    const url = new URL(`https://api.invalid${path}`);
    const route = url.pathname;
    const query = url.searchParams;
    const deny = (permission: string) => (this.denied.has(permission) ? this.deniedResponse() : null);
    if (route === "/user/tokens/verify") {
      if (this.accountOwnedToken)
        return new Response(JSON.stringify({ success: false, errors: [{ code: 1000, message: "Invalid API Token" }], result: null }), { status: 401 });
      return this.ok({ status: "active" });
    }

    if (method === "GET" && route === "/accounts/:account/tokens/verify")
      return this.ok({ status: this.accountOwnedToken ? "active" : "invalid" });

    if (method === "GET" && route === "/accounts")
      return deny("Account Settings") ?? this.ok(this.accounts);

    if (method === "GET" && route === "/zones")
      return deny("Zone") ?? this.ok(this.zones.filter((z) => !query.get("name") || z.name === query.get("name")));

    if (route === "/accounts/:account/workers/domains") {
      const no = deny("Workers Scripts");
      if (no)
        return no;

      if (method === "GET")
        return this.ok(this.domains.filter((d) => !query.get("hostname") || d.hostname === query.get("hostname")));

      const request = body as { hostname?: string; service?: string; zone_id?: string };
      if (!request.hostname || !request.service || !request.zone_id)
        return this.fail(400, "hostname, service and zone_id are required");

      if (!this.zones.some((z) => z.id === request.zone_id))
        return this.fail(400, "unknown zone");

      const existing = this.domains.find((d) => d.hostname === request.hostname);
      if (existing && existing.service !== request.service)
        return this.fail(409, `${request.hostname} is attached to ${existing.service}`);

      const domain = existing ?? { id: `dom-${this.domains.length + 1}`, hostname: request.hostname, service: request.service, zone_id: request.zone_id };
      if (!existing)
        this.domains.push(domain);

      return this.ok(domain);
    }

    const zone = /^\/zones\/([^/]+)\/(.+)$/.exec(route);
    if (!zone)
      return null;

    const [, zoneId, rest] = zone;
    if (rest.startsWith("dns_records")) {
      const no = deny("DNS");
      if (no)
        return no;

      const id = rest.split("/")[1];
      if (method === "GET")
        return this.ok(this.dns.filter((r) => r.zone === zoneId && (!query.get("type") || r.type === query.get("type")) && (!query.get("name") || r.name === query.get("name"))));

      const record = body as { type?: string; name?: string; content?: string; proxied?: boolean; comment?: string };
      if (method === "POST") {
        if (!record.type || !record.name || !record.content)
          return this.fail(400, "type, name and content are required");

        const created = { id: `rec-${this.dns.length + 1}`, zone: zoneId, type: record.type, name: record.name, content: record.content, proxied: !!record.proxied, comment: record.comment };
        this.dns.push(created);
        return this.ok(created);
      }

      if (method === "PATCH" && id) {
        const found = this.dns.find((r) => r.id === id);
        if (!found)
          return this.fail(404, "no record");

        Object.assign(found, { content: record.content ?? found.content, proxied: record.proxied ?? found.proxied, comment: record.comment ?? found.comment });
        return this.ok(found);
      }
    }

    const phase = /^rulesets\/phases\/([a-z_]+)\/entrypoint$/.exec(rest);
    if (phase) {
      const no = deny(phase[1] === "http_config_settings" ? "Config Rules" : "Response Compression");
      if (no)
        return no;

      const key = `${zoneId}:${phase[1]}`;
      if (method === "GET")
        return this.rulesets.has(key) ? this.ok({ id: `rs-${key}`, rules: this.rulesets.get(key) }) : this.fail(404, "no entry point ruleset");

      const rules = (body as { rules?: unknown }).rules;
      if (!Array.isArray(rules))
        return this.fail(400, "rules must be an array");

      this.rulesets.set(key, (rules as Array<Record<string, unknown>>).map((r, i) => ({ id: r.id ?? `rule-${i + 1}`, version: "1", last_updated: "now", ...r })));
      return this.ok({ id: `rs-${key}`, rules: this.rulesets.get(key) });
    }

    return null;
  }

  /** The Workers routes, or null for any other path. */
  private async workersApi(method: string, path: string, auth: string, body: unknown, init?: RequestInit): Promise<Response | null> {
    const { worker, subdomain } = this.workers;
    const script = `/accounts/:account/workers/scripts/${worker}`;
    if (path.startsWith("/accounts/:account/workers/assets/upload")) {
      const jwt = auth.replace(/^Bearer /, "");
      const session = this.sessions.get(jwt);
      if (!session)
        return this.fail(401, "upload token required");

      const add = (hash: string, data: Buffer, contentType: string) => {
        if (!session.pending.has(hash))
          throw new Error(`unexpected upload ${hash}`);

        this.assets.set(hash, { data, contentType });
        session.pending.delete(hash);
      };
      const single = /\/assets\/upload\/([0-9a-f]+)$/.exec(path);
      if (single) {
        add(single[1], Buffer.from(init?.body as Uint8Array), new Headers(init?.headers).get("content-type") ?? "");
      } else {
        if (!path.endsWith("?base64=true") && !new URL(`https://x${path}`).searchParams.has("base64"))
          return this.fail(400, "base64=true required");

        for (const [hash, value] of (init?.body as FormData).entries()) {
          const file = value as File;
          add(hash, Buffer.from(await file.text(), "base64"), file.type);
        }
      }

      if (session.pending.size === 0) {
        this.completions.set(session.completion, session.manifest);
        return this.ok({ jwt: session.completion }, 201);
      }

      return this.ok({}, 202);
    }

    if (!path.startsWith("/accounts/:account/workers/"))
      return null;

    if (auth !== `Bearer ${this.token}`)
      return this.fail(403, "bad token");

    if (this.denied.has("Workers Scripts"))
      return this.deniedResponse();

    if (method === "GET" && (path === "/accounts/:account/workers/scripts" || path.startsWith("/accounts/:account/workers/scripts?")))
      return this.ok(this.workerExists ? [{ id: worker }] : []);

    if (method === "GET" && path === "/accounts/:account/workers/subdomain")
      return this.ok({ subdomain });

    if (!path.startsWith(script))
      return this.fail(404, `no route ${method} ${path}`);

    const rest = path.slice(script.length);
    if (!this.workerExists && !(method === "PUT" && rest === "") && rest !== "/assets-upload-session")
      return new Response(JSON.stringify({ success: false, errors: [{ code: 10007, message: "This Worker does not exist on your account." }], result: null }), { status: 404 });

    if (method === "GET" && rest === "/deployments")
      return this.ok({ deployments: this.workerDeployments });

    if (method === "GET" && rest === "/subdomain")
      return this.ok({ enabled: true, previews_enabled: this.workers.previews });

    if (method === "POST" && rest === "/assets-upload-session") {
      const manifest = (body as { manifest: Record<string, { hash: string; size: number }> }).manifest;
      const hashes: Record<string, string> = {};
      const lacking = new Set<string>();
      for (const [file, entry] of Object.entries(manifest)) {
        if (!file.startsWith("/") || !/^[0-9a-f]{32}$/.test(entry.hash))
          return this.fail(400, `bad manifest entry ${file}`);

        hashes[file] = entry.hash;
        if (!this.assets.has(entry.hash))
          lacking.add(entry.hash);
      }

      const n = ++this.tokens;
      const completion = fakeJwt({ kind: "completion", n });
      if (lacking.size === 0) {
        this.completions.set(completion, hashes);
        return this.ok({ jwt: completion, buckets: [] });
      }

      const jwt = fakeJwt({ kind: "upload", n, ...(this.workers.singleAssetUploads ? { wrangler_single_asset_uploads: true } : {}) });
      this.sessions.set(jwt, { manifest: hashes, pending: new Set(lacking), completion });
      const list = [...lacking];
      const buckets: string[][] = [];
      for (let i = 0; i < list.length; i += 2)
        buckets.push(list.slice(i, i + 2));

      return this.ok({ jwt, buckets });
    }

    if ((method === "POST" && rest === "/versions") || (method === "PUT" && rest === "")) {
      const form = init?.body as FormData;
      if ([...form.keys()].some((k) => k !== "metadata"))
        return this.fail(400, "an assets-only upload has only the metadata part");

      const metadata = JSON.parse(String(form.get("metadata"))) as { assets?: { jwt?: string; config?: { _headers?: string } }; main_module?: string };
      const manifest = metadata.assets?.jwt ? this.completions.get(metadata.assets.jwt) : undefined;
      if (!manifest)
        return this.fail(400, "assets.jwt is not a completion token");

      if (metadata.main_module)
        return this.fail(400, "main_module names a module that was not uploaded");

      const id = `${String(this.versions.length + 1).padStart(8, "0")}-0000-4000-8000-000000000000`;
      this.versions.push({ id, manifest, headers: metadata.assets?.config?._headers ?? "", metadata });
      if (method === "PUT") {
        this.workerExists = true;
        this.workerDeployments.unshift({ id: `dep-${this.workerDeployments.length + 1}`, versions: [{ version_id: id, percentage: 100 }] });
        return this.ok({ id: worker });
      }

      return this.ok({ id, number: this.versions.length, metadata: { has_preview: true } });
    }

    if (method === "POST" && rest === "/deployments") {
      const request = body as { strategy: string; versions: Array<{ version_id: string; percentage: number }> };
      if (request.strategy !== "percentage" || request.versions.reduce((sum, v) => sum + v.percentage, 0) !== 100)
        return this.fail(400, "percentages must total 100");

      if (request.versions.some((v) => !this.versions.some((known) => known.id === v.version_id)))
        return this.fail(400, "unknown version");

      const deployment = { id: `dep-${this.workerDeployments.length + 1}`, versions: request.versions };
      this.workerDeployments.unshift(deployment);
      return this.ok(deployment);
    }

    return this.fail(404, `no route ${method} ${path}`);
  }

  /** Serve a Worker version's asset like Workers static assets: by path, `/` from `/index.html`, `_headers` applied. */
  private workerSite(url: URL): Response | null {
    const { worker, subdomain } = this.workers;
    const suffix = `${worker}.${subdomain}.workers.dev`;
    let version: FakeWorkerVersion | null | undefined = null;
    let live = false;
    if (url.hostname === suffix || (this.versions.length > 0 && url.hostname === new URL(this.siteUrl).hostname)) {
      version = this.liveVersion;
      live = true;
    } else if (url.hostname.endsWith(`-${suffix}`)) {
      if (!this.workers.previews)
        return new Response("preview URLs are off", { status: 404 });

      const prefix = url.hostname.slice(0, -suffix.length - 1);
      version = this.versions.find((v) => v.id.startsWith(prefix));
    } else {
      return null;
    }

    if (!version)
      return new Response("no version", { status: 404 });

    const path = decodeURIComponent(url.pathname);
    const hash = version.manifest[path === "/" ? "/index.html" : path];
    const asset = hash ? this.assets.get(hash) : undefined;
    if (!asset)
      return new Response("Not found", { status: 404 });

    const headers = headersFor(version.headers, path);
    headers["content-type"] = asset.contentType;
    headers["cache-control"] ??= "public, max-age=0, must-revalidate";
    const data = live && this.workers.breakLivePath === path ? Buffer.from("stale bytes") : asset.data;
    return new Response(new Uint8Array(data), { status: 200, headers });
  }

  /** Serve a file of a deployment like Pages or an attached R2 custom domain. */
  private site(url: URL): Response {
    const r2Host = this.r2Domains.get(url.hostname.toLowerCase());
    if (r2Host) {
      const key = decodeURIComponent(url.pathname).replace(/^\/+/, "");
      const obj = this.r2Objects.get(`${r2Host.bucket}/${key}`);
      if (!obj)
        return new Response("Not found", { status: 404 });

      return new Response(new Uint8Array(obj.data), { status: 200, headers: { "content-type": obj.contentType, "content-length": String(obj.data.byteLength) } });
    }

    const workers = this.workerSite(url);
    if (workers)
      return workers;

    const deployment = url.hostname === new URL(this.siteUrl).hostname || url.hostname === `${this.project}.pages.dev` ? this.production : this.deployments.find((d) => new URL(d.url).hostname === url.hostname) ?? null;
    if (!deployment)
      return new Response("no deployment", { status: 404 });

    const path = decodeURIComponent(url.pathname);
    const key = deployment.manifest[path === "/" ? "/index.html" : path];
    const blob = key ? this.blobs.get(key) : undefined;
    if (!blob)
      return new Response("Not found", { status: 404 });

    const headers = headersFor(deployment.headers, path);
    headers["content-type"] = blob.contentType;
    headers["cache-control"] ??= "public, max-age=0, must-revalidate";
    return new Response(new Uint8Array(blob.data), { status: 200, headers });
  }
}
