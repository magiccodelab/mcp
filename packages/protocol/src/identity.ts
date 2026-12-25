/** Browser profile identity, fixed instance IDs, and ECDSA pairing primitives. */
import { RELAY_PRODUCT } from "./constants.ts";

const INSTANCE_ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
const INSTANCE_ID_REJECTION_LIMIT = 256 - (256 % INSTANCE_ID_ALPHABET.length);

/**
 * The daemon's key pair is ECDSA P-256 (supported by WebCrypto in every Chromium the extension runs in, and by Node).
 * Public keys are base64 SPKI (DER); signatures are base64 IEEE P1363 (`r || s`) over SHA-256.
 */
export const PAIRING_KEY_ALGORITHM = {
  name: "ECDSA",
  namedCurve: "P-256",
  hash: "SHA-256",
} as const;

/**
 * The bytes the daemon signs: UTF-8 of this string, binding the dialed port, challenge, and commitment.
 */
export function pairingPayload(
  challenge: string,
  port: number,
  pairingCommitment: string,
): string {
  return `${RELAY_PRODUCT}-pair-v1:${port}:${challenge}:${pairingCommitment}`;
}

/** A pairing nonce: base64 of 32 random bytes, fresh for each connection */
export function createPairingNonce(): string {
  return toBase64(globalThis.crypto.getRandomValues(new Uint8Array(32)));
}

/** `welcome`'s `pairingCommitment`: base64 of the SHA-256 of the daemon's nonce */
export async function pairingCommitment(daemonNonce: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    fromBase64(daemonNonce),
  );
  return toBase64(new Uint8Array(digest));
}

/**
 * Six-digit numeric comparison code shown in the popup next to **Allow** and in tool results, e.g. `482 913`.
 */
export async function pairingCode(
  publicKey: string,
  extensionNonce: string,
  daemonNonce: string,
): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      `${RELAY_PRODUCT}-pair-code-v1:${publicKey}:${extensionNonce}:${daemonNonce}`,
    ),
  );
  const digits = String(
    new DataView(digest).getUint32(0, false) % 1_000_000,
  ).padStart(6, "0");
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

/** What requests answer while the extension waits for **Allow** */
export function pairingRequiredMessage(code?: string): string {
  const message = "Click Allow in the Browser MCP extension's popup";
  return code ? `${message}. The code is ${code}` : message;
}

/** A `browserId`: base64url of 16 random bytes (22 characters) */
export function createBrowserId(): string {
  return toBase64(globalThis.crypto.getRandomValues(new Uint8Array(16)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** Whether a `hello`'s `browserId` looks like one `createBrowserId()` makes */
export function isValidBrowserId(id: unknown): id is string {
  return typeof id === "string" && /^[\w-]{22}$/.test(id);
}

/** Generates a fixed human- and AI-readable browser instance ID (`instance-xxxxxx`) */
export function createInstanceId(length = 6): string {
  const suffixLength = Math.max(6, Math.min(12, length));
  let suffix = "";
  const buf = new Uint8Array(16);
  while (suffix.length < suffixLength) {
    globalThis.crypto.getRandomValues(buf);
    for (const byte of buf) {
      if (byte >= INSTANCE_ID_REJECTION_LIMIT) {
        continue;
      }
      suffix += INSTANCE_ID_ALPHABET[byte % INSTANCE_ID_ALPHABET.length];
      if (suffix.length === suffixLength) {
        break;
      }
    }
  }
  return `instance-${suffix}`;
}

/** Validates a browser instance ID (`instance-xxxxxx`, 6–12 lowercase alphanumeric chars) */
export function isValidInstanceId(id: unknown): id is string {
  return typeof id === "string" && /^instance-[a-z0-9]{6,12}$/.test(id);
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function fromBase64(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
