import { ConfigService } from '@nestjs/config';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import * as jwt from 'jsonwebtoken';
import { EmailAuthService } from './email-auth.service';

// Hand-rolled fakes rather than a Nest TestingModule — mirrors the pattern
// used elsewhere in this repo (see market.service.spec.ts) for keeping unit
// tests fast and independent of the real Stellar SDK / relay.

function config(overrides: Record<string, unknown> = {}): ConfigService {
  const values: Record<string, unknown> = {
    emailCodeResendCooldownSecs: 60,
    emailCodeTtlSecs: 600,
    emailCodeMaxAttempts: 5,
    sessionJwtSecret: 'test-session-secret',
    sessionTtlSecs: 3600,
    smartWalletFactoryContract: 'FACTORY',
    smartWalletWasmHash: '00'.repeat(32),
    emailWalletEncKeyHex: '11'.repeat(32),
    ...overrides,
  };
  return { get: jest.fn((key: string) => values[key]) } as unknown as ConfigService;
}

function pendingCodeRepo(email: string, code: string) {
  const codeHash = createHash('sha256').update(code).digest('hex');
  return {
    getCode: jest.fn().mockReturnValue({
      email,
      code_hash: codeHash,
      expires_at: Date.now() + 10_000,
      attempts: 0,
      created_at: Date.now(),
    }),
    deleteCode: jest.fn(),
    consumeCode: jest.fn(),
    incrementAttempts: jest.fn(),
    getWallet: jest.fn().mockReturnValue(undefined),
    saveWallet: jest.fn(),
    bumpSessionVersion: jest.fn(),
  };
}

describe('EmailAuthService — auto-funding a freshly created wallet', () => {
  // Regression for: a brand-new custodial wallet deploys on-chain with 0
  // XLM, and `buy` pulls its collateral straight from the wallet's own
  // balance — without this, every first-time email login's very first
  // trade failed on an opaque "insufficient balance" simulation error.
  it('funds a newly deployed wallet via the faucet', async () => {
    const email = 'bettor@example.com';
    const code = '654321';
    const repo = pendingCodeRepo(email, code);
    const stellar = { deployWallet: jest.fn().mockResolvedValue('CNEWWALLETADDRESS') };
    const relay = {};
    const faucet = {
      tryConsume: jest.fn().mockReturnValue(true),
      fund: jest.fn().mockResolvedValue({ funded: true, alreadyExists: false }),
    };
    const sender = { send: jest.fn() };

    const svc = new EmailAuthService(
      config(),
      repo as any,
      stellar as any,
      relay as any,
      faucet as any,
      sender as any,
    );

    const result = await svc.verifyCode(email, code);

    expect(result.address).toBe('CNEWWALLETADDRESS');
    expect(faucet.tryConsume).toHaveBeenCalledWith('CNEWWALLETADDRESS');
    expect(faucet.fund).toHaveBeenCalledWith('CNEWWALLETADDRESS');
  });

  it('does not fail login if the faucet is down', async () => {
    const email = 'bettor2@example.com';
    const code = '111222';
    const repo = pendingCodeRepo(email, code);
    const stellar = { deployWallet: jest.fn().mockResolvedValue('CNEWWALLETADDRESS2') };
    const relay = {};
    const faucet = {
      tryConsume: jest.fn().mockReturnValue(true),
      fund: jest.fn().mockRejectedValue(new Error('friendbot funding failed: 503')),
    };
    const sender = { send: jest.fn() };

    const svc = new EmailAuthService(
      config(),
      repo as any,
      stellar as any,
      relay as any,
      faucet as any,
      sender as any,
    );

    await expect(svc.verifyCode(email, code)).resolves.toMatchObject({ address: 'CNEWWALLETADDRESS2' });
  });

  it('does not re-fund or re-deploy for a returning email login', async () => {
    const email = 'returning@example.com';
    const code = '999888';
    const repo = pendingCodeRepo(email, code);
    repo.getWallet.mockReturnValue({
      email,
      address: 'CEXISTINGWALLET',
      public_key_hex: 'ab',
      encrypted_private_key: 'ciphertext',
      session_version: 0,
      created_at: Date.now(),
    });
    const stellar = { deployWallet: jest.fn() };
    const relay = {};
    const faucet = { tryConsume: jest.fn(), fund: jest.fn() };
    const sender = { send: jest.fn() };

    const svc = new EmailAuthService(
      config(),
      repo as any,
      stellar as any,
      relay as any,
      faucet as any,
      sender as any,
    );

    const result = await svc.verifyCode(email, code);

    expect(result.address).toBe('CEXISTINGWALLET');
    expect(stellar.deployWallet).not.toHaveBeenCalled();
    expect(faucet.tryConsume).not.toHaveBeenCalled();
  });
});

