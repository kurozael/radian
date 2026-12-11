/** What a native binary's headers say about where it can load. */
export interface BinaryInfo {
  /** Executable format; "unknown" for anything that is not a native binary. */
  format: "elf" | "pe" | "macho" | "unknown";
  /** ELF class (64-bit) and data encoding (little-endian) both as expected for x64/arm64. */
  is64LittleEndian: boolean;
  /** ELF `e_machine` or PE `Machine`; 0 when unknown. */
  machine: number;
  /** ELF shared libraries the binary needs (`DT_NEEDED`), e.g. `libc.so.6`. */
  needed: string[];
  /** Highest symbol version required per versioned library, e.g. `{ GLIBC: "2.28", GLIBCXX: "3.4.25" }`. */
  requiredVersions: Record<string, string>;
}

/** ELF section type of the dynamic section. */
const SHT_DYNAMIC = 6;

/** ELF section type of the GNU version-needs table. */
const SHT_GNU_VERNEED = 0x6ffffffe;

/** Dynamic tag naming a needed library. */
const DT_NEEDED = 1;

/** A NUL-terminated string at `offset` in `bytes`. */
function cString(bytes: Uint8Array, offset: number): string {
  let end = offset;
  while (end < bytes.length && bytes[end] !== 0)
    end++;

  return Buffer.from(bytes.subarray(offset, end)).toString("latin1");
}

/** Compare dotted version strings numerically (2.34 > 2.4). */
function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0)
      return d;
  }

  return 0;
}

/** Read the dynamic dependencies and symbol versions of a 64-bit little-endian ELF image. */
function inspectElf64(bytes: Uint8Array, info: BinaryInfo): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const shoff = Number(view.getBigUint64(0x28, true));
  const shentsize = view.getUint16(0x3a, true);
  const shnum = view.getUint16(0x3c, true);
  if (!shoff || shentsize < 64 || shoff + shentsize * shnum > bytes.length)
    return;

  const section = (index: number) => {
    const at = shoff + index * shentsize;
    return {
      type: view.getUint32(at + 4, true),
      offset: Number(view.getBigUint64(at + 0x18, true)),
      size: Number(view.getBigUint64(at + 0x20, true)),
      link: view.getUint32(at + 0x28, true),
      info: view.getUint32(at + 0x2c, true),
    };
  };

  for (let i = 0; i < shnum; i++) {
    const s = section(i);
    if (s.offset + s.size > bytes.length)
      continue;

    const strings = section(s.link);
    if (s.type === SHT_DYNAMIC) {
      for (let at = s.offset; at + 16 <= s.offset + s.size; at += 16) {
        const tag = Number(view.getBigInt64(at, true));
        if (tag === 0)
          break;

        if (tag === DT_NEEDED)
          info.needed.push(cString(bytes, strings.offset + Number(view.getBigUint64(at + 8, true))));
      }
    } else if (s.type === SHT_GNU_VERNEED) {
      // Elf64_Verneed { vn_version u16, vn_cnt u16, vn_file u32, vn_aux u32, vn_next u32 } then Elf64_Vernaux
      // { vna_hash u32, vna_flags u16, vna_other u16, vna_name u32, vna_next u32 } chains.
      let need = s.offset;
      for (let n = 0; n < s.info && need + 16 <= bytes.length; n++) {
        let aux = need + view.getUint32(need + 8, true);
        for (let a = 0; a < view.getUint16(need + 2, true) && aux + 16 <= bytes.length; a++) {
          const name = cString(bytes, strings.offset + view.getUint32(aux + 8, true));
          const match = /^([A-Z_]+?)_(\d+(?:\.\d+)*)$/.exec(name);
          if (match && (!info.requiredVersions[match[1]] || compareVersions(match[2], info.requiredVersions[match[1]]) > 0))
            info.requiredVersions[match[1]] = match[2];

          const next = view.getUint32(aux + 12, true);
          if (!next)
            break;

          aux += next;
        }

        const next = view.getUint32(need + 12, true);
        if (!next)
          break;

        need += next;
      }
    }
  }
}

/**
 * Identify a native binary from its headers: ELF (Linux), PE (Windows) or Mach-O (macOS), its machine type and, for
 * ELF, the shared libraries and symbol versions it needs - enough to tell a glibc build from a musl one and to know
 * the oldest glibc it loads on, without running it.
 */
export function inspectBinary(bytes: Uint8Array): BinaryInfo {
  const info: BinaryInfo = { format: "unknown", is64LittleEndian: false, machine: 0, needed: [], requiredVersions: {} };
  if (bytes.length < 64)
    return info;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) {
    info.format = "elf";
    info.is64LittleEndian = bytes[4] === 2 && bytes[5] === 1;
    info.machine = bytes[5] === 1 ? view.getUint16(0x12, true) : view.getUint16(0x12, false);
    if (info.is64LittleEndian)
      inspectElf64(bytes, info);

    return info;
  }

  if (bytes[0] === 0x4d && bytes[1] === 0x5a) {
    const pe = view.getUint32(0x3c, true);
    if (pe + 6 <= bytes.length && view.getUint32(pe, false) === 0x50450000) {
      info.format = "pe";
      info.is64LittleEndian = true;
      info.machine = view.getUint16(pe + 4, true);
    }

    return info;
  }

  const magic = view.getUint32(0, false);
  if (magic === 0xfeedfacf || magic === 0xcffaedfe || magic === 0xcafebabe || magic === 0xfeedface || magic === 0xcefaedfe)
    info.format = "macho";

  return info;
}
