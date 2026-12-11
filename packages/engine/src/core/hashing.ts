/**
 * Content hashes .NET code computes synchronously (`System.Security.Cryptography.MD5.HashData`), for ported code that
 * derives stable ids from them: the bytes match .NET's, so ids saved by the engine game keep their values. Not for
 * security; WebCrypto has no synchronous digest, hence a plain implementation.
 */
export const Hashing = {
  /** MD5 of `data` (RFC 1321): 16 bytes, as C#'s `MD5.HashData` returns them. */
  md5(data: ArrayLike<number>): number[] {
    const length = data.length;
    const blocks = ((length + 8) >>> 6) + 1;
    const words = new Uint32Array(blocks * 16);
    for (let i = 0; i < length; i++)
      words[i >>> 2] |= (data[i] & 0xff) << ((i & 3) * 8);

    words[length >>> 2] |= 0x80 << ((length & 3) * 8);
    words[blocks * 16 - 2] = (length * 8) >>> 0;
    words[blocks * 16 - 1] = Math.floor(length / 0x20000000) >>> 0;

    let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    for (let block = 0; block < blocks; block++) {
      let a = a0, b = b0, c = c0, d = d0;
      for (let i = 0; i < 64; i++) {
        let f: number, g: number;
        if (i < 16) {
          f = (b & c) | (~b & d);
          g = i;
        } else if (i < 32) {
          f = (d & b) | (~d & c);
          g = (5 * i + 1) & 15;
        } else if (i < 48) {
          f = b ^ c ^ d;
          g = (3 * i + 5) & 15;
        } else {
          f = c ^ (b | ~d);
          g = (7 * i) & 15;
        }

        const next = d;
        d = c;
        c = b;
        const sum = (a + f + MD5_K[i] + words[block * 16 + g]) | 0;
        b = (b + ((sum << MD5_S[i]) | (sum >>> (32 - MD5_S[i])))) | 0;
        a = next;
      }

      a0 = (a0 + a) | 0;
      b0 = (b0 + b) | 0;
      c0 = (c0 + c) | 0;
      d0 = (d0 + d) | 0;
    }

    const out = new Array<number>(16);
    const state = [a0, b0, c0, d0];
    for (let i = 0; i < 16; i++)
      out[i] = (state[i >>> 2] >>> ((i & 3) * 8)) & 0xff;

    return out;
  },

  /** The UTF-8 bytes of a string (C#'s `Encoding.UTF8.GetBytes`). */
  utf8(text: string): number[] {
    return Array.from(UTF8.encode(text));
  },

  /** The string UTF-8 bytes decode to (C#'s `Encoding.UTF8.GetString`). */
  utf8String(bytes: ArrayLike<number>): string {
    return UTF8_DECODER.decode(bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes));
  },
};

/** Per-round shift amounts. */
const MD5_S = new Uint8Array([
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]);

/** The sine-derived constants, `floor(abs(sin(i + 1)) * 2^32)`. */
const MD5_K = new Int32Array(64);
for (let i = 0; i < 64; i++)
  MD5_K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) | 0;

/** Shared UTF-8 encoder. */
const UTF8 = new TextEncoder();

/** Shared UTF-8 decoder. */
const UTF8_DECODER = new TextDecoder();
