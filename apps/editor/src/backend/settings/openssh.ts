import { createHash, createPrivateKey, generateKeyPairSync, randomBytes } from "node:crypto";

/** An SSH wire string: a 32-bit big-endian length, then the bytes. */
function sshString(data: Buffer | string): Buffer {
  const bytes = typeof data === "string" ? Buffer.from(data) : data;
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

/** A 32-bit big-endian integer. */
function u32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value >>> 0);
  return out;
}

/** The public key blob of an Ed25519 key: `ssh-ed25519` and the 32-byte key. */
function publicBlob(publicKey: Buffer): Buffer {
  return Buffer.concat([sshString("ssh-ed25519"), sshString(publicKey)]);
}

/** The raw 32-byte seed and public key of a Node Ed25519 key pair. */
function rawKeys(): { seed: Buffer; publicKey: Buffer } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" }) as { d: string; x: string };
  const pub = publicKey.export({ format: "jwk" }) as { x: string };
  return { seed: Buffer.from(jwk.d, "base64url"), publicKey: Buffer.from(pub.x, "base64url") };
}

/**
 * A new unencrypted Ed25519 key in OpenSSH's own format (`-----BEGIN OPENSSH PRIVATE KEY-----`, PROTOCOL.key), which
 * every OpenSSH client reads. The comment names what it is for.
 */
export function generateOpenSshEd25519(comment = "deploy"): string {
  const { seed, publicKey } = rawKeys();
  const check = randomBytes(4);
  let section = Buffer.concat([check, check, sshString("ssh-ed25519"), sshString(publicKey), sshString(Buffer.concat([seed, publicKey])), sshString(comment)]);
  const padding: number[] = [];
  for (let i = 1; (section.length + padding.length) % 8 !== 0; i++)
    padding.push(i);

  section = Buffer.concat([section, Buffer.from(padding)]);
  const body = Buffer.concat([Buffer.from("openssh-key-v1\0"), sshString("none"), sshString("none"), sshString(""), u32(1), sshString(publicBlob(publicKey)), sshString(section)]);
  const base64 = body.toString("base64").replace(/(.{70})/g, "$1\n").trim();
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${base64}\n-----END OPENSSH PRIVATE KEY-----`;
}

/** Read an SSH wire string at an offset. */
function readString(buffer: Buffer, offset: number): { value: Buffer; next: number } {
  const length = buffer.readUInt32BE(offset);
  return { value: buffer.subarray(offset + 4, offset + 4 + length), next: offset + 4 + length };
}

/**
 * The `authorized_keys` line (`ssh-ed25519 AAAA... comment`) of an unencrypted OpenSSH Ed25519 private key, or of a
 * PKCS8 PEM Ed25519 key. Null for anything else.
 */
export function openSshPublicLine(privateKey: string, comment = "deploy"): string | null {
  const text = privateKey.trim();
  try {
    if (text.startsWith("-----BEGIN OPENSSH PRIVATE KEY-----")) {
      const body = Buffer.from(text.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""), "base64");
      const magic = "openssh-key-v1\0";
      if (body.subarray(0, magic.length).toString() !== magic)
        return null;

      let offset = magic.length;
      const cipher = readString(body, offset);
      offset = readString(body, cipher.next).next;
      offset = readString(body, offset).next;
      offset += 4;
      const blob = readString(body, offset).value;
      if (cipher.value.toString() !== "none" || readString(blob, 0).value.toString() !== "ssh-ed25519")
        return null;

      return `ssh-ed25519 ${blob.toString("base64")} ${comment}`;
    }

    const key = createPrivateKey(text);
    if (key.asymmetricKeyType !== "ed25519")
      return null;

    const jwk = key.export({ format: "jwk" }) as { x: string };
    return `ssh-ed25519 ${publicBlob(Buffer.from(jwk.x, "base64url")).toString("base64")} ${comment}`;
  } catch {
    return null;
  }
}

/** OpenSSH's SHA256 fingerprint of a public key line (`SHA256:...`, as `ssh-keygen -lf` prints it). */
export function sshFingerprint(publicLine: string): string | null {
  const blob = publicLine.trim().split(/\s+/)[1];
  if (!blob || !/^[A-Za-z0-9+/]+={0,3}$/.test(blob))
    return null;

  return `SHA256:${createHash("sha256").update(Buffer.from(blob, "base64")).digest("base64").replace(/=+$/, "")}`;
}
