/** A platform a dedicated server can be published for. */
export type ServerTargetId = "linux-x64" | "linux-arm64" | "linux-x64-musl" | "win32-x64";

/** What publishing for one platform needs to know. */
export interface ServerTarget {
  /** Identifier used on the command line, in build.json and in the published package.json. */
  readonly id: ServerTargetId;
  /** Label for the editor's Publish menu. */
  readonly label: string;
  /** The `process.platform` the published server runs on. */
  readonly platform: "linux" | "win32";
  /** The `process.arch` the published server runs on. */
  readonly arch: "x64" | "arm64";
  /** The C library a Linux build links against; null for Windows. */
  readonly libc: "glibc" | "musl" | null;
  /** The node-datachannel prebuilt package that carries this platform's native binary. */
  readonly dataChannelPackage: string;
  /** Binary format of the platform's native modules. */
  readonly binaryFormat: "elf" | "pe";
  /** Machine field of the native modules: ELF `e_machine` or PE `Machine`. */
  readonly machine: number;
  /** Official Node image the generated Dockerfile builds on; null where Docker images do not apply. */
  readonly dockerImage: string | null;
}

/** ELF `e_machine` for x86-64. */
export const ELF_MACHINE_X86_64 = 62;

/** ELF `e_machine` for AArch64. */
export const ELF_MACHINE_AARCH64 = 183;

/** PE `Machine` for x64 (AMD64). */
export const PE_MACHINE_AMD64 = 0x8664;

/** The Node major version published servers are built and tested for (the current LTS). */
export const RECOMMENDED_NODE_MAJOR = 24;

/** Every platform Publish can target, the default first. */
export const SERVER_TARGETS: readonly ServerTarget[] = [
  {
    id: "linux-x64",
    label: "Linux x64",
    platform: "linux",
    arch: "x64",
    libc: "glibc",
    dataChannelPackage: "@node-datachannel/linux-x64-gnu",
    binaryFormat: "elf",
    machine: ELF_MACHINE_X86_64,
    dockerImage: `node:${RECOMMENDED_NODE_MAJOR}-bookworm-slim`,
  },
  {
    id: "linux-arm64",
    label: "Linux ARM64",
    platform: "linux",
    arch: "arm64",
    libc: "glibc",
    dataChannelPackage: "@node-datachannel/linux-arm64-gnu",
    binaryFormat: "elf",
    machine: ELF_MACHINE_AARCH64,
    dockerImage: `node:${RECOMMENDED_NODE_MAJOR}-bookworm-slim`,
  },
  {
    id: "linux-x64-musl",
    label: "Linux x64 (musl, Alpine)",
    platform: "linux",
    arch: "x64",
    libc: "musl",
    dataChannelPackage: "@node-datachannel/linux-x64-musl",
    binaryFormat: "elf",
    machine: ELF_MACHINE_X86_64,
    dockerImage: `node:${RECOMMENDED_NODE_MAJOR}-alpine`,
  },
  {
    id: "win32-x64",
    label: "Windows x64",
    platform: "win32",
    arch: "x64",
    libc: null,
    dataChannelPackage: "@node-datachannel/win32-x64-msvc",
    binaryFormat: "pe",
    machine: PE_MACHINE_AMD64,
    dockerImage: null,
  },
];

/** The target Publish uses when none is chosen: the usual dedicated-server host. */
export const DEFAULT_SERVER_TARGET: ServerTargetId = "linux-x64";

/** The target named `id`. Throws, listing the valid ones, for anything else. */
export function serverTarget(id: string): ServerTarget {
  const target = SERVER_TARGETS.find((t) => t.id === id);
  if (!target)
    throw new Error(`Unknown server target "${id}" - expected one of ${SERVER_TARGETS.map((t) => t.id).join(", ")}`);

  return target;
}

/** The target matching the running process, or null when Publish has no target for it (macOS, say). */
export function currentServerTarget(): ServerTarget | null {
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
  const libc = process.platform === "linux" ? (report?.header?.glibcVersionRuntime ? "glibc" : "musl") : null;
  return SERVER_TARGETS.find((t) => t.platform === process.platform && t.arch === process.arch && t.libc === libc) ?? null;
}
