import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM at rest for custodial private keys — the one thing in this
 * subsystem that must never be stored plaintext, since unlike a passkey
 * (which never leaves the user's device) this key is the actual bearer
 * secret for an email-login wallet.
 *
 * Ciphertext formats:
 *   - Legacy (unprefixed): base64 of iv(12) ‖ authTag(16) ‖ ciphertext,
 *     encrypted under the single `EMAIL_WALLET_ENC_KEY`.
 *   - Versioned: `v1:<kid>:<base64>` where `<base64>` is the same
 *     iv(12) ‖ authTag(16) ‖ ciphertext layout, encrypted under the key
 *     identified by `<kid>` in the key ring.
 *
 * The key ring is built from `EMAIL_WALLET_ENC_KEYS` (`kid=hex,...`) plus
 * `EMAIL_WALLET_ENC_KEY_ACTIVE` (the kid used for new encryptions). The
 * legacy `EMAIL_WALLET_ENC_KEY` remains accepted for unprefixed blobs.
 */

export interface KeyRing {
  /** Key id used for new encryptions. */
  activeKid: string;
  /** kid -> hex key material. */
  keys: Record<string, string>;
  /** Legacy single key (hex), used only for unprefixed blobs. */
  legacyKeyHex?: string;
}

const VERSION_PREFIX = 'v1';

export function encryptAtRest(plaintext: Buffer, keyHex: string): string {
  const key = Buffer.from(keyHex, 'hex');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, ciphertext]).toString('base64');
}

export function decryptAtRest(blob: string, keyHex: string): Buffer {
  const key = Buffer.from(keyHex, 'hex');
  const raw = Buffer.from(blob, 'base64');
  const iv = raw.subarray(0, 12);
  const authTag = raw.subarray(12, 28);
  const ciphertext = raw.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * Encrypt under the ring's active key, emitting `v1:<kid>:<base64>`.
 */
export function encryptAtRestWithRing(plaintext: Buffer, ring: KeyRing): string {
  const keyHex = ring.keys[ring.activeKid];
  if (!keyHex) {
    throw new Error(
      `email-crypto: active key id "${ring.activeKid}" is not present in the key ring`,
    );
  }
  const body = encryptAtRest(plaintext, keyHex);
  return `${VERSION_PREFIX}:${ring.activeKid}:${body}`;
}

/**
 * Decrypt a blob that may be either versioned (`v1:<kid>:<base64>`) or
 * legacy (unprefixed base64). Versioned blobs select their key by kid;
 * unprefixed blobs use the ring's legacy key (falling back to the active
 * key if no legacy key is configured).
 */
export function decryptAtRestWithRing(blob: string, ring: KeyRing): Buffer {
  const parsed = parseBlob(blob);
  if (parsed.kind === 'legacy') {
    const keyHex = ring.legacyKeyHex ?? ring.keys[ring.activeKid];
    if (!keyHex) {
      throw new Error(
        'email-crypto: cannot decrypt legacy blob — no EMAIL_WALLET_ENC_KEY configured',
      );
    }
    return decryptAtRest(parsed.body, keyHex);
  }
  if (parsed.version !== VERSION_PREFIX) {
    throw new Error(
      `email-crypto: unsupported ciphertext version "${parsed.version}"`,
    );
  }
  const keyHex = ring.keys[parsed.kid];
  if (!keyHex) {
    throw new Error(
      `email-crypto: unknown key id "${parsed.kid}" — not present in EMAIL_WALLET_ENC_KEYS`,
    );
  }
  return decryptAtRest(parsed.body, keyHex);
}

type ParsedBlob =
  | { kind: 'legacy'; body: string }
  | { kind: 'versioned'; version: string; kid: string; body: string };

function parseBlob(blob: string): ParsedBlob {
  // Versioned blobs always start with "v<digits>:" — base64 never contains ':'.
  const firstColon = blob.indexOf(':');
  if (firstColon === -1) {
    return { kind: 'legacy', body: blob };
  }
  const version = blob.slice(0, firstColon);
  if (!/^v\d+$/.test(version)) {
    return { kind: 'legacy', body: blob };
  }
  const secondColon = blob.indexOf(':', firstColon + 1);
  if (secondColon === -1) {
    throw new Error('email-crypto: malformed versioned ciphertext (missing key id)');
  }
  const kid = blob.slice(firstColon + 1, secondColon);
  const body = blob.slice(secondColon + 1);
  if (!kid) {
    throw new Error('email-crypto: malformed versioned ciphertext (empty key id)');
  }
  return { kind: 'versioned', version, kid, body };
}

/**
 * Build a key ring from environment variables:
 *   EMAIL_WALLET_ENC_KEYS        — `kid=hex,kid2=hex2,...`
 *   EMAIL_WALLET_ENC_KEY_ACTIVE  — kid to use for new encryptions
 *   EMAIL_WALLET_ENC_KEY         — legacy single key (hex), for unprefixed blobs
 */
export function loadKeyRingFromEnv(env: NodeJS.ProcessEnv = process.env): KeyRing {
  const keys: Record<string, string> = {};
  const rawKeys = env.EMAIL_WALLET_ENC_KEYS?.trim();
  if (rawKeys) {
    for (const entry of rawKeys.split(',')) {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) {
        throw new Error(
          'email-crypto: EMAIL_WALLET_ENC_KEYS entries must be formatted as kid=hex',
        );
      }
      const kid = trimmed.slice(0, eq).trim();
      const hex = trimmed.slice(eq + 1).trim();
      if (!kid || !hex) {
        throw new Error(
          'email-crypto: EMAIL_WALLET_ENC_KEYS entries must be formatted as kid=hex',
        );
      }
      keys[kid] = hex;
    }
  }

  const legacyKeyHex = env.EMAIL_WALLET_ENC_KEY?.trim() || undefined;
  let activeKid = env.EMAIL_WALLET_ENC_KEY_ACTIVE?.trim() || undefined;

  if (!activeKid) {
    if (Object.keys(keys).length > 0) {
      throw new Error(
        'email-crypto: EMAIL_WALLET_ENC_KEY_ACTIVE must be set when EMAIL_WALLET_ENC_KEYS is configured',
      );
    }
    // Legacy-only configuration: synthesize a single "legacy" kid.
    if (legacyKeyHex) {
      keys.legacy = legacyKeyHex;
      activeKid = 'legacy';
    } else {
      throw new Error(
        'email-crypto: no encryption key configured (set EMAIL_WALLET_ENC_KEYS + EMAIL_WALLET_ENC_KEY_ACTIVE, or EMAIL_WALLET_ENC_KEY)',
      );
    }
  }

  if (!keys[activeKid]) {
    throw new Error(
      `email-crypto: EMAIL_WALLET_ENC_KEY_ACTIVE "${activeKid}" is not present in EMAIL_WALLET_ENC_KEYS`,
    );
  }

  return { activeKid, keys, legacyKeyHex };
}