/**
 * BLAKE3 (unkeyed, 32-byte output) in plain TypeScript, after the reference implementation in the BLAKE3 paper and
 * github.com/BLAKE3-team/BLAKE3 (`reference_impl`, CC0 / Apache-2.0). Cloudflare Pages names Direct Upload blobs by a
 * BLAKE3 hash (see {@link pagesAssetKey}), and Node's crypto has no BLAKE3. One-shot over a buffer: Pages files are
 * at most 25 MiB.
 */

/** BLAKE3's IV: the SHA-256 IV. */
const IV = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);

/** Message word order after each round. */
const PERMUTATION = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];

/** Domain flags. */
const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;

/** Bytes per block and per chunk. */
const BLOCK_LEN = 64;
const CHUNK_LEN = 1024;

/** Scratch for {@link compress}: the 16-word state and the message schedule. */
const state = new Uint32Array(16);
const schedule = new Uint32Array(16);
const permuted = new Uint32Array(16);

/** The quarter-round mixing function on {@link state}. */
function g(a: number, b: number, c: number, d: number, mx: number, my: number): void {
  const s = state;
  s[a] = (s[a] + s[b] + mx) | 0;
  let x = s[d] ^ s[a];
  s[d] = (x >>> 16) | (x << 16);
  s[c] = (s[c] + s[d]) | 0;
  x = s[b] ^ s[c];
  s[b] = (x >>> 12) | (x << 20);
  s[a] = (s[a] + s[b] + my) | 0;
  x = s[d] ^ s[a];
  s[d] = (x >>> 8) | (x << 24);
  s[c] = (s[c] + s[d]) | 0;
  x = s[b] ^ s[c];
  s[b] = (x >>> 7) | (x << 25);
}

/**
 * The compression function. Writes the first `outWords` words of the output into `out` (8 for a chaining value, 16
 * for root output).
 */
function compress(cv: Uint32Array, block: Uint32Array, counter: number, blockLen: number, flags: number, out: Uint32Array): void {
  state.set(cv, 0);
  state[8] = IV[0];
  state[9] = IV[1];
  state[10] = IV[2];
  state[11] = IV[3];
  state[12] = counter >>> 0;
  state[13] = Math.floor(counter / 0x100000000) >>> 0;
  state[14] = blockLen;
  state[15] = flags;
  schedule.set(block);
  for (let round = 0; round < 7; round++) {
    const m = schedule;
    g(0, 4, 8, 12, m[0], m[1]);
    g(1, 5, 9, 13, m[2], m[3]);
    g(2, 6, 10, 14, m[4], m[5]);
    g(3, 7, 11, 15, m[6], m[7]);
    g(0, 5, 10, 15, m[8], m[9]);
    g(1, 6, 11, 12, m[10], m[11]);
    g(2, 7, 8, 13, m[12], m[13]);
    g(3, 4, 9, 14, m[14], m[15]);
    if (round < 6) {
      for (let i = 0; i < 16; i++)
        permuted[i] = m[PERMUTATION[i]];

      schedule.set(permuted);
    }
  }

  for (let i = 0; i < 8; i++)
    out[i] = state[i] ^ state[i + 8];

  if (out.length > 8)
    for (let i = 0; i < 8; i++)
      out[i + 8] = state[i + 8] ^ cv[i];
}

/** Little-endian words of a block (zero padded to 64 bytes). */
function blockWords(data: Uint8Array, start: number, end: number, into: Uint32Array): void {
  into.fill(0);
  for (let i = start; i < end; i++)
    into[(i - start) >> 2] |= data[i] << (((i - start) & 3) * 8);
}

/** What a chunk or parent node produces before it is known whether it is the root. */
interface Output {
  /** Input chaining value. */
  cv: Uint32Array;
  /** Last block's words. */
  block: Uint32Array;
  /** Chunk counter (0 for parents). */
  counter: number;
  /** Last block's length. */
  blockLen: number;
  /** Flags, without ROOT. */
  flags: number;
}

/** The chaining value of a non-root output. */
function chainingValue(output: Output): Uint32Array {
  const out = new Uint32Array(8);
  compress(output.cv, output.block, output.counter, output.blockLen, output.flags, out);
  return out;
}

/** The output of one chunk (`data[start, end)`, at most 1024 bytes), the last block left uncompressed. */
function chunkOutput(data: Uint8Array, start: number, end: number, counter: number): Output {
  let cv = new Uint32Array(IV);
  const block = new Uint32Array(16);
  const next = new Uint32Array(8);
  let offset = start;
  let first = true;
  while (end - offset > BLOCK_LEN) {
    blockWords(data, offset, offset + BLOCK_LEN, block);
    compress(cv, block, counter, BLOCK_LEN, first ? CHUNK_START : 0, next);
    cv = new Uint32Array(next);
    offset += BLOCK_LEN;
    first = false;
  }

  const last = new Uint32Array(16);
  blockWords(data, offset, end, last);
  return { cv, block: last, counter, blockLen: end - offset, flags: (first ? CHUNK_START : 0) | CHUNK_END };
}

/** A parent node's output over two child chaining values. */
function parentOutput(left: Uint32Array, right: Uint32Array): Output {
  const block = new Uint32Array(16);
  block.set(left, 0);
  block.set(right, 8);
  return { cv: new Uint32Array(IV), block, counter: 0, blockLen: BLOCK_LEN, flags: PARENT };
}

/** BLAKE3 of `data`: 32 bytes. */
export function blake3(data: Uint8Array): Uint8Array {
  const chunks = Math.max(1, Math.ceil(data.byteLength / CHUNK_LEN));
  const stack: Uint32Array[] = [];
  for (let i = 0; i < chunks - 1; i++) {
    let cv = chainingValue(chunkOutput(data, i * CHUNK_LEN, (i + 1) * CHUNK_LEN, i));
    // Merge completed subtrees: one merge per trailing zero bit of the chunk count so far.
    for (let total = i + 1; (total & 1) === 0; total >>= 1)
      cv = chainingValue(parentOutput(stack.pop()!, cv));

    stack.push(cv);
  }

  let output = chunkOutput(data, (chunks - 1) * CHUNK_LEN, data.byteLength, chunks - 1);
  while (stack.length > 0)
    output = parentOutput(stack.pop()!, chainingValue(output));

  const words = new Uint32Array(16);
  compress(output.cv, output.block, 0, output.blockLen, output.flags | ROOT, words);
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++)
    bytes[i] = (words[i >> 2] >>> ((i & 3) * 8)) & 0xff;

  return bytes;
}

/** BLAKE3 of `data` as lowercase hex. */
export function blake3Hex(data: Uint8Array): string {
  return Buffer.from(blake3(data)).toString("hex");
}

/**
 * The key Cloudflare Pages stores a Direct Upload file under: BLAKE3 of the file's base64 text followed by its
 * extension without the dot, first 32 hex digits. This is what wrangler sends (`hashFile` in
 * `@cloudflare/deploy-helpers`); Pages looks files up by the same key, so a different scheme serves 404s.
 */
export function pagesAssetKey(contents: Uint8Array, fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  const slash = fileName.lastIndexOf("/");
  const extension = dot > slash + 1 ? fileName.slice(dot + 1) : "";
  return blake3Hex(Buffer.from(Buffer.from(contents.buffer, contents.byteOffset, contents.byteLength).toString("base64") + extension)).slice(0, 32);
}
