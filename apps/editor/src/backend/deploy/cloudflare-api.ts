/**
 * The Cloudflare API calls a publish makes. Workers static assets (the default target): the assets upload session,
 * bucketed uploads with the session's JWT, Worker versions with assets only and no script, deployments and the
 * workers.dev subdomain (developers.cloudflare.com/workers/static-assets/direct-upload). Pages: the project, the Direct
 * Upload asset endpoints (the ones wrangler's `pages deploy` uses: upload-token, check-missing, upload, upsert-hashes),
 * deployments, rollback and cache purge. `fetch` is injected so tests run against a fake API; nothing here logs the
 * token or an upload JWT.
 */

/** Cloudflare's API base. */
export const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";

/** The standard API envelope. */
interface Envelope<T> {
  success: boolean;
  errors?: Array<{ code: number; message: string }>;
  result: T;
}

/** A Pages project, the fields used. */
export interface PagesProject {
  /** Project name. */
  name: string;
  /** `<name>.pages.dev`. */
  subdomain: string;
  /** Production branch. */
  production_branch: string;
  /** Custom domains. */
  domains?: string[];
  /** The live production deployment. */
  canonical_deployment?: { id: string } | null;
}

/** A deployment, the fields used. */
export interface PagesDeployment {
  /** Deployment id. */
  id: string;
  /** Its own URL (`https://<hash>.<project>.pages.dev`). */
  url: string;
  /** `production` or `preview`. */
  environment: string;
  /** Latest stage. */
  latest_stage?: { name: string; status: string };
}

/** One Worker deployment: which versions serve what share of the traffic. */
export interface WorkerDeployment {
  /** Deployment id. */
  id: string;
  /** ISO time. */
  created_on?: string;
  /** Versions and their traffic percentages (summing to 100). */
  versions: Array<{ version_id: string; percentage: number }>;
}

/** A Worker version as the version upload returns it, the fields used. */
export interface WorkerVersion {
  /** Version id (a UUID). */
  id: string;
  /** Version number. */
  number?: number;
  /** `has_preview`: whether a preview URL exists for it. */
  metadata?: { has_preview?: boolean };
}

/** The assets manifest of an upload session: `/path` to the file's hash (32 hex) and size in bytes. */
export type WorkerAssetManifest = Record<string, { hash: string; size: number }>;

/** Asset routing of a Worker version (`assets.config` in the upload metadata). */
export interface WorkerAssetsConfig {
  /** Redirects and rewrites for HTML: `auto-trailing-slash` serves `/` from `/index.html`. */
  html_handling: "auto-trailing-slash" | "force-trailing-slash" | "drop-trailing-slash" | "none";
  /** What an unmatched path gets: `none` is a plain 404. */
  not_found_handling: "none" | "404-page" | "single-page-application";
  /** The `_headers` file's text (sent in the config, never uploaded as an asset). */
  _headers?: string;
  /** The `_redirects` file's text. */
  _redirects?: string;
}

/** A request body sent as is, with its Content-Type. */
export class RawBody {
  constructor(readonly data: Uint8Array, readonly contentType: string) {}
}

/** An API failure, with Cloudflare's error codes. */
export class CloudflareError extends Error {
  /** HTTP status. */
  readonly status: number;
  /** Cloudflare error codes. */
  readonly codes: number[];

  constructor(message: string, status: number, codes: number[]) {
    super(message);
    this.status = status;
    this.codes = codes;
  }
}

/** Upload buckets: wrangler's limits (40 MiB of base64 per request; 1,000 files on Windows, 2,000 elsewhere). */
export const UPLOAD_BUCKET_BYTES = 40 * 1024 * 1024;
export const UPLOAD_BUCKET_FILES = 1000;

/** Options for {@link CloudflareClient}. */
export interface CloudflareClientOptions {
  /** API token (Workers Scripts Edit; Pages Edit and Cache Purge for Pages). Never logged. */
  token: string;
  /** Account id ("" until {@link CloudflareClient.setAccount} when it is discovered from the token). */
  accountId: string;
  /** fetch to use (tests pass a fake). */
  fetch?: typeof fetch;
  /** API base, default {@link CLOUDFLARE_API}. */
  base?: string;
}

