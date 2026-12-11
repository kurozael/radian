import { createHash, createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import type { SecretGenerator, SecretState, SettingsFieldSchema } from "@radianengine/engine";
import { generateOpenSshEd25519, openSshPublicLine, sshFingerprint } from "./openssh.ts";

/** The mask character run shown in place of a secret. */
export const MASK = "••••";

/** Credential shapes that must never be stored as a public value, whatever field they are typed into. */
const CREDENTIAL_SHAPES: readonly RegExp[] = [
  /^(?:sk|rk)_(?:live|test)_/,
  /^whsec_/,
  /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/,
  /^GOCSPX-/,
  /^xox[abprs]-/,
  /^gh[pousr]_[A-Za-z0-9]{20,}/,
  /^AKIA[0-9A-Z]{16}$/,
];

/** True when a public value looks like a credential. */
export function looksLikeCredential(value: string): boolean {
  return CREDENTIAL_SHAPES.some((shape) => shape.test(value));
}

/**
 * The prefix a mask may show: a provider's fixed marker (`sk_test_`, `whsec_`, `GOCSPX-`) when the field's pattern
 * or badges name it. Random values that merely start with letters and an underscore keep every character hidden.
 */
function visiblePrefix(value: string, field?: SettingsFieldSchema): string {
  const candidate = /^[a-z]{2,6}_(?:(?:test|live)_)?|^[A-Z]{3,8}-/.exec(value)?.[0];
  if (!candidate || !field)
    return "";

  const marker = candidate.replace(/(?:test|live)_$/, "");
  if (field.pattern?.source.includes(marker))
    return candidate;

  return field.badges.some((b) => new RegExp(b.pattern.source, b.pattern.flags).test(candidate)) ? candidate : "";
}

/**
 * A secret's masked form: the provider prefix its field declares (`sk_test_`, `whsec_`) or the PEM label, then `••••`
 * and, for values long enough that four characters reveal little, the last four. Empty for an unset secret.
 */
export function maskSecret(value: string, field?: SettingsFieldSchema): string {
  if (!value)
    return "";

  const pem = /^-----BEGIN ([A-Z ]+)-----/.exec(value);
  if (pem) {
    const body = value.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
    return `${pem[1]} ${MASK}${body.length >= 16 ? body.slice(-4) : ""}`;
  }

  const prefix = visiblePrefix(value, field);
  const rest = value.slice(prefix.length);
  return `${prefix}${MASK}${rest.length >= 16 ? rest.slice(-4) : ""}`;
}

/** Make a new secret value. */
export function generateSecret(generator: SecretGenerator): string {
  if (generator === "ed25519")
    return generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString().trim();

  if (generator === "ssh-ed25519")
    return generateOpenSshEd25519("deploy");

  const bytes = Math.min(Math.max(Math.trunc(generator.bytes) || 32, 16), 256);
  return randomBytes(bytes).toString(generator.encoding === "hex" ? "hex" : "base64url");
}

/** The public half (SPKI PEM) and RFC 7638 thumbprint (`kid`) of an Ed25519 private key, or null when it is not one. */
export function ed25519PublicInfo(privatePem: string): { publicKey: string; kid: string } | null {
  try {
    const key = createPublicKey(privatePem.replace(/\\n/g, "\n"));
    if (key.asymmetricKeyType !== "ed25519")
      return null;

    const jwk = key.export({ format: "jwk" }) as { x?: string };
    const kid = createHash("sha256").update(JSON.stringify({ crv: "Ed25519", kty: "OKP", x: jwk.x })).digest("base64url");
    return { publicKey: key.export({ type: "spki", format: "pem" }).toString().trim(), kid };
  } catch {
    return null;
  }
}

/** What the settings window may know about a stored secret: set or not, its mask, badge, format check and public facts. */
export function secretState(field: SettingsFieldSchema, value: string | undefined): SecretState {
  if (!value)
    return { set: false, masked: "" };

  const state: SecretState = { set: true, masked: maskSecret(value, field) };
  const badge = field.badges.find((b) => new RegExp(b.pattern.source, b.pattern.flags).test(value));
  if (badge) {
    state.badge = badge.label;
    state.badgeTone = badge.tone;
  }

  if (field.pattern)
    state.valid = new RegExp(field.pattern.source, field.pattern.flags).test(value);

  if (field.generate === "ed25519") {
    const info = ed25519PublicInfo(value);
    state.info = info ? `Ed25519, key id ${info.kid}` : "Not an Ed25519 private key";
  }

  if (field.generate === "ssh-ed25519") {
    const line = openSshPublicLine(value);
    state.info = line ? `SSH Ed25519, ${sshFingerprint(line)}` : "Not an OpenSSH Ed25519 private key";
  }

  return state;
}