describe('EmailAuthService.requestCode — resend cooldown', () => {
  const email = 'cooldown@example.com';
  const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

  // In-memory stand-in for EmailAuthRepository with the same upsert semantics as saveCode.
  function setup() {
    const rows = new Map<string, any>();
    const repo = {
      getCode: jest.fn((e: string) => rows.get(e)),
      saveCode: jest.fn((e: string, codeHash: string, expiresAt: number) => {
        rows.set(e, { email: e, code_hash: codeHash, expires_at: expiresAt, attempts: 0, created_at: Date.now() });
      }),
      deleteCode: jest.fn((e: string) => rows.delete(e)),
      consumeCode: jest.fn((e: string) => rows.delete(e)),
      incrementAttempts: jest.fn(),
      getWallet: jest.fn().mockReturnValue(undefined),
      saveWallet: jest.fn(),
      bumpSessionVersion: jest.fn(),
    };
    const stellar = { deployWallet: jest.fn().mockResolvedValue('CWALLET') };
    const faucet = { tryConsume: jest.fn().mockReturnValue(false), fund: jest.fn() };
    const sender = { send: jest.fn() };
    const svc = new EmailAuthService(config(), repo as any, stellar as any, {} as any, faucet as any, sender as any);
    const sentCode = (call: number) => /sign-in code is (\d{6})/.exec(sender.send.mock.calls[call][2])![1];
    return { svc, rows, sender, sentCode };
  }

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('rejects a second request inside the cooldown with the remaining wait, without sending', async () => {
    const { svc, sender } = setup();
    await svc.requestCode(email);

    jest.advanceTimersByTime(20_000);
    await expect(svc.requestCode(email)).rejects.toThrow('Please wait 40s');
    expect(sender.send).toHaveBeenCalledTimes(1);
  });

  it('allows a request after the cooldown and replaces the stored code', async () => {
    const { svc, sender, sentCode } = setup();
    await svc.requestCode(email);
    const oldCode = sentCode(0);

    jest.advanceTimersByTime(60_000);
    await svc.requestCode(email);
    expect(sender.send).toHaveBeenCalledTimes(2);
    const newCode = sentCode(1);

    // 1-in-900k chance the random codes collide; skip the stale-code check then.
    if (oldCode !== newCode) {
      await expect(svc.verifyCode(email, oldCode)).rejects.toThrow('Incorrect code.');
    }
    await expect(svc.verifyCode(email, newCode)).resolves.toMatchObject({ address: 'CWALLET' });
  });

  it('stores the SHA-256 of the code, never the plaintext', async () => {
    const { svc, rows, sentCode } = setup();
    await svc.requestCode(email);

    const code = sentCode(0);
    const row = rows.get(email);
    expect(row.code_hash).toBe(sha256(code));
    expect(row.code_hash).not.toContain(code);
  });
});