/** Thin client over the endpoints a publish needs. */
export class CloudflareClient {
  private readonly fetchImpl: typeof fetch;
  private readonly base: string;
  private uploadJwt: string | null = null;

  constructor(private readonly options: CloudflareClientOptions) {
    // A pasted token often carries a trailing newline or spaces, which Cloudflare rejects as an invalid token.
    options.token = options.token.trim();
    this.fetchImpl = options.fetch ?? fetch;
    this.base = options.base ?? CLOUDFLARE_API;
  }

  /** The account id. */
  get accountId(): string {
    return this.options.accountId;
  }

  /** Use this account from now on (after discovering it from the token). */
  setAccount(id: string): void {
    this.options.accountId = id;
  }

  /**
   * One call that never throws, for permission checks: the HTTP status and Cloudflare's error codes. A 401 or 403, or
   * error 10000 (authentication) or 9109 (not allowed), means the token lacks the permission.
   */
  async probe(method: string, path: string, body?: unknown): Promise<{ status: number; codes: number[]; result: unknown }> {
    try {
      return { status: 200, codes: [], result: await this.call<unknown>(method, path, body) };
    } catch (error) {
      if (error instanceof CloudflareError)
        return { status: error.status, codes: error.codes, result: null };

      throw error;
    }
  }

  /**
   * Whether the token is valid and active. A user token verifies at /user/tokens/verify; an account-owned token
   * (Manage Account > Account API Tokens) is rejected there with error 1000 and verifies at
   * /accounts/<id>/tokens/verify instead, for the configured account or each account the token lists.
   */
  async verifyToken(): Promise<string> {
    try {
      return (await this.call<{ status: string }>("GET", "/user/tokens/verify")).status;
    } catch (error) {
      if (!(error instanceof CloudflareError) || !error.codes.includes(1000))
        throw error;

      const ids = this.options.accountId ? [this.options.accountId] : await this.reachableAccountIds();
      for (const id of ids) {
        try {
          return (await this.call<{ status: string }>("GET", `/accounts/${id}/tokens/verify`)).status;
        } catch (inner) {
          if (!(inner instanceof CloudflareError))
            throw inner;
        }
      }
      throw error;
    }
  }

  /**
   * Ids of the accounts the token reaches: from /accounts (Account Settings Read), else from the owners of the zones
   * it can see (Zone Read), so a token with only zone permissions still finds its account.
   */
  async reachableAccountIds(): Promise<string[]> {
    const accounts = await this.accounts().catch(() => [] as Array<{ id: string }>);
    if (accounts.length > 0)
      return accounts.map((a) => a.id);

    const zones = await this.call<Array<{ account?: { id: string } }>>("GET", "/zones?per_page=50").catch(() => []);
    return [...new Set(zones.map((z) => z.account?.id).filter((id): id is string => !!id))];
  }

  /** The accounts the token can use. */
  accounts(): Promise<Array<{ id: string; name: string }>> {
    return this.call("GET", "/accounts?per_page=50");
  }

  /** Zones with exactly this name the token can see. */
  zonesNamed(name: string): Promise<Array<{ id: string; name: string; account?: { id: string; name?: string } }>> {
    return this.call("GET", `/zones?name=${encodeURIComponent(name)}`);
  }

  /** The Worker Custom Domains of the account for a host name. */
  workerDomains(hostname: string): Promise<Array<{ id: string; hostname: string; service: string; zone_id?: string; zone_name?: string }>> {
    return this.call("GET", `/accounts/${this.options.accountId}/workers/domains?hostname=${encodeURIComponent(hostname)}`);
  }

  /** Attach a host name of a zone in the account to a Worker as a Custom Domain (Cloudflare adds DNS and certificate). */
  attachWorkerDomain(hostname: string, service: string, zoneId: string): Promise<{ id: string; hostname: string; service: string }> {
    return this.call("PUT", `/accounts/${this.options.accountId}/workers/domains`, { hostname, service, zone_id: zoneId });
  }

  /** DNS records of a zone with this name and type. */
  dnsRecords(zoneId: string, name: string, type: string): Promise<Array<{ id: string; type: string; name: string; content: string; proxied?: boolean }>> {
    return this.call("GET", `/zones/${encodeURIComponent(zoneId)}/dns_records?type=${encodeURIComponent(type)}&name=${encodeURIComponent(name)}`);
  }

