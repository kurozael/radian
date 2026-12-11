import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AssetIndex, checkAssetCase, isRuntimeAsset, normalizeAssetPath, serverAssetIndex } from "./asset-case.ts";
import { inspectBinary } from "./binary.ts";
import { lockfileIntegrity, sha512Integrity } from "./npm-package.ts";
import { archiveMode, archiveServer, serviceName, verifyServerArchive } from "./package-server.ts";
import { ELF_MACHINE_AARCH64, ELF_MACHINE_X86_64, PE_MACHINE_AMD64, serverTarget } from "./targets.ts";
import { directoryEntries, readTar, readTarGz, writeTarGz } from "./tar.ts";

let scratch = "";

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "vast-publish-test-"));
});

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

/** A minimal 64-bit little-endian ELF shared object: header, .dynstr, .dynamic (two DT_NEEDED) and .gnu.version_r. */
function fakeElf(machine: number, libs: string[], versions: Array<[string, string[]]>): Uint8Array {
  const strings = ["", ...libs, ...versions.map(([file]) => file), ...versions.flatMap(([, names]) => names)];
  const offsets = new Map<string, number>();
  let dynstr = "";
  for (const s of strings) {
    if (!offsets.has(s)) {
      offsets.set(s, dynstr.length);
      dynstr += `${s}\0`;
    }
  }

  const dynstrBytes = Buffer.from(dynstr, "latin1");
  const dynamic = Buffer.alloc((libs.length + 1) * 16);
  libs.forEach((lib, i) => {
    dynamic.writeBigInt64LE(1n, i * 16);
    dynamic.writeBigUInt64LE(BigInt(offsets.get(lib)!), i * 16 + 8);
  });

  const verneedParts: Buffer[] = [];
  versions.forEach(([file, names], i) => {
    const need = Buffer.alloc(16);
    need.writeUInt16LE(1, 0);
    need.writeUInt16LE(names.length, 2);
    need.writeUInt32LE(offsets.get(file)!, 4);
    need.writeUInt32LE(16, 8);
    need.writeUInt32LE(i === versions.length - 1 ? 0 : 16 + names.length * 16, 12);
    verneedParts.push(need);
    names.forEach((name, a) => {
      const aux = Buffer.alloc(16);
      aux.writeUInt32LE(offsets.get(name)!, 8);
      aux.writeUInt32LE(a === names.length - 1 ? 0 : 16, 12);
      verneedParts.push(aux);
    });
  });
  const verneed = Buffer.concat(verneedParts);

  const header = Buffer.alloc(64);
  header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  header.writeUInt16LE(3, 0x10);
  header.writeUInt16LE(machine, 0x12);
  const dynstrAt = 64;
  const dynamicAt = dynstrAt + dynstrBytes.length;
  const verneedAt = dynamicAt + dynamic.length;
  const shoff = verneedAt + verneed.length;
  header.writeBigUInt64LE(BigInt(shoff), 0x28);
  header.writeUInt16LE(64, 0x3a);
  header.writeUInt16LE(4, 0x3c);

  const section = (type: number, offset: number, size: number, link: number, info: number) => {
    const s = Buffer.alloc(64);
    s.writeUInt32LE(type, 4);
    s.writeBigUInt64LE(BigInt(offset), 0x18);
    s.writeBigUInt64LE(BigInt(size), 0x20);
    s.writeUInt32LE(link, 0x28);
    s.writeUInt32LE(info, 0x2c);
    return s;
  };

  return Buffer.concat([
    header,
    dynstrBytes,
    dynamic,
    verneed,
    section(0, 0, 0, 0, 0),
    section(3, dynstrAt, dynstrBytes.length, 0, 0),
    section(6, dynamicAt, dynamic.length, 1, 0),
    section(0x6ffffffe, verneedAt, verneed.length, 1, versions.length),
  ]);
}