describe('EmailAuthService — pre-canonicalization wallets (#299)', () => {
  // Regression for: wallets created before email canonicalization was
  // introduced are keyed by the raw address (e.g. jane.doe@gmail.com). A
  // login as the canonical form (janedoe@gmail.com) must still find the
  // original wallet instead of deploying and funding a brand-new one.
  const legacyEmail = 'jane.doe@gmail.com';
  const canonicalEmail = 'janedoe@gmail.com';

  function setup() {
    const wallets = new Map<string, any>();
    wallets.set(legacyEmail, {
      email: legacyEmail,
      address: 'CORIGINALWALLET',
      public_key_hex: 'ab',
      encrypted_private_key: 'ciphertext',
      created_at: Date.now(),
    });
    const repo = {
      getCode: jest.fn(),
      saveCode: jest.fn(),
      deleteCode: jest.fn(),
      incrementAttempts: jest.fn(),
      getWallet: jest.fn((e: string) => wallets.get(e)),
      saveWallet: jest.fn((row: any) => wallets.set(row.email, row)),
      countRecentKeyExports: jest.fn().mockReturnValue(0),
      recordKeyExport: jest.fn(),
    };
    const stellar = { deployWallet: jest.fn().mockResolvedValue('CNEWWALLETADDRESS') };
    const faucet = { tryConsume: jest.fn().mockReturnValue(true), fund: jest.fn() };
    const sender = { send: jest.fn() };
    const svc = new EmailAuthService(config(), repo as any, stellar as any, {} as any, faucet as any, sender as any);
    return { svc, repo, wallets, stellar, faucet };
  }

  it('finds the original wallet when verifying with the canonical email', async () => {
    const { svc, repo, stellar, faucet } = setup();
    const code = '123456';
    repo.getCode.mockReturnValue({
      email: canonicalEmail,
      code_hash: createHash('sha256').update(code).digest('hex'),
      expires_at: Date.now() + 10_000,
      attempts: 0,
      created_at: Date.now(),
    });

    const result = await svc.verifyCode(canonicalEmail, code);

    expect(result.address).toBe('CORIGINALWALLET');
    expect(stellar.deployWallet).not.toHaveBeenCalled();
    expect(faucet.fund).not.toHaveBeenCalled();
  });

  it('uses the canonical email for exportPrivateKey lookup, rate-limit and audit', async () => {
    const { svc, repo } = setup();
    const exportCode = '654321';
    repo.getCode.mockReturnValue({
      email: canonicalEmail,
      code_hash: createHash('sha256').update(exportCode).digest('hex'),
      expires_at: Date.now() + 10_000,
      attempts: 0,
      created_at: Date.now(),
    });

    await svc.exportPrivateKey(legacyEmail, exportCode).catch(() => undefined);

    expect(repo.getWallet).toHaveBeenCalledWith(canonicalEmail);
    expect(repo.getCode).toHaveBeenCalledWith(canonicalEmail, 'export');
    expect(repo.countRecentKeyExports).toHaveBeenCalledWith(canonicalEmail);
  });
});

describe('EmailAuthService — session revocation via session_version', () => {
  const email = 'revoke@example.com';
  const code = '424242';

  function setup() {
    const wallets = new Map<string, any>();
    const codes = new Map<string, any>();
    const codeHash = createHash('sha256').update(code).digest('hex');
    codes.set(email, {
      email,
      code_hash: codeHash,
      expires_at: Date.now() + 60_000,
      attempts: 0,
      created_at: Date.now(),
    });

    const repo = {
      getCode: jest.fn((e: string) => codes.get(e)),
      saveCode: jest.fn(),
      deleteCode: jest.fn((e: string) => codes.delete(e)),
      consumeCode: jest.fn((e: string) => codes.delete(e)),
      incrementAttempts: jest.fn(),
      getWallet: jest.fn((e: string) => wallets.get(e)),
      saveWallet: jest.fn((row: any) => wallets.set(row.email, row)),
      bumpSessionVersion: jest.fn((e: string) => {
        const row = wallets.get(e);
        if (!row) return 0;
        row.session_version = (row.session_version ?? 0) + 1;
        return row.session_version;
      }),
    };
    const stellar = { deployWallet: jest.fn().mockResolvedValue('CREVOKEWALLET') };
    const faucet = { tryConsume: jest.fn().mockReturnValue(false), fund: jest.fn() };
    const sender = { send: jest.fn() };
    const svc = new EmailAuthService(
      config(),
      repo as any,
      stellar as any,
      {} as any,
      faucet as any,
      sender as any,
    );
    return { svc, repo, wallets, codes };
  }

  it('rejects an old token after session_version is bumped and accepts a new one', async () => {
    const { svc, repo, codes } = setup();

    const first = await svc.verifyCode(email, code);
    expect(first.token).toBeTruthy();
    await expect(svc.verifySession(first.token)).resolves.toMatchObject({ email });

    // Bump the version (as logout-everywhere would) and confirm the old token dies.
    repo.bumpSessionVersion(email);
    await expect(svc.verifySession(first.token)).rejects.toThrow();

    // Re-issue a code and log in again: the fresh token carries the new version.
    codes.set(email, {
      email,
      code_hash: createHash('sha256').update(code).digest('hex'),
      expires_at: Date.now() + 60_000,
      attempts: 0,
      created_at: Date.now(),
    });
    const second = await svc.verifyCode(email, code);
    await expect(svc.verifySession(second.token)).resolves.toMatchObject({ email });
  });

  it('embeds session_version in the issued JWT claims', async () => {
    const { svc } = setup();
    const { token } = await svc.verifyCode(email, code);
    const decoded = jwt.decode(token) as Record<string, unknown>;
    expect(decoded.session_version).toBe(0);
  });
});