  /** Create a DNS record. */
  createDnsRecord(zoneId: string, record: { type: string; name: string; content: string; proxied: boolean; ttl: number; comment?: string }): Promise<{ id: string }> {
    return this.call("POST", `/zones/${encodeURIComponent(zoneId)}/dns_records`, record);
  }

  /** Change a DNS record. */
  updateDnsRecord(zoneId: string, id: string, record: { content: string; proxied: boolean; ttl: number; comment?: string }): Promise<{ id: string }> {
    return this.call("PATCH", `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(id)}`, record);
  }

  /** A zone's entry point ruleset for a phase, or null when it has none yet. */
  async phaseRules(zoneId: string, phase: string): Promise<Array<Record<string, unknown>> | null> {
    try {
      return (await this.call<{ rules?: Array<Record<string, unknown>> }>("GET", `/zones/${encodeURIComponent(zoneId)}/rulesets/phases/${phase}/entrypoint`)).rules ?? [];
    } catch (error) {
      if (error instanceof CloudflareError && error.status === 404)
        return null;

      throw error;
    }
  }

  /** Replace a zone's entry point ruleset for a phase (creating it when missing) with these rules. */
  putPhaseRules(zoneId: string, phase: string, rules: Array<Record<string, unknown>>): Promise<unknown> {
    return this.call("PUT", `/zones/${encodeURIComponent(zoneId)}/rulesets/phases/${phase}/entrypoint`, { rules });
  }