describe("tar", () => {
  it("round-trips files, folders, explicit modes and long or non-ASCII paths", async () => {
    const dir = join(scratch, "tree");
    const deep = `${"a".repeat(60)}/${"b".repeat(60)}/${"c".repeat(60)}`;
    await mkdir(join(dir, ...deep.split("/")), { recursive: true });
    await writeFile(join(dir, "start-server.sh"), "#!/bin/sh\necho hi\n");
    await writeFile(join(dir, ...deep.split("/"), "file.json"), "{}");
    await writeFile(join(dir, "ümlaut.txt"), "x".repeat(1000));

    const archive = join(scratch, "tree.tar.gz");
    await writeTarGz(archive, await directoryEntries(dir, "root", archiveMode, 1_700_000_000));
    const entries = await readTarGz(archive);
    const byPath = new Map(entries.map((e) => [e.path, e]));

    expect(byPath.get("root")?.type).toBe("directory");
    expect(byPath.get("root")?.mode).toBe(0o755);
    expect(byPath.get("root/start-server.sh")?.mode).toBe(0o755);
    expect(Buffer.from(byPath.get("root/start-server.sh")!.data).toString()).toBe("#!/bin/sh\necho hi\n");
    expect(byPath.get(`root/${deep}/file.json`)?.mode).toBe(0o644);
    expect(byPath.get("root/ümlaut.txt")?.data.length).toBe(1000);
  });

  it("rejects a corrupt header instead of returning garbage", () => {
    const bytes = Buffer.alloc(1024);
    bytes.write("name", 0);
    bytes.write("0000777\0", 148);
    expect(() => readTar(bytes)).toThrow(/Corrupt tar header/);
  });

  it("verifies a server archive's layout and modes", async () => {
    const dir = join(scratch, "server");
    await mkdir(join(dir, "assets"), { recursive: true });
    await writeFile(join(dir, "start-server.sh"), "#!/bin/sh\n");
    await writeFile(join(dir, "main.js"), "export {};\n");
    await writeFile(join(dir, "assets", "a.json"), "{}");
    const archive = join(scratch, "server.tar.gz");
    await archiveServer(dir, archive, "game-server");

    const good = await verifyServerArchive(archive, "game-server", dir);
    expect(good.errors).toEqual([]);

    // A script archived without its executable bit, as a plain Windows copy would leave it.
    const bad = join(scratch, "bad.tar.gz");
    await writeTarGz(bad, await directoryEntries(dir, "game-server", () => 0o644, 0));
    const report = await verifyServerArchive(bad, "game-server", dir);
    expect(report.errors.some((e) => e.includes("start-server.sh") && e.includes("755"))).toBe(true);
  });
});

describe("binary inspection", () => {
  it("reads machine, needed libraries and the newest glibc symbol version from an ELF", () => {
    const elf = fakeElf(ELF_MACHINE_X86_64, ["libm.so.6", "libc.so.6"], [["libc.so.6", ["GLIBC_2.2.5", "GLIBC_2.30", "GLIBC_2.17"]], ["libm.so.6", ["GLIBC_2.29"]]]);
    const info = inspectBinary(elf);
    expect(info.format).toBe("elf");
    expect(info.is64LittleEndian).toBe(true);
    expect(info.machine).toBe(ELF_MACHINE_X86_64);
    expect(info.needed).toEqual(["libm.so.6", "libc.so.6"]);
    expect(info.requiredVersions.GLIBC).toBe("2.30");
  });

  it("tells musl, arm64, PE and non-binaries apart", () => {
    expect(inspectBinary(fakeElf(ELF_MACHINE_X86_64, ["libc.musl-x86_64.so.1"], [])).needed).toEqual(["libc.musl-x86_64.so.1"]);
    expect(inspectBinary(fakeElf(ELF_MACHINE_AARCH64, [], [])).machine).toBe(ELF_MACHINE_AARCH64);

    const pe = Buffer.alloc(256);
    pe.write("MZ", 0, "latin1");
    pe.writeUInt32LE(128, 0x3c);
    pe.write("PE\0\0", 128, "latin1");
    pe.writeUInt16LE(PE_MACHINE_AMD64, 132);
    expect(inspectBinary(pe)).toMatchObject({ format: "pe", machine: PE_MACHINE_AMD64 });

    expect(inspectBinary(Buffer.from("x".repeat(100))).format).toBe("unknown");
  });

  it("matches the cached linux-x64 node-datachannel binary when one has been published", async () => {
    const file = join(process.cwd(), ".cache", "native-packages", "node-datachannel+linux-x64-gnu-0.33.7", "node_datachannel.node");
    if (!existsSync(file))
      return;

    const info = inspectBinary(await readFile(file));
    const target = serverTarget("linux-x64");
    expect(info.format).toBe(target.binaryFormat);
    expect(info.machine).toBe(target.machine);
    expect(info.needed).toContain("libc.so.6");
  });
});