describe('EmailAuthService — verifyCode ordering and single-use codes', () => {
  const email = 'ordering@example.com';
  const code = '135790';

  function setup(deployImpl: jest.Mock) {
    const codes = new Map<string, any>();
    const wallets = new Map<string, any>();
    const seedCode = () =>
      codes.set(email, {
        email,
        code_hash: createHash('sha256').update(code).digest('hex'),
        expires_at: Date.now() + 60_000,
        attempts: 0,
        created_at: Date.now(),
      });
    seedCode();

    const repo = {
      getCode: jest.fn((e: string) => codes.get(e)),
      saveCode: jest.fn(),
      deleteCode: jest.fn((e: string) => codes.delete(e)),
      consumeCode: jest.fn((e: string) => codes.delete(e)),
      incrementAttempts: jest.fn(),
      getWallet: jest.fn((e: string) => wallets.get(e)),
      saveWallet: jest.fn((row: any) => wallets.set(row.email, row)),
      bumpSessionVersion: jest.fn(),
    };
    const stellar = { deployWallet: deployImpl };
    const faucet = { tryConsume: jest.fn().mockReturnValue(false), fund: jest.fn() };
    const sender = { send: jest.fn() };
    const svc = new EmailAuthService(
      config(),
      repo as any,
      stellar as any,
      {} as any,
      faucet as any,
      sender as any,
    );
    return { svc, repo, codes, wallets, seedCode };
  }

  it('keeps the code valid when deployWallet fails, so a retry succeeds', async () => {
    const deploy = jest
      .fn()
      .mockRejectedValueOnce(new Error('tx_bad_seq'))
      .mockResolvedValueOnce('CRETRYWALLET');
    const { svc, codes } = setup(deploy);

    await expect(svc.verifyCode(email, code)).rejects.toThrow();

    // The code must still be present after the failed deploy.
    expect(codes.has(email)).toBe(true);

    const result = await svc.verifyCode(email, code);
    expect(result.address).toBe('CRETRYWALLET');
    expect(deploy).toHaveBeenCalledTimes(2);
  });

  it('does not allow a successfully used code to be reused', async () => {
    const deploy = jest.fn().mockResolvedValue('CONCEWALLET');
    const { svc, codes } = setup(deploy);

    await expect(svc.verifyCode(email, code)).resolves.toMatchObject({ address: 'CONCEWALLET' });
    expect(codes.has(email)).toBe(false);

    await expect(svc.verifyCode(email, code)).rejects.toThrow();
    expect(deploy).toHaveBeenCalledTimes(1);
  });
});