  /** One API call with a bearer token; throws {@link CloudflareError} on failure. */
  protected async call<T>(method: string, path: string, body?: unknown, bearer?: string): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${bearer ?? this.options.token}` };
    let payload: FormData | string | Uint8Array | undefined;
    if (body instanceof FormData) {
      payload = body;
    } else if (body instanceof RawBody) {
      headers["Content-Type"] = body.contentType;
      payload = body.data;
    } else if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }

    let response: Response | null = null;
    for (let attempt = 1; ; attempt++) {
      try {
        response = await this.fetchImpl(`${this.base}${path}`, { method, headers, body: payload as RequestInit["body"] });
      } catch (error) {
        if (attempt >= 4)
          throw new CloudflareError(`${method} ${path}: ${error instanceof Error ? error.message : String(error)}`, 0, []);

        await new Promise((r) => setTimeout(r, 500 * attempt));
        continue;
      }

      if ((response.status >= 500 || response.status === 429) && attempt < 4) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
        continue;
      }

      break;
    }

    const text = await response.text();
    let json: Envelope<T> | null = null;
    try {
      json = JSON.parse(text) as Envelope<T>;
    } catch {
      json = null;
    }

    if (!response.ok || !json?.success) {
      const errors = json?.errors ?? [];
      const detail = errors.map((e) => `${e.code}: ${e.message}`).join("; ") || `HTTP ${response.status}`;
      throw new CloudflareError(`${method} ${path.replace(/\/accounts\/[^/]+/, "/accounts/<account>").replace(/\/zones\/[^/]+/, "/zones/<zone>")} failed: ${detail}`, response.status, errors.map((e) => e.code));
    }

    return json.result;
  }

  /** The Pages project. */
  project(name: string): Promise<PagesProject> {
    return this.call("GET", `/accounts/${this.options.accountId}/pages/projects/${encodeURIComponent(name)}`);
  }

  /** A fresh upload token for the project's asset store. */
  private async jwt(project: string, refresh = false): Promise<string> {
    if (!this.uploadJwt || refresh)
      this.uploadJwt = (await this.call<{ jwt: string }>("GET", `/accounts/${this.options.accountId}/pages/projects/${encodeURIComponent(project)}/upload-token`)).jwt;

    return this.uploadJwt;
  }

  /** An asset-store call with the upload token, fetching a new one once when it has expired. */
  private async assets<T>(project: string, path: string, body: unknown): Promise<T> {
    try {
      return await this.call<T>("POST", path, body, await this.jwt(project));
    } catch (error) {
      if (error instanceof CloudflareError && (error.status === 401 || error.status === 403))
        return this.call<T>("POST", path, body, await this.jwt(project, true));

      throw error;
    }
  }

  /** The keys Cloudflare does not have yet. */
  async missing(project: string, keys: string[]): Promise<string[]> {
    const out: string[] = [];
    for (let i = 0; i < keys.length; i += 5000)
      out.push(...(await this.assets<string[]>(project, "/pages/assets/check-missing", { hashes: keys.slice(i, i + 5000) })));

    return out;
  }

  /** Upload one bucket of files. */
  upload(project: string, files: Array<{ key: string; base64: string; contentType: string }>): Promise<unknown> {
    return this.assets(project, "/pages/assets/upload", files.map((f) => ({ key: f.key, value: f.base64, metadata: { contentType: f.contentType }, base64: true })));
  }

  /** Mark keys as in use, so the asset store keeps them. */
  async upsert(project: string, keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += 5000)
      await this.assets(project, "/pages/assets/upsert-hashes", { hashes: keys.slice(i, i + 5000) });
  }

  /** Create a deployment from a manifest of already uploaded keys. */
  deploy(project: string, options: { manifest: Record<string, string>; branch: string; headers: string; message: string }): Promise<PagesDeployment> {
    const form = new FormData();
    form.append("manifest", JSON.stringify(options.manifest));
    form.append("branch", options.branch);
    form.append("commit_message", options.message.slice(0, 300));
    form.append("commit_dirty", "true");
    form.append("_headers", new File([options.headers], "_headers"));
    return this.call("POST", `/accounts/${this.options.accountId}/pages/projects/${encodeURIComponent(project)}/deployments`, form);
  }

  /** One deployment. */
  deployment(project: string, id: string): Promise<PagesDeployment> {
    return this.call("GET", `/accounts/${this.options.accountId}/pages/projects/${encodeURIComponent(project)}/deployments/${encodeURIComponent(id)}`);
  }

  /** Make an earlier production deployment live again. */
  rollback(project: string, id: string): Promise<PagesDeployment> {
    return this.call("POST", `/accounts/${this.options.accountId}/pages/projects/${encodeURIComponent(project)}/deployments/${encodeURIComponent(id)}/rollback`);
  }

  /** Purge URLs from the zone's cache (at most 100 per call on every plan below Enterprise). */
  purge(zoneId: string, urls: string[]): Promise<unknown> {
    return this.call("POST", `/zones/${encodeURIComponent(zoneId)}/purge_cache`, { files: urls });
  }

  /** The Worker's script path. */
  private script(name: string): string {
    return `/accounts/${this.options.accountId}/workers/scripts/${encodeURIComponent(name)}`;
  }

  /** The Worker's deployments, newest first, or null when the Worker does not exist. */
  async workerDeployments(name: string): Promise<WorkerDeployment[] | null> {
    try {
      return (await this.call<{ deployments: WorkerDeployment[] }>("GET", `${this.script(name)}/deployments`)).deployments ?? [];
    } catch (error) {
      if (error instanceof CloudflareError && (error.status === 404 || error.codes.includes(10007)))
        return null;

      throw error;
    }
  }

  /**
   * Start an assets upload session with the manifest of every file the new version serves. Cloudflare answers with the
   * hashes it lacks, grouped into buckets, and a JWT: the upload token, or straight away the completion token when
   * `buckets` is empty.
   */
  assetsUploadSession(name: string, manifest: WorkerAssetManifest): Promise<{ jwt: string; buckets: string[][] }> {
    return this.call("POST", `${this.script(name)}/assets-upload-session`, { manifest });
  }

  /**
   * Upload one bucket with the session's upload JWT: multipart form, one part per file named by its hash, the
   * contents base64 encoded, the part's type stored as the file's Content-Type. The response to the last bucket
   * carries the completion token.
   */
  async uploadAssetBucket(uploadJwt: string, files: Array<{ hash: string; base64: string; contentType: string }>): Promise<string | null> {
    const form = new FormData();
    for (const file of files)
      form.append(file.hash, new File([file.base64], file.hash, { type: file.contentType || "application/null" }));

    const result = await this.call<{ jwt?: string } | null>("POST", `/accounts/${this.options.accountId}/workers/assets/upload?base64=true`, form, uploadJwt);
    return result?.jwt ?? null;
  }

  /** Upload one file on its own (the single-asset mode an upload JWT can ask for): raw bytes, typed by Content-Type. */
  async uploadAssetSingle(uploadJwt: string, hash: string, data: Uint8Array, contentType: string): Promise<string | null> {
    const result = await this.call<{ jwt?: string } | null>("POST", `/accounts/${this.options.accountId}/workers/assets/upload/${hash}`, new RawBody(data, contentType || "application/null"), uploadJwt);
    return result?.jwt ?? null;
  }

  /** The multipart body of an assets-only Worker upload: only the metadata part, no module. */
  private assetsOnlyForm(metadata: Record<string, unknown>): FormData {
    const form = new FormData();
    form.set("metadata", JSON.stringify(metadata));
    return form;
  }

  /** Upload a new version that serves only static assets, without deploying it. */
  uploadWorkerVersion(name: string, metadata: Record<string, unknown>): Promise<WorkerVersion> {
    return this.call("POST", `${this.script(name)}/versions`, this.assetsOnlyForm(metadata));
  }

  /** Create the Worker with an assets-only upload; this also deploys it (only used when the Worker does not exist). */
  createWorker(name: string, metadata: Record<string, unknown>): Promise<{ id?: string }> {
    return this.call("PUT", this.script(name), this.assetsOnlyForm(metadata));
  }

  /** Send 100% of the Worker's traffic to one version. */
  deployWorkerVersion(name: string, versionId: string, message: string): Promise<WorkerDeployment> {
    return this.call("POST", `${this.script(name)}/deployments`, { strategy: "percentage", versions: [{ version_id: versionId, percentage: 100 }], annotations: { "workers/message": message.slice(0, 1000) } });
  }

  /** The account's workers.dev subdomain (`<subdomain>.workers.dev`). */
  async workersSubdomain(): Promise<string> {
    return (await this.call<{ subdomain: string }>("GET", `/accounts/${this.options.accountId}/workers/subdomain`)).subdomain;
  }

  /** Whether the Worker is on workers.dev and whether its version preview URLs are. */
  workerSubdomain(name: string): Promise<{ enabled: boolean; previews_enabled: boolean }> {
    return this.call("GET", `${this.script(name)}/subdomain`);
  }

  /** An R2 bucket by name, or null when it does not exist yet. */
  async r2Bucket(name: string): Promise<{ name: string; creation_date?: string } | null> {
    try {
      return await this.call<{ name: string; creation_date?: string }>("GET", `/accounts/${this.options.accountId}/r2/buckets/${encodeURIComponent(name)}`);
    } catch (error) {
      if (error instanceof CloudflareError && (error.status === 404 || error.codes.includes(10006)))
        return null;

      throw error;
    }
  }

  /** Create an R2 bucket in this account. */
  createR2Bucket(name: string): Promise<{ name: string }> {
    return this.call("POST", `/accounts/${this.options.accountId}/r2/buckets`, { name });
  }

  /** Custom domains attached to an R2 bucket. */
  async r2CustomDomains(bucket: string): Promise<Array<{ domain: string; enabled?: boolean; zoneId?: string; zoneName?: string }>> {
    const result = await this.call<{ domains?: Array<{ domain: string; enabled?: boolean; zoneId?: string; zoneName?: string }> }>(
      "GET",
      `/accounts/${this.options.accountId}/r2/buckets/${encodeURIComponent(bucket)}/domains/custom`,
    );
    return result.domains ?? [];
  }

  /** Attach a custom domain of a zone in the account to an R2 bucket (Cloudflare adds DNS and TLS certificate). */
  attachR2CustomDomain(bucket: string, domain: string, zoneId: string): Promise<{ domain: string; enabled: boolean }> {
    return this.call(
      "POST",
      `/accounts/${this.options.accountId}/r2/buckets/${encodeURIComponent(bucket)}/domains/custom`,
      { domain, enabled: true, zoneId },
    );
  }

  /**
   * Upload an object directly to an R2 bucket via Cloudflare's REST API (single PUT, up to 300 MB). Uses the same
   * Bearer API token as the rest of Deploy (needs `Workers R2 Storage: Edit`).
   */
  putR2Object(bucket: string, key: string, data: Uint8Array, contentType: string): Promise<unknown> {
    const encodedKey = key.split("/").map(encodeURIComponent).join("/");
    return this.call(
      "PUT",
      `/accounts/${this.options.accountId}/r2/buckets/${encodeURIComponent(bucket)}/objects/${encodedKey}`,
      new RawBody(data, contentType || "application/octet-stream"),
    );
  }
}
