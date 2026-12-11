import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DESKTOP_MANIFEST_NAME,
  isAllowedUpdateUrl,
  parseDesktopManifest,
  planUpdate,
  resolveManifestTarget,
  syncClient,
  type DesktopManifest,
} from "./updater.ts";

/** Build a valid manifest + mock fetch responder from an in-memory file map. */
function makeRemoteServer(build: string, files: Record<string, string>) {
  const entries = Object.entries(files).map(([rel, content]) => {
    const data = Buffer.from(content, "utf8");
    return {
      path: rel,
      bytes: data.byteLength,
      sha256: createHash("sha256").update(data).digest("hex"),
    };
  });
  const manifest: DesktopManifest = { version: 1, build, title: "Vast", files: entries };
  const requests: string[] = [];

  const fetchImpl: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input.toString();
    const pathname = new URL(url).pathname.replace(/^\/+/, "");
    requests.push(pathname);
    if (pathname === DESKTOP_MANIFEST_NAME)
      return new Response(JSON.stringify(manifest), { status: 200, headers: { "Content-Type": "application/json" } });
    if (Object.prototype.hasOwnProperty.call(files, pathname))
      return new Response(files[pathname], { status: 200 });
    return new Response("Not Found", { status: 404 });
  };

  return { manifest, requests, fetchImpl };
}

describe("desktop updater", () => {
  it("rejects path traversal and malformed manifests", () => {
    expect(resolveManifestTarget("/root/client", "../evil.txt")).toBeNull();
    expect(resolveManifestTarget("/root/client", "/abs/path.js")).toBeNull();
    expect(resolveManifestTarget("/root/client", "assets\\win.js")).toBeNull();
    expect(resolveManifestTarget("/root/client", "assets/ok.js")).toBe(path.resolve("/root/client", "assets", "ok.js"));
    expect(() => parseDesktopManifest({ version: 2, build: "1", files: [] })).toThrow();
    expect(() => parseDesktopManifest({ version: 1, build: "1", files: [{ path: "../bad", bytes: 1, sha256: "0".repeat(64) }] })).toThrow();
  });

  it("downloads full install, then incrementally patches changed files and deletes obsolete ones", async () => {
    const installDir = mkdtempSync(path.join(tmpdir(), "vast-updater-"));
    try {
      // Initial sync: downloads all 3 files.
      const v1 = makeRemoteServer("2026.01.01-000001", {
        "index.html": "<html>v1</html>",
        "static/app-aaa.js": "console.log('v1');",
        "assets/logo.png": "same-logo-bytes",
      });
      const r1 = await syncClient({ updateUrl: "https://play.example.com", installDir, fetchImpl: v1.fetchImpl });
      expect(r1).toEqual({
        clientDir: installDir,
        build: "2026.01.01-000001",
        offline: false,
        updated: true,
        downloadedFiles: 3,
        deletedFiles: 0,
      });
      expect(readFileSync(path.join(installDir, "index.html"), "utf8")).toBe("<html>v1</html>");

      // Re-sync same build: 0 downloads, only manifest check.
      const v1Again = makeRemoteServer("2026.01.01-000001", {
        "index.html": "<html>v1</html>",
        "static/app-aaa.js": "console.log('v1');",
        "assets/logo.png": "same-logo-bytes",
      });
      const r2 = await syncClient({ updateUrl: "https://play.example.com", installDir, fetchImpl: v1Again.fetchImpl });
      expect(r2.updated).toBe(false);
      expect(r2.downloadedFiles).toBe(0);
      expect(v1Again.requests).toEqual([DESKTOP_MANIFEST_NAME]);

      // Patch to v2: logo unchanged (skipped), index changed, old chunk removed, new chunk added.
      const v2 = makeRemoteServer("2026.01.02-000002", {
        "index.html": "<html>v2</html>",
        "static/app-bbb.js": "console.log('v2');",
        "assets/logo.png": "same-logo-bytes",
      });
      const r3 = await syncClient({ updateUrl: "https://play.example.com", installDir, fetchImpl: v2.fetchImpl });
      expect(r3.updated).toBe(true);
      expect(r3.downloadedFiles).toBe(2);
      expect(r3.deletedFiles).toBe(1);
      expect(v2.requests).not.toContain("assets/logo.png");
      expect(existsSync(path.join(installDir, "static", "app-aaa.js"))).toBe(false);
      expect(readFileSync(path.join(installDir, "static", "app-bbb.js"), "utf8")).toBe("console.log('v2');");
    } finally {
      rmSync(installDir, { recursive: true, force: true });
    }
  });

  it("refuses corrupted downloads without overwriting the local file or manifest", async () => {
    const installDir = mkdtempSync(path.join(tmpdir(), "vast-updater-bad-"));
    try {
      const good = makeRemoteServer("1", { "index.html": "<html>good</html>" });
      await syncClient({ updateUrl: "https://play.example.com", installDir, fetchImpl: good.fetchImpl });

      const v2 = makeRemoteServer("2", { "index.html": "<html>expected</html>" });
      const corruptedFetch: typeof fetch = async (input) => {
        const pathname = new URL(String(input)).pathname.replace(/^\/+/, "");
        if (pathname === DESKTOP_MANIFEST_NAME)
          return v2.fetchImpl(input);
        return new Response("<html>tampered</html>", { status: 200 });
      };

      await expect(syncClient({ updateUrl: "https://play.example.com", installDir, fetchImpl: corruptedFetch })).rejects.toThrow(/Checksum mismatch/);
      expect(readFileSync(path.join(installDir, "index.html"), "utf8")).toBe("<html>good</html>");
    } finally {
      rmSync(installDir, { recursive: true, force: true });
    }
  });

  it("falls back to an installed or bundled copy when offline", async () => {
    const installDir = mkdtempSync(path.join(tmpdir(), "vast-updater-off-"));
    const fallbackDir = mkdtempSync(path.join(tmpdir(), "vast-updater-fb-"));
    try {
      writeFileSync(path.join(fallbackDir, "index.html"), "<html>bundled</html>");
      const failingFetch: typeof fetch = async () => {
        throw new Error("ENOTFOUND");
      };

      // Nothing in installDir yet: falls back to bundled copy.
      const res1 = await syncClient({
        updateUrl: "https://play.example.com",
        installDir,
        fallbackClientDir: fallbackDir,
        fetchImpl: failingFetch,
      });
      expect(res1.offline).toBe(true);
      expect(res1.clientDir).toBe(fallbackDir);

      // Once installDir has index.html: prefers installDir over bundled copy.
      writeFileSync(path.join(installDir, "index.html"), "<html>synced</html>");
      const plan = planUpdate({ version: 1, build: "1", files: [] }, installDir, null);
      expect(plan.upToDate).toBe(false);
      const res2 = await syncClient({
        updateUrl: "https://play.example.com",
        installDir,
        fallbackClientDir: fallbackDir,
        fetchImpl: failingFetch,
      });
      expect(res2.offline).toBe(true);
      expect(res2.clientDir).toBe(installDir);
    } finally {
      rmSync(installDir, { recursive: true, force: true });
      rmSync(fallbackDir, { recursive: true, force: true });
    }
  });

  it("retries transient 503 failures and downloads largest files first", async () => {
    const installDir = mkdtempSync(path.join(tmpdir(), "vast-updater-retry-"));
    try {
      const server = makeRemoteServer("2026.02.01-000001", {
        "small.txt": "hi",
        "large.bin": "x".repeat(512),
      });
      let flakyAttempts = 0;
      const order: string[] = [];
      const flakyFetch: typeof fetch = async (input, init) => {
        const pathname = new URL(String(input)).pathname.replace(/^\/+/, "");
        if (pathname !== DESKTOP_MANIFEST_NAME)
          order.push(pathname);
        if (pathname === "large.bin" && flakyAttempts++ === 0)
          return new Response("busy", { status: 503 });
        return server.fetchImpl(input, init);
      };

      const res = await syncClient({
        updateUrl: "https://play.example.com",
        installDir,
        concurrency: 1,
        fetchImpl: flakyFetch,
      });

      expect(res.downloadedFiles).toBe(2);
      expect(order[0]).toBe("large.bin");
      expect(readFileSync(path.join(installDir, "large.bin"), "utf8")).toHaveLength(512);
    } finally {
      rmSync(installDir, { recursive: true, force: true });
    }
  });
});