describe('EmailAuthService.exportPrivateKey — step-up OTP and key format', () => {
  const email = 'exporter@example.com';
  const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

  // Build a real P-256 keypair so the round-trip test can check that the
  // exported scalar actually derives the stored public key.
  const { privateKey: nodePrivateKey, publicKey: nodePublicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = nodePrivateKey.export({ format: 'jwk' }) as { d: string; x: string; y: string };
  const rawScalarHex = Buffer.from(jwk.d, 'base64url').toString('hex');
  const publicKeyHex = Buffer.from(jwk.x, 'base64url').toString('hex') + Buffer.from(jwk.y, 'base64url').toString('hex');

  function setup() {
    const rows = new Map<string, any>();
    const repo = {
      getCode: jest.fn((e: string) => rows.get(e)),
      saveCode: jest.fn((e: string, codeHash: string, expiresAt: number) => {
        rows.set(e, { email: e, code_hash: codeHash, expires_at: expiresAt, attempts: 0, created_at: Date.now() });
      }),
      deleteCode: jest.fn((e: string) => rows.delete(e)),
      incrementAttempts: jest.fn((e: string) => {
        const row = rows.get(e);
        if (row) row.attempts += 1;
      }),
      getWallet: jest.fn().mockReturnValue({
        email,
        address: 'CEXPORTWALLET',
        public_key_hex: publicKeyHex,
        encrypted_private_key: 'ciphertext',
        created_at: Date.now(),
      }),
      saveWallet: jest.fn(),
    };
    const stellar = { deployWallet: jest.fn() };
    const faucet = { tryConsume: jest.fn().mockReturnValue(false), fund: jest.fn() };
    const sender = { send: jest.fn() };
    const svc = new EmailAuthService(config(), repo as any, stellar as any, {} as any, faucet as any, sender as any);
    // Stub decryption so the test never depends on the real ciphertext format.
    (svc as any).decryptPrivateKey = jest.fn().mockReturnValue(Buffer.from(rawScalarHex, 'hex'));
    return { svc, rows, repo, sender };
  }

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('rejects an export with no code and never decrypts the key', async () => {
    const { svc } = setup();
    await expect(svc.exportPrivateKey(email, undefined as any)).rejects.toThrow();
    expect((svc as any).decryptPrivateKey).not.toHaveBeenCalled();
  });

  it('rejects a wrong code, counts the attempt, and never decrypts', async () => {
    const { svc, repo } = setup();
    await svc.requestExportCode(email);
    const row = repo.getCode.mock.results[0].value ?? undefined;
    expect(row).toBeUndefined(); // code lives in the repo map, not a stale mock result

    await expect(svc.exportPrivateKey(email, '000000')).rejects.toThrow();
    expect(repo.incrementAttempts).toHaveBeenCalledWith(email);
    expect((svc as any).decryptPrivateKey).not.toHaveBeenCalled();
  });

  it('returns the key for a valid export-purpose code and notifies + logs', async () => {
    const { svc, sender } = setup();
    const warn = jest.spyOn((svc as any).logger ?? console, 'warn').mockImplementation(() => undefined);
    await svc.requestExportCode(email);
    const code = /(\d{6})/.exec(sender.send.mock.calls[0][2])![1];

    const result = await svc.exportPrivateKey(email, code);

    expect(result.privateKey).toBe(rawScalarHex);
    expect(result.format).toBe('raw-p256-scalar-hex');
    expect(sender.send).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalled();
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain(email);
    warn.mockRestore();
  });

  it('does not accept a login-purpose OTP as an export OTP', async () => {
    const { svc, sender } = setup();
    await svc.requestCode(email);
    const loginCode = /(\d{6})/.exec(sender.send.mock.calls[0][2])![1];

    await expect(svc.exportPrivateKey(email, loginCode)).rejects.toThrow();
    expect((svc as any).decryptPrivateKey).not.toHaveBeenCalled();
  });

  it('round-trips the exported raw scalar to the stored public key', async () => {
    const { svc, sender } = setup();
    await svc.requestExportCode(email);
    const code = /(\d{6})/.exec(sender.send.mock.calls[0][2])![1];

    const { privateKey, format } = await svc.exportPrivateKey(email, code);
    expect(format).toBe('raw-p256-scalar-hex');

    const rebuilt = createPrivateKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        d: Buffer.from(privateKey, 'hex').toString('base64url'),
        x: Buffer.from(publicKeyHex.slice(0, 64), 'hex').toString('base64url'),
        y: Buffer.from(publicKeyHex.slice(64), 'hex').toString('base64url'),
      },
      format: 'jwk',
    });
    const derived = createPublicKey(rebuilt).export({ format: 'jwk' }) as { x: string; y: string };
    const derivedHex =
      Buffer.from(derived.x, 'base64url').toString('hex') + Buffer.from(derived.y, 'base64url').toString('hex');
    expect(derivedHex).toBe(publicKeyHex);

    // Sanity: the rebuilt key signs and the stored public key verifies.
    const msg = Buffer.from('round-trip');
    expect(verify('sha256', msg, nodePublicKey, sign('sha256', msg, rebuilt))).toBe(true);
  });
});