describe("asset case", () => {
  it("normalizes like ResourceLibrary", () => {
    expect(normalizeAssetPath("\\Models\\Ship.VMDL")).toBe("models/ship.model");
    expect(normalizeAssetPath("/sound/a.vsnd")).toBe("sound/a.wav");
    expect(isRuntimeAsset(".import-report.json")).toBe(false);
    expect(isRuntimeAsset("manifest.json")).toBe(false);
    expect(isRuntimeAsset("config/manifest.json")).toBe(true);
  });

  it("finds names that are not lowercase and references that only resolve case-insensitively", async () => {
    const assets = join(scratch, "assets");
    await mkdir(join(assets, "models"), { recursive: true });
    await mkdir(join(assets, "prefabs"), { recursive: true });
    await writeFile(join(assets, "models", "Ship.model"), "{}");
    await writeFile(join(assets, "models", "rock.model"), "{}");
    await writeFile(join(assets, "prefabs", "a.prefab"), JSON.stringify({ Model: "models/ship.vmdl", Other: "models/rock.model", Gone: "models/none.model", Text: "not a path" }));

    const report = await checkAssetCase(assets);
    expect(report.uppercaseNames).toEqual(["models/Ship.model"]);
    expect(report.caseMismatches).toEqual([{ from: "prefabs/a.prefab", reference: "models/ship.vmdl", normalized: "models/ship.model", actual: "models/Ship.model" }]);
    expect(report.missing.map((m) => m.normalized)).toEqual(["models/none.model"]);
    expect(report.references).toBe(3);

    expect(new AssetIndex(["a/b.prefab"]).resolve("A/B.prefab").status).toBe("ok");
  });

  it("indexes every asset for the server, from the importer's manifest without its source, else from the folder", async () => {
    const assets = join(scratch, "index-assets");
    await mkdir(join(assets, "ui", "characters"), { recursive: true });
    await writeFile(join(assets, "ui", "characters", "ada.png"), "png");
    await writeFile(join(assets, ".import-report.json"), "{}");
    expect(JSON.parse(await serverAssetIndex(assets))).toEqual({ version: 1, assets: ["ui/characters/ada.png"] });

    await writeFile(join(assets, "manifest.json"), JSON.stringify({ source: "C:/somewhere/vast", assets: [{ path: "localization/en/ui.json", source: "Localization/en/ui.json" }, "ui/characters/ada.png", { path: ".hidden.json" }] }));
    const index = await serverAssetIndex(assets);
    expect(JSON.parse(index)).toEqual({ version: 1, assets: ["localization/en/ui.json", "ui/characters/ada.png"] });
    expect(index).not.toContain("somewhere");
  });
});

describe("packaging helpers", () => {
  it("hashes like npm and reads lockfile integrity", async () => {
    expect(sha512Integrity(Buffer.from("abc"))).toBe("sha512-3a81oZNherrMQXNJriBBMRLm+k6JqX6iCp7u5ktV05ohkpkqJ0/BqDa6PCOj/uu9RU1EI2Q86A4qmslPpUyknw==");

    const lock = join(scratch, "package-lock.json");
    await writeFile(lock, JSON.stringify({ packages: { "node_modules/@x/y": { version: "1.2.3", integrity: "sha512-abc" }, "node_modules/z/node_modules/w": { version: "2.0.0", integrity: "sha512-def" } } }));
    expect(await lockfileIntegrity(lock, "@x/y", "1.2.3")).toBe("sha512-abc");
    expect(await lockfileIntegrity(lock, "w", "2.0.0")).toBe("sha512-def");
    expect(await lockfileIntegrity(lock, "@x/y", "9.9.9")).toBeNull();
  });

  it("names services safely and knows every target", () => {
    expect(serviceName("vast")).toBe("vast-server");
    expect(serviceName("My Game!")).toBe("my-game-server");
    expect(() => serverTarget("darwin-arm64")).toThrow(/linux-x64/);
  });
});
