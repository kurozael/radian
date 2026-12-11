import { createReadStream, createWriteStream } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip, gunzipSync } from "node:zlib";

/** One entry read from a tar archive. */
export interface TarEntry {
  /** Path inside the archive, forward slashes, without a trailing slash. */
  path: string;
  /** Regular file or directory; links and devices are reported as "other" and carry no data. */
  type: "file" | "directory" | "other";
  /** Permission bits (e.g. 0o755). */
  mode: number;
  /** File contents (empty for anything but files). */
  data: Uint8Array;
}

/** One entry to write with {@link writeTarGz}. */
export interface TarSource {
  /** Path inside the archive, forward slashes. */
  path: string;
  /** Regular file or directory. */
  type: "file" | "directory";
  /** Permission bits stored in the archive. */
  mode: number;
  /** Modification time, seconds since the epoch. */
  mtime: number;
  /** File on disk to stream the contents from (files only). */
  file?: string;
  /** File size in bytes (files only). */
  size?: number;
}

/** Tar block size. */
const BLOCK = 512;

/** Read a NUL-terminated ASCII field. */
function field(header: Uint8Array, offset: number, length: number): string {
  const bytes = header.subarray(offset, offset + length);
  const end = bytes.indexOf(0);
  return Buffer.from(end < 0 ? bytes : bytes.subarray(0, end)).toString("utf8");
}

/** Read an octal numeric field. */
function octal(header: Uint8Array, offset: number, length: number): number {
  const text = field(header, offset, length).trim();
  return text ? parseInt(text, 8) : 0;
}

/** Parse PAX extended-header records ("<len> key=value\n", where len counts bytes, not characters). */
function paxRecords(data: Uint8Array): Map<string, string> {
  const records = new Map<string, string>();
  const bytes = Buffer.from(data);
  let at = 0;
  while (at < bytes.length) {
    const space = bytes.indexOf(0x20, at);
    const length = space < 0 ? NaN : parseInt(bytes.toString("ascii", at, space), 10);
    if (!(length > 0) || at + length > bytes.length)
      break;

    const record = bytes.toString("utf8", space + 1, at + length - 1);
    const equals = record.indexOf("=");
    if (equals > 0)
      records.set(record.slice(0, equals), record.slice(equals + 1));

    at += length;
  }

  return records;
}

/**
 * Parse an uncompressed tar archive (ustar, PAX and GNU long names - what npm and our own writer produce). Header
 * checksums are verified; a corrupt archive throws rather than yielding garbage.
 */
export function readTar(archive: Uint8Array): TarEntry[] {
  const entries: TarEntry[] = [];
  let at = 0;
  let longPath: string | null = null;

  while (at + BLOCK <= archive.length) {
    const header = archive.subarray(at, at + BLOCK);
    if (header.every((b) => b === 0))
      break;

    let sum = 0;
    for (let i = 0; i < BLOCK; i++)
      sum += i >= 148 && i < 156 ? 32 : header[i];

    if (sum !== octal(header, 148, 8))
      throw new Error(`Corrupt tar header at byte ${at}`);

    const size = octal(header, 124, 12);
    const typeflag = String.fromCharCode(header[156] || 48);
    const data = archive.subarray(at + BLOCK, at + BLOCK + size);
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;

    if (typeflag === "x") {
      longPath = paxRecords(data).get("path") ?? longPath;
      continue;
    }

    if (typeflag === "L") {
      longPath = field(data, 0, data.length);
      continue;
    }

    if (typeflag === "g")
      continue;

    const prefix = field(header, 345, 155);
    const name = longPath ?? (prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100));
    longPath = null;

    const type = typeflag === "0" || typeflag === "7" ? "file" : typeflag === "5" ? "directory" : "other";
    entries.push({ path: name.replace(/\/+$/, ""), type, mode: octal(header, 100, 8) & 0o7777, data: type === "file" ? data : new Uint8Array(0) });
  }

  return entries;
}

/** Read and parse a gzip-compressed tar archive. */
export async function readTarGz(file: string): Promise<TarEntry[]> {
  return readTar(gunzipSync(await readFile(file)));
}

/** Write an ASCII/UTF-8 string into a header field. */
function writeField(header: Buffer, offset: number, length: number, value: string): void {
  header.write(value, offset, length, "utf8");
}

/** Write an octal numeric field, zero-padded and NUL-terminated. */
function writeOctal(header: Buffer, offset: number, length: number, value: number): void {
  header.write(`${value.toString(8).padStart(length - 1, "0")}\0`, offset, length, "ascii");
}