describe('EmailAuthService — time-bounded lockout', () => {
  const email = 'locked@example.com';

  // In-memory stand-in for EmailAuthRepository with the same upsert semantics
  // as saveCode: attempts survive a resend while the previous row is still
  // live, and reset to 0 once the previous row has expired.
  function setup() {
    const rows = new Map<string, any>();
    const repo = {
      getCode: jest.fn((e: string) => rows.get(e)),
      saveCode: jest.fn((e: string, codeHash: string, expiresAt: number) => {
        const now = Date.now();
        const prev = rows.get(e);
        const attempts = prev && prev.expires_at >= now ? prev.attempts : 0;
        rows.set(e, { email: e, code_hash: codeHash, expires_at: expiresAt, attempts, created_at: now });
      }),
      deleteCode: jest.fn((e: string) => rows.delete(e)),
      incrementAttempts: jest.fn((e: string) => {
        const row = rows.get(e);
        if (row) row.attempts += 1;
      }),
      getWallet: jest.fn().mockReturnValue(undefined),
      saveWallet: jest.fn(),
    };
    const stellar = { deployWallet: jest.fn().mockResolvedValue('CWALLET') };
    const faucet = { tryConsume: jest.fn().mockReturnValue(false), fund: jest.fn() };
    const sender = { send: jest.fn() };
    const svc = new EmailAuthService(config(), repo as any, stellar as any, {} as any, faucet as any, sender as any);
    const sentCode = (call: number) => /sign-in code is (\d{6})/.exec(sender.send.mock.calls[call][2])![1];
    return { svc, rows, sender, sentCode };
  }

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('locks after five wrong guesses, then accepts a new code once the TTL has passed', async () => {
    const { svc, rows, sentCode } = setup();
    await svc.requestCode(email);
    const firstCode = sentCode(0);
    const wrong = firstCode === '000000' ? '111111' : '000000';

    for (let i = 0; i < 5; i++) {
      await expect(svc.verifyCode(email, wrong)).rejects.toThrow('Incorrect code.');
    }
    expect(rows.get(email).attempts).toBe(5);
    await expect(svc.verifyCode(email, firstCode)).rejects.toThrow('Too many incorrect attempts');

    // Wait past the code TTL (600s) so the lockout lapses.
    jest.advanceTimersByTime(601_000);

    await svc.requestCode(email);
    expect(rows.get(email).attempts).toBe(0);
    const newCode = sentCode(1);
    await expect(svc.verifyCode(email, newCode)).resolves.toMatchObject({ address: 'CWALLET' });
  });

  it('does not reset the attempts counter on a resend during an active lockout', async () => {
    const { svc, rows, sentCode } = setup();
    await svc.requestCode(email);
    const firstCode = sentCode(0);
    const wrong = firstCode === '000000' ? '111111' : '000000';

    for (let i = 0; i < 5; i++) {
      await expect(svc.verifyCode(email, wrong)).rejects.toThrow('Incorrect code.');
    }
    expect(rows.get(email).attempts).toBe(5);

    // Cooldown has elapsed but the code TTL has not: the resend must keep the counter.
    jest.advanceTimersByTime(60_000);
    await svc.requestCode(email);
    expect(rows.get(email).attempts).toBe(5);
    await expect(svc.verifyCode(email, sentCode(1))).rejects.toThrow('Too many incorrect attempts');
  });
});