describe("isAllowedUpdateUrl", () => {
  it("accepts https origins and plain http only on this machine", () => {
    expect(isAllowedUpdateUrl("https://play.example.com")).toBe(true);
    expect(isAllowedUpdateUrl("https://play.example.com/builds/1")).toBe(true);
    expect(isAllowedUpdateUrl("http://localhost:8788")).toBe(true);
    expect(isAllowedUpdateUrl("http://127.0.0.1:8788")).toBe(true);
    expect(isAllowedUpdateUrl("http://play.example.com")).toBe(false);
    expect(isAllowedUpdateUrl("http://10.0.0.5")).toBe(false);
    expect(isAllowedUpdateUrl("https://user:pw@play.example.com")).toBe(false);
    expect(isAllowedUpdateUrl("ftp://play.example.com")).toBe(false);
    expect(isAllowedUpdateUrl("not a url")).toBe(false);
  });

  it("makes syncClient refuse a plain-http update server before any request", async () => {
    const installDir = mkdtempSync(path.join(tmpdir(), "vast-updater-http-"));
    try {
      const remote = makeRemoteServer("v1", { "index.html": "<html>" });
      await expect(syncClient({ updateUrl: "http://play.example.com", installDir, fetchImpl: remote.fetchImpl })).rejects.toThrow(/https/);
      expect(remote.requests).toEqual([]);
    } finally {
      rmSync(installDir, { recursive: true, force: true });
    }
  });
});