/** A PAX extended header carrying `path`, for names that do not fit ustar's name/prefix fields. */
function paxHeader(path: string, mtime: number): Buffer {
  const body = (key: string, value: string): string => {
    const text = ` ${key}=${value}\n`;
    let length = Buffer.byteLength(text);
    while (Buffer.byteLength(`${length}${text}`) !== length)
      length = Buffer.byteLength(`${length}${text}`);

    return `${length}${text}`;
  };

  const data = Buffer.from(body("path", path), "utf8");
  const header = ustarHeader({ name: "PaxHeader", prefix: "", type: "x", mode: 0o644, size: data.length, mtime });
  return Buffer.concat([header, data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK)]);
}

/** One ustar header block. */
function ustarHeader(entry: { name: string; prefix: string; type: string; mode: number; size: number; mtime: number }): Buffer {
  const header = Buffer.alloc(BLOCK);
  writeField(header, 0, 100, entry.name);
  writeOctal(header, 100, 8, entry.mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, entry.size);
  writeOctal(header, 136, 12, Math.max(0, Math.floor(entry.mtime)));
  header.fill(32, 148, 156);
  writeField(header, 156, 1, entry.type);
  writeField(header, 257, 6, "ustar");
  writeField(header, 263, 2, "00");
  writeField(header, 265, 32, "root");
  writeField(header, 297, 32, "root");
  writeField(header, 345, 155, entry.prefix);

  let sum = 0;
  for (const byte of header)
    sum += byte;

  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

/** Header block(s) for one entry: plain ustar when the path fits, otherwise a PAX path record first. */
function headerFor(source: TarSource): Buffer {
  const path = source.type === "directory" ? `${source.path.replace(/\/+$/, "")}/` : source.path;
  const type = source.type === "directory" ? "5" : "0";
  const size = source.type === "file" ? (source.size ?? 0) : 0;
  const ascii = Buffer.byteLength(path) === path.length;

  if (ascii && path.length <= 100)
    return ustarHeader({ name: path, prefix: "", type, mode: source.mode, size, mtime: source.mtime });

  // ustar splits long paths at a slash into a 155-byte prefix and a 100-byte name.
  const split = path.lastIndexOf("/", path.length - 2);
  if (ascii && split > 0 && split <= 155 && path.length - split - 1 <= 100)
    return ustarHeader({ name: path.slice(split + 1), prefix: path.slice(0, split), type, mode: source.mode, size, mtime: source.mtime });

  return Buffer.concat([paxHeader(path, source.mtime), ustarHeader({ name: path.slice(-100), prefix: "", type, mode: source.mode, size, mtime: source.mtime })]);
}

/** The archive's bytes, one entry at a time, streaming file contents from disk. */
async function* tarStream(sources: Iterable<TarSource>): AsyncGenerator<Buffer> {
  for (const source of sources) {
    yield headerFor(source);
    if (source.type !== "file" || !source.file)
      continue;

    let written = 0;
    for await (const chunk of createReadStream(source.file)) {
      written += (chunk as Buffer).length;
      yield chunk as Buffer;
    }

    if (written !== (source.size ?? 0))
      throw new Error(`${source.file} changed size while being archived`);

    const padding = (BLOCK - (written % BLOCK)) % BLOCK;
    if (padding)
      yield Buffer.alloc(padding);
  }

  yield Buffer.alloc(BLOCK * 2);
}

/** Write a gzip-compressed tar archive of `sources`, in order, with exactly the modes given. */
export async function writeTarGz(file: string, sources: Iterable<TarSource>): Promise<void> {
  await pipeline(Readable.from(tarStream(sources)), createGzip({ level: 9 }), createWriteStream(file));
}

/**
 * Every file and folder under `dir` as archive entries below `root/`, sorted so archives are reproducible. `mode`
 * picks each entry's permission bits from its archive path - Windows file systems have none worth keeping.
 */
export async function directoryEntries(dir: string, root: string, mode: (path: string, type: "file" | "directory") => number, mtime: number): Promise<TarSource[]> {
  const sources: TarSource[] = [{ path: root, type: "directory", mode: mode(root, "directory"), mtime }];

  const walk = async (folder: string, prefix: string): Promise<void> => {
    const names = (await readdir(folder, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of names) {
      const full = join(folder, entry.name);
      const path = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        sources.push({ path, type: "directory", mode: mode(path, "directory"), mtime });
        await walk(full, path);
      } else if (entry.isFile()) {
        sources.push({ path, type: "file", mode: mode(path, "file"), mtime, file: full, size: (await stat(full)).size });
      } else {
        throw new Error(`${full} is neither a file nor a folder - links are not archived`);
      }
    }
  };

  await walk(dir, root);
  return sources;
}
