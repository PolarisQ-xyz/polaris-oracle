import { ConfigService } from '@nestjs/config';
import * as p256 from '@noble/curves/p256';
import { EmailAuthService, EmailAuthError, canonicalizeEmail } from './email-auth.service';
import { EmailAuthRepository } from './email-auth.repository';
import { encryptAtRest } from './email-crypto';
import { generateP256Keypair } from './email-wallet-signer';

/**
 * Focused tests for `EmailAuthService#exportPrivateKey` (issue #352):
 * the 3-per-hour rate limit, the audit row written only on a successful
 * export, the error when no wallet exists, and that the returned key
 * round-trips through `p256.getPublicKey` to match `public_key_hex`.
 */
describe('EmailAuthService.exportPrivateKey', () => {
  const ENC_KEY_HEX = '11'.repeat(32);
  const EMAIL = 'user@example.com';

  let repo: EmailAuthRepository;
  let service: EmailAuthService;
  let address: string;
  let publicKeyHex: string;

  const config = {
    get: (key: string) => {
      if (key === 'emailWalletEncKeyHex') return ENC_KEY_HEX;
      return undefined;
    },
  } as unknown as ConfigService;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2025-01-01T00:00:00.000Z'));

    repo = new EmailAuthRepository(':memory:');
    service = new EmailAuthService(
      config,
      repo,
      {} as never,
      {} as never,
      {} as never,
      { send: jest.fn() } as never,
    );

    const { privateKey, publicKey } = generateP256Keypair();
    publicKeyHex = Buffer.from(publicKey).toString('hex');
    address = 'G' + 'A'.repeat(55);
    repo.saveWallet({
      email: EMAIL,
      address,
      public_key_hex: publicKeyHex,
      encrypted_private_key: encryptAtRest(privateKey, ENC_KEY_HEX),
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('rejects the 4th export within an hour', async () => {
    await service.exportPrivateKey(EMAIL);
    await service.exportPrivateKey(EMAIL);
    await service.exportPrivateKey(EMAIL);

    await expect(service.exportPrivateKey(EMAIL)).rejects.toBeInstanceOf(EmailAuthError);
  });

  it('allows an export after the rate-limit window passes', async () => {
    await service.exportPrivateKey(EMAIL);
    await service.exportPrivateKey(EMAIL);
    await service.exportPrivateKey(EMAIL);
    await expect(service.exportPrivateKey(EMAIL)).rejects.toBeInstanceOf(EmailAuthError);

    jest.advanceTimersByTime(60 * 60 * 1000 + 1);

    await expect(service.exportPrivateKey(EMAIL)).resolves.toBeDefined();
  });

  it('writes an audit row per successful export and none on failure', async () => {
    await service.exportPrivateKey(EMAIL);
    expect(repo.countRecentKeyExports(EMAIL, Date.now() - 60 * 60 * 1000)).toBe(1);

    await service.exportPrivateKey(EMAIL);
    expect(repo.countRecentKeyExports(EMAIL, Date.now() - 60 * 60 * 1000)).toBe(2);

    // A failed export (no wallet) must not write an audit row.
    await expect(service.exportPrivateKey('nobody@example.com')).rejects.toBeInstanceOf(EmailAuthError);
    expect(repo.countRecentKeyExports('nobody@example.com', Date.now() - 60 * 60 * 1000)).toBe(0);
  });

  it('throws when no wallet exists for the email', async () => {
    await expect(service.exportPrivateKey('missing@example.com')).rejects.toBeInstanceOf(EmailAuthError);
  });

  it('returns a key that round-trips to the stored public key', async () => {
    const { privateKey } = await service.exportPrivateKey(EMAIL);
    const derived = Buffer.from(p256.getPublicKey(privateKey, false)).toString('hex');
    expect(derived).toBe(publicKeyHex);
  });
});

/**
 * Table-driven tests for `canonicalizeEmail` (issue #353).
 */
describe('canonicalizeEmail', () => {
  const cases: Array<[string, string, string]> = [
    ['uppercase and whitespace', '  User@Example.COM  ', 'user@example.com'],
    ['strips +tag', 'user+tag@example.com', 'user@example.com'],
    ['strips dots for gmail.com', 'first.last@gmail.com', 'firstlast@gmail.com'],
    ['strips dots for googlemail.com', 'first.last@googlemail.com', 'firstlast@googlemail.com'],
    ['preserves dots on non-gmail domains', 'first.last@example.com', 'first.last@example.com'],
    ['missing @ returns trimmed lowercase', '  NoAtSign  ', 'noatsign'],
    ['multiple @ uses lastIndexOf', 'a@b@example.com', 'a@b@example.com'],
    ['+ in domain is preserved', 'user@ex+ample.com', 'user@ex+ample.com'],
  ];

  it.each(cases)('%s', (_label, input, expected) => {
    expect(canonicalizeEmail(input)).toBe(expected);
  });

  it('preserves dots on non-gmail domains', () => {
    expect(canonicalizeEmail('a.b.c@example.com')).toBe('a.b.c@example.com');
  });
});
