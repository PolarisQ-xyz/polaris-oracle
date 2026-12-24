import { createCipheriv, randomBytes } from 'node:crypto';
import { decryptAtRest, encryptAtRest } from './email-crypto';

// Pure-function tests against the real AES-256-GCM code path. email-auth.service.spec.ts
// mocks this layer, so these are the only tests that exercise the actual cipher.

const KEY_HEX = '11'.repeat(32);
const OTHER_KEY_HEX = '22'.repeat(32);

function flipByte(blob: string, index: number): string {
  const raw = Buffer.from(blob, 'base64');
  raw[index] ^= 0x01;
  return raw.toString('base64');
}

// Builds a blob in the pre-rotation format: base64(iv(12) || authTag(16) || ciphertext).
function encryptLegacy(plaintext: Buffer, keyHex: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
}

describe('email-crypto encryptAtRest / decryptAtRest', () => {
  it.each([0, 1, 15, 16, 17, 32, 64, 1024])('round-trips a %i-byte plaintext', (size) => {
    const plaintext = randomBytes(size);
    const blob = encryptAtRest(plaintext, KEY_HEX);

    expect(decryptAtRest(blob, KEY_HEX).equals(plaintext)).toBe(true);
  });

  it('throws when a ciphertext byte is flipped (GCM integrity)', () => {
    const blob = encryptAtRest(Buffer.from('secret-private-key-material'), KEY_HEX);

    expect(() => decryptAtRest(flipByte(blob, 28), KEY_HEX)).toThrow();
  });

  it('throws when an authTag byte is flipped (GCM integrity)', () => {
    const blob = encryptAtRest(Buffer.from('secret-private-key-material'), KEY_HEX);

    expect(() => decryptAtRest(flipByte(blob, 12), KEY_HEX)).toThrow();
  });

  it('throws rather than returning garbage under a different key', () => {
    const blob = encryptAtRest(Buffer.from('secret-private-key-material'), KEY_HEX);

    expect(() => decryptAtRest(blob, OTHER_KEY_HEX)).toThrow();
  });

  it('produces different blobs for the same plaintext (fresh random IV per call)', () => {
    const plaintext = Buffer.from('same-plaintext');

    expect(encryptAtRest(plaintext, KEY_HEX)).not.toBe(encryptAtRest(plaintext, KEY_HEX));
  });

  it('still decrypts legacy unprefixed blobs with the single key', () => {
    const plaintext = Buffer.from('legacy-private-key-material');
    const legacyBlob = encryptLegacy(plaintext, KEY_HEX);

    expect(legacyBlob).not.toContain(':');
    expect(decryptAtRest(legacyBlob, KEY_HEX).equals(plaintext)).toBe(true);
  });

  it('rejects legacy blobs under the wrong key', () => {
    const legacyBlob = encryptLegacy(Buffer.from('legacy-private-key-material'), KEY_HEX);

    expect(() => decryptAtRest(legacyBlob, OTHER_KEY_HEX)).toThrow();
  });

  it('prefixes new blobs with a version and key id', () => {
    const blob = encryptAtRest(Buffer.from('secret-private-key-material'), KEY_HEX);

    expect(blob.startsWith('v1:')).toBe(true);
    expect(blob.split(':')).toHaveLength(3);
  });

  it('round-trips a v1 blob and selects the key by kid', () => {
    const plaintext = Buffer.from('rotated-private-key-material');
    const keys = { old: KEY_HEX, new: OTHER_KEY_HEX };

    const blob = encryptAtRest(plaintext, OTHER_KEY_HEX, 'new');
    expect(blob.startsWith('v1:new:')).toBe(true);

    // Decryption picks the key by kid, so the wrong key in the map is never used.
    expect(decryptAtRest(blob, keys).equals(plaintext)).toBe(true);
  });

  it('throws a clear error for an unknown kid', () => {
    const blob = encryptAtRest(Buffer.from('secret-private-key-material'), KEY_HEX, 'retired');

    expect(() => decryptAtRest(blob, { current: KEY_HEX })).toThrow(/unknown key id.*retired/i);
  });

  it('throws a clear error for an unsupported blob version', () => {
    const blob = encryptAtRest(Buffer.from('secret-private-key-material'), KEY_HEX, 'current');
    const tampered = blob.replace(/^v1:/, 'v9:');

    expect(() => decryptAtRest(tampered, { current: KEY_HEX })).toThrow(/unsupported.*version/i);
  });
});
