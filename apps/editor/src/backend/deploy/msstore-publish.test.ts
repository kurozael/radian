import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ProjectPaths } from "../paths.ts";
import { deploySteps } from "./deploy.ts";
import {
  REQUIRED_MSSTORE_TILES,
  acquireMsStoreToken,
  checkMicrosoftStoreSetup,
  formatStoreVersion,
  msStorePublishSteps,
  publishMicrosoftStoreBuild,
  writeStoredZipFile,
} from "./msstore-publish.ts";
import type { DeploySettingsValues, MicrosoftStoreTargetSettings } from "./settings.ts";

function makeMsStoreSettings(overrides: Partial<MicrosoftStoreTargetSettings> = {}): MicrosoftStoreTargetSettings {
  return {
    applicationId: "9NBLGGH4R315",
    identityName: "ConclaveGamesLtd.Vast",
    publisher: "CN=12345678-1234-1234-1234-1234567890AB",
    publisherDisplayName: "Conclave Games Ltd",
    tenantId: "11111111-2222-3333-4444-555555555555",
    clientId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    flightId: "",
    publishOnDeploy: false,
    commitSubmissionOnDeploy: false,
    replacePendingSubmission: false,
    assetsDir: "store/msstore",
    hasClientSecret: true,
    ...overrides,
  };
}

function seedTileAssets(assetsRoot: string, relDir = "store/msstore"): string {
  const dir = join(assetsRoot, relDir);
  mkdirSync(dir, { recursive: true });
  for (const file of REQUIRED_MSSTORE_TILES)
    writeFileSync(join(dir, file), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  return dir;
}

describe("Microsoft Store version formatting and ZIP archiving", () => {
  it("converts VAST build stamps and semver strings into monotonic 4-part Store versions", () => {
    const first = formatStoreVersion("2026.12.05-141530");
    const later = formatStoreVersion("2026.12.05-141534");
    expect(first).toEqual({ semver: "2026.1205.25665", appxVersion: "2026.1205.25665.0" });
    expect(later).toEqual({ semver: "2026.1205.25667", appxVersion: "2026.1205.25667.0" });
    expect(formatStoreVersion("1.4.2")).toEqual({ semver: "1.4.2", appxVersion: "1.4.2.0" });
    expect(formatStoreVersion("2.0.10.0")).toEqual({ semver: "2.0.10", appxVersion: "2.0.10.0" });

    // Every segment fits Microsoft Store's 16-bit unsigned integer limit (0..65535).
    const maxOfDay = formatStoreVersion("2026.12.31-235959");
    const parts = maxOfDay.appxVersion.split(".").map(Number);
    expect(parts).toHaveLength(4);
    expect(parts[3]).toBe(0);
    for (const part of parts)
      expect(part).toBeLessThanOrEqual(65535);
  });

  it("writes a valid single-entry STORE ZIP archive containing the MSIX/AppX payload", async () => {
    const root = mkdtempSync(join(tmpdir(), "vast-msstore-zip-"));
    try {
      const pkgPath = join(root, "Vast 2026.1205.25665.appx");
      const zipPath = join(root, "upload.zip");
      const payload = Buffer.from("PK-fake-appx-binary-content-1234567890");
      writeFileSync(pkgPath, payload);

      const zipBytes = await writeStoredZipFile(pkgPath, "Vast 2026.1205.25665.appx", zipPath);
      const buf = readFileSync(zipPath);
      expect(zipBytes).toBe(buf.length);
      // Local file header signature (PK\x03\x04)
      expect(buf.readUInt32LE(0)).toBe(0x04034b50);
      // Method = 0 (STORE)
      expect(buf.readUInt16LE(8)).toBe(0);
      // Uncompressed and compressed sizes match payload
      expect(buf.readUInt32LE(18)).toBe(payload.length);
      expect(buf.readUInt32LE(22)).toBe(payload.length);
      // End of central directory signature (PK\x05\x06) at end - 22
      expect(buf.readUInt32LE(buf.length - 22)).toBe(0x06054b50);
      expect(buf.toString("utf8")).toContain("Vast 2026.1205.25665.appx");
      expect(buf.toString("utf8")).toContain("PK-fake-appx-binary-content-1234567890");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Microsoft Store OAuth2, preflight checks, and Partner Center publishing", () => {
  it("acquires an Entra ID OAuth2 token and redacts the client secret on failure", async () => {
    const requests: Array<{ url: string; body: string }> = [];
    const fetchOk = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), body: String(init?.body ?? "") });
      return new Response(JSON.stringify({ access_token: "eyJ-mock-token" }), { status: 200 });
    }) as unknown as typeof fetch;

    const token = await acquireMsStoreToken({
      tenantId: "11111111-2222-3333-4444-555555555555",
      clientId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      clientSecret: "super-secret-value-xyz",
      fetchImpl: fetchOk,
    });
    expect(token).toBe("eyJ-mock-token");
    expect(requests[0].url).toBe("https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/oauth2/token");
    expect(requests[0].body).toContain("grant_type=client_credentials");
    expect(requests[0].body).toContain("resource=https%3A%2F%2Fmanage.devcenter.microsoft.com");

    const fetchFail = vi.fn(async () =>
      new Response(JSON.stringify({ error_description: "Invalid secret super-secret-value-xyz" }), { status: 401 }),
    ) as unknown as typeof fetch;

    await expect(
      acquireMsStoreToken({
        tenantId: "11111111-2222-3333-4444-555555555555",
        clientId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        clientSecret: "super-secret-value-xyz",
        fetchImpl: fetchFail,
      }),
    ).rejects.toThrow("<secret>");
  });

  it("verifies tile assets, host OS, and optional live Partner Center read access in checkMicrosoftStoreSetup", async () => {
    const root = mkdtempSync(join(tmpdir(), "vast-msstore-check-"));
    try {
      const assets = join(root, "assets");
      seedTileAssets(root);
      const paths = {
        root,
        builds: join(root, "builds"),
        project: { title: "Vast", ident: "vast", org: "conna", file: join(root, "vast.project.json"), directory: root, assets },
      } as unknown as ProjectPaths;

      const fetchImpl = vi.fn(async (url: string | URL | Request) => {
        const href = String(url);
        if (href.includes("login.microsoftonline.com"))
          return new Response(JSON.stringify({ access_token: "tok-123" }), { status: 200 });
        return new Response(
          JSON.stringify({ primaryName: "Vast", pendingApplicationSubmission: { id: "sub-draft-9" } }),
          { status: 200 },
        );
      }) as unknown as typeof fetch;

      const checks = await checkMicrosoftStoreSetup(paths, makeMsStoreSettings(), "builds/vast/2026.12.05", {
        clientSecret: "secret-123",
        verifyApi: true,
        platform: "win32",
        fetchImpl,
      });

      expect(checks.find((c) => c.label === "Host OS")?.ok).toBe(true);
      expect(checks.find((c) => c.label === "MSIX Tile Assets")?.ok).toBe(true);
      expect(checks.find((c) => c.label === "Partner Center Access")?.detail).toContain('"Vast"');
      expect(checks.find((c) => c.label === "Pending Submission")?.detail).toContain("sub-draft-9");
      expect(msStorePublishSteps(makeMsStoreSettings(), false)).toHaveLength(5);
      expect(msStorePublishSteps(makeMsStoreSettings(), true)[4]).toContain("Commit");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("packages MSIX, zips, clones Partner Center submission, uploads to Azure Blob SAS, and leaves draft by default", async () => {
    const root = mkdtempSync(join(tmpdir(), "vast-msstore-pub-"));
    try {
      const assets = join(root, "assets");
      seedTileAssets(root);
      const clientDir = join(root, "client");
      const outDir = join(root, "msstore-out");
      mkdirSync(clientDir, { recursive: true });
      writeFileSync(join(clientDir, "index.html"), "<!doctype html>", "utf8");

      const commandCalls: Array<{ cmd: string; args: string[] }> = [];
      const command = vi.fn(async (cmd: string, args: string[]) => {
        commandCalls.push({ cmd, args });
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, "Vast 2026.1205.25665.appx"), Buffer.from("fake-msix-package-bytes"));
      });

      const apiCalls: Array<{ method: string; url: string; headers: Record<string, string>; body: unknown }> = [];
      const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const href = String(url);
        const method = init?.method ?? "GET";
        const headers = (init?.headers ?? {}) as Record<string, string>;
        apiCalls.push({ method, url: href, headers, body: init?.body });

        if (href.includes("login.microsoftonline.com"))
          return new Response(JSON.stringify({ access_token: "partner-token-abc" }), { status: 200 });
        if (method === "GET" && href.endsWith("/applications/9NBLGGH4R315"))
          return new Response(JSON.stringify({ id: "9NBLGGH4R315", pendingApplicationSubmission: null }), { status: 200 });
        if (method === "POST" && href.endsWith("/applications/9NBLGGH4R315/submissions")) {
          return new Response(
            JSON.stringify({
              id: "1152921505691000001",
              fileUploadUrl: "https://storeblob.blob.core.windows.net/upload/sub.zip?sig=sas123",
              applicationPackages: [{ fileName: "Vast 2026.1204.10000.appx", fileStatus: "Uploaded" }],
              listings: { "en-us": { baseListing: { title: "Vast" } } },
            }),
            { status: 201 },
          );
        }
        if (method === "PUT" && href.endsWith("/submissions/1152921505691000001"))
          return new Response(JSON.stringify({ id: "1152921505691000001" }), { status: 200 });
        if (method === "PUT" && href.startsWith("https://storeblob.blob.core.windows.net/"))
          return new Response("", { status: 201 });
        throw new Error(`Unexpected request: ${method} ${href}`);
      }) as unknown as typeof fetch;

      const paths = {
        root,
        builds: join(root, "builds"),
        project: { title: "Vast", ident: "vast", org: "conna", file: join(root, "vast.project.json"), directory: root, assets },
      } as unknown as ProjectPaths;

      const result = await publishMicrosoftStoreBuild({
        paths,
        msstore: makeMsStoreSettings(),
        clientSecret: "entra-secret-123",
        version: "2026.12.05-141530",
        clientDir,
        outDir,
        platform: "win32",
        commitSubmission: false,
        fetchImpl,
        command,
        log: () => {},
      });

      expect(result.applicationId).toBe("9NBLGGH4R315");
      expect(result.submissionId).toBe("1152921505691000001");
      expect(result.storeVersion).toBe("2026.1205.25665.0");
      expect(result.status).toBe("draft");
      expect(existsSync(result.zipPath)).toBe(true);

      // pack-desktop.mjs invoked with --msstore --dist and exact Partner Center identity flags.
      expect(commandCalls).toHaveLength(1);
      expect(commandCalls[0].args).toContain("--msstore");
      expect(commandCalls[0].args).toContain("--dist");
      expect(commandCalls[0].args).toContain("ConclaveGamesLtd.Vast");
      expect(commandCalls[0].args).toContain("2026.1205.25665");

      // Submission PUT marks old package PendingDelete, appends new package PendingUpload, and preserves listings.
      const putSub = apiCalls.find((c) => c.method === "PUT" && c.url.includes("/submissions/1152921505691000001"));
      const putJson = JSON.parse(String(putSub?.body)) as {
        applicationPackages: Array<{ fileName: string; fileStatus: string }>;
        listings: Record<string, unknown>;
      };
      expect(putJson.applicationPackages).toEqual([
        { fileName: "Vast 2026.1204.10000.appx", fileStatus: "PendingDelete" },
        { fileName: "Vast 2026.1205.25665.appx", fileStatus: "PendingUpload" },
      ]);
      expect(putJson.listings).toBeDefined();

      // Azure Blob SAS upload sends x-ms-blob-type: BlockBlob and never leaks the Entra Authorization header.
      const blobPut = apiCalls.find((c) => c.url.startsWith("https://storeblob.blob.core.windows.net/"));
      expect(blobPut?.headers["x-ms-blob-type"]).toBe("BlockBlob");
      expect(blobPut?.headers.Authorization).toBeUndefined();

      // Draft mode did not call /commit.
      expect(apiCalls.some((c) => c.url.endsWith("/commit"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("supports Package Flights, deleting pending drafts when replacePendingSubmission is enabled, and auto-committing", async () => {
    const root = mkdtempSync(join(tmpdir(), "vast-msstore-flight-"));
    try {
      const assets = join(root, "assets");
      seedTileAssets(root);
      const clientDir = join(root, "client");
      const outDir = join(root, "msstore-out");
      mkdirSync(clientDir, { recursive: true });
      writeFileSync(join(clientDir, "index.html"), "<!doctype html>", "utf8");

      const command = vi.fn(async () => {
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, "Vast 1.2.3.appx"), Buffer.from("fake-flight-msix"));
      });

      const calls: string[] = [];
      const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const href = String(url);
        const method = init?.method ?? "GET";
        calls.push(`${method} ${href}`);
        if (href.includes("login.microsoftonline.com"))
          return new Response(JSON.stringify({ access_token: "tok-flight" }), { status: 200 });
        if (method === "GET" && href.endsWith("/flights/flight-uuid-1"))
          return new Response(JSON.stringify({ flightId: "flight-uuid-1", pendingSubmission: { id: "old-draft-7" } }), { status: 200 });
        if (method === "DELETE" && href.endsWith("/flights/flight-uuid-1/submissions/old-draft-7"))
          return new Response(null, { status: 204 });
        if (method === "POST" && href.endsWith("/flights/flight-uuid-1/submissions")) {
          return new Response(
            JSON.stringify({
              id: "flight-sub-8",
              fileUploadUrl: "https://storeblob.blob.core.windows.net/flight.zip?sig=xyz",
              flightPackages: [],
            }),
            { status: 201 },
          );
        }
        if (method === "PUT" && href.endsWith("/flights/flight-uuid-1/submissions/flight-sub-8")) {
          const parsed = JSON.parse(String(init?.body)) as { flightPackages?: unknown[] };
          expect(parsed.flightPackages).toEqual([{ fileName: "Vast 1.2.3.appx", fileStatus: "PendingUpload" }]);
          return new Response(JSON.stringify({ id: "flight-sub-8" }), { status: 200 });
        }
        if (method === "PUT" && href.startsWith("https://storeblob.blob.core.windows.net/"))
          return new Response("", { status: 201 });
        if (method === "POST" && href.endsWith("/flights/flight-uuid-1/submissions/flight-sub-8/commit"))
          return new Response(JSON.stringify({ status: "CommitStarted" }), { status: 202 });
        throw new Error(`Unexpected request: ${method} ${href}`);
      }) as unknown as typeof fetch;

      const paths = {
        root,
        builds: join(root, "builds"),
        project: { title: "Vast", ident: "vast", org: "conna", file: join(root, "vast.project.json"), directory: root, assets },
      } as unknown as ProjectPaths;

      const result = await publishMicrosoftStoreBuild({
        paths,
        msstore: makeMsStoreSettings({ flightId: "flight-uuid-1", replacePendingSubmission: true }),
        clientSecret: "entra-secret-123",
        version: "1.2.3",
        clientDir,
        outDir,
        platform: "win32",
        commitSubmission: true,
        fetchImpl,
        command,
        log: () => {},
      });

      expect(result.status).toBe("committed");
      expect(result.flightId).toBe("flight-uuid-1");
      expect(calls.some((c) => c.includes("DELETE ") && c.endsWith("/submissions/old-draft-7"))).toBe(true);
      expect(calls.some((c) => c.includes("POST ") && c.endsWith("/submissions/flight-sub-8/commit"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses to overwrite an existing pending draft unless replacePendingSubmission is enabled", async () => {
    const root = mkdtempSync(join(tmpdir(), "vast-msstore-pending-"));
    try {
      const assets = join(root, "assets");
      seedTileAssets(root);
      const clientDir = join(root, "client");
      const outDir = join(root, "msstore-out");
      mkdirSync(clientDir, { recursive: true });
      writeFileSync(join(clientDir, "index.html"), "<!doctype html>", "utf8");

      const command = vi.fn(async () => {
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, "Vast 1.0.0.appx"), Buffer.from("fake-msix"));
      });

      const fetchImpl = vi.fn(async (url: string | URL | Request) => {
        if (String(url).includes("login.microsoftonline.com"))
          return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
        return new Response(JSON.stringify({ pendingApplicationSubmission: { id: "pending-42" } }), { status: 200 });
      }) as unknown as typeof fetch;

      const paths = {
        root,
        builds: join(root, "builds"),
        project: { title: "Vast", ident: "vast", org: "conna", file: join(root, "vast.project.json"), directory: root, assets },
      } as unknown as ProjectPaths;

      await expect(
        publishMicrosoftStoreBuild({
          paths,
          msstore: makeMsStoreSettings({ replacePendingSubmission: false }),
          clientSecret: "entra-secret-123",
          version: "1.0.0",
          clientDir,
          outDir,
          platform: "win32",
          fetchImpl,
          command,
          log: () => {},
        }),
      ).rejects.toThrow("pending-42");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reflects per-run includeMsStore and commitMsStore overrides in Full Deploy steps", () => {
    const settings = {
      cloudflare: {
        target: "workers",
        workerName: "vast",
        customDomain: "play.vastmmo.com",
        accountId: "acc",
        project: "",
        productionBranch: "main",
        previewBranch: "preview",
        siteUrl: "https://play.vastmmo.com",
        zoneId: "",
        keepPrevious: 2,
        publishDesktopOnDeploy: false,
        desktopBucket: "vast-downloads",
        desktopDomain: "",
        desktopInstallerName: "Vast-Setup.exe",
      },
      hasToken: true,
      host: {
        sshHost: "root@1.2.3.4",
        sshPort: 22,
        hostKeys: ["ssh-ed25519 AAAA"],
        service: "vast-server",
        releaseRoot: "/opt/vast-server",
        dataDir: "/var/lib/vast-server",
        healthUrl: "",
        countdownCommand: "",
        countdownSeconds: 60,
        keepReleases: 5,
        keepBackups: 20,
        runChecks: true,
        signalingHost: "game.vastmmo.com",
        nginx: "letsencrypt",
        letsEncryptEmail: "ops@vastmmo.com",
        originCertificate: "",
        gamePort: 7777,
        udpPortRange: "40000-42999",
        listenAddress: "127.0.0.1",
        trustProxy: true,
        allowedOrigins: ["https://play.vastmmo.com"],
        hasPrivateKey: true,
        manageHost: true,
        deployUser: "deploy",
        publicIp: "",
      },
      steam: {
        appId: 0,
        windowsDepotId: 0,
        macDepotId: 0,
        linuxDepotId: 0,
        branch: "",
        steamCmdPath: "",
        publishOnDeploy: false,
        promoteLiveOnDeploy: false,
        promoteLiveSteamId: "",
        hasBuildUsername: false,
        hasPublisherApiKey: false,
      },
      msstore: makeMsStoreSettings({ publishOnDeploy: false, commitSubmissionOnDeploy: false }),
      notes: [],
    } as DeploySettingsValues;

    expect(deploySteps(settings).some((s) => s.includes("Microsoft Store MSIX"))).toBe(false);
    expect(
      deploySteps(settings, { includeMsStore: true, commitMsStore: false }).some(
        (s) => s.includes("Microsoft Store MSIX") && s.includes("Partner Center draft"),
      ),
    ).toBe(true);
    expect(
      deploySteps(settings, { includeMsStore: true, commitMsStore: true }).some(
        (s) => s.includes("Microsoft Store MSIX") && s.includes("commit for certification"),
      ),
    ).toBe(true);
  });
});
