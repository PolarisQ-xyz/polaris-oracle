import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { EmailAuthService } from './email-auth.service';
import { EmailAuthRepository } from './email-auth.repository';
import { ConsoleEmailSender } from './email-sender';

// Hand-rolled fakes rather than a Nest TestingModule — mirrors the pattern
// used elsewhere in this repo (see market.service.spec.ts) for keeping unit
// tests fast and independent of the real Stellar SDK / relay.

function config(overrides: Record<string, unknown> = {}): ConfigService {
  const values: Record<string, unknown> = {
    emailLoginEnabled: true,
    emailCodeMaxPerHourPerAddress: 5,
    emailCodeGlobalMaxPerHour: 100,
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
    incrementAttempts: jest.fn(),
    getWallet: jest.fn().mockReturnValue(undefined),
    getPendingKey: jest.fn().mockReturnValue(undefined),
    savePendingKey: jest.fn(),
    completeWallet: jest.fn(),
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
    const stellar = { ensureWallet: jest.fn().mockResolvedValue('CNEWWALLETADDRESS') };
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
    const stellar = { ensureWallet: jest.fn().mockResolvedValue('CNEWWALLETADDRESS2') };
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
      created_at: Date.now(),
    });
    const stellar = { ensureWallet: jest.fn() };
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
    expect(stellar.ensureWallet).not.toHaveBeenCalled();
    expect(faucet.tryConsume).not.toHaveBeenCalled();
  });
});

describe('EmailAuthService with a real database', () => {
  const email = 'user@example.com';
  const pubOf = (call: unknown[]) => (call[1] as Buffer).toString('hex');

  function setup(overrides: Record<string, unknown> = {}) {
    const cfg = config(overrides);
    const repo = new EmailAuthRepository(':memory:', cfg);
    const stellar = { ensureWallet: jest.fn().mockResolvedValue('CWALLET') };
    const faucet = { tryConsume: jest.fn().mockReturnValue(false), fund: jest.fn() };
    const codes: string[] = [];
    const sender = {
      send: jest.fn(async (_to: string, _s: string, body: string) => {
        codes.push(/\d{6}/.exec(body)![0]);
      }),
    };
    const make = () => new EmailAuthService(cfg, repo, stellar as any, {} as any, faucet as any, sender as any);
    return { svc: make(), restart: make, repo, stellar, sender, codes };
  }
  const status = (p: Promise<unknown>) => p.then(() => 200, (e) => (e.getStatus ? e.getStatus() : e.message));

  it('answers 503 and does nothing when email login is off', async () => {
    const { svc, repo, sender } = setup({ emailLoginEnabled: false });
    expect(await status(svc.requestCode(email))).toBe(503);
    expect(await status(svc.verifyCode(email, '123456'))).toBe(503);
    expect(sender.send).not.toHaveBeenCalled();
    expect(repo.getCode(email)).toBeUndefined();
  });

  it('a failed send leaves no cooldown behind, so the user can retry at once', async () => {
    const { svc, sender, codes } = setup();
    sender.send.mockRejectedValueOnce(new Error('provider down'));
    expect(await status(svc.requestCode(email))).toBe(503);
    expect(await status(svc.requestCode(email))).toBe(200);
    expect(codes).toHaveLength(1);
    expect(await status(svc.requestCode(email))).toMatch(/Please wait/);
  });

  it('caps codes per address and in total', async () => {
    const perAddress = setup({ emailCodeResendCooldownSecs: 0, emailCodeMaxPerHourPerAddress: 2 });
    expect(await status(perAddress.svc.requestCode(email))).toBe(200);
    expect(await status(perAddress.svc.requestCode(' USER@example.com '))).toBe(200);
    expect(await status(perAddress.svc.requestCode(email))).toBe(429);
    expect(await status(perAddress.svc.requestCode('other@example.com'))).toBe(200);

    const total = setup({ emailCodeGlobalMaxPerHour: 2 });
    for (const [who, want] of [['a@x.io', 200], ['b@x.io', 200], ['c@x.io', 429]] as const) {
      expect(await status(total.svc.requestCode(who))).toBe(want);
    }
    expect(total.sender.send).toHaveBeenCalledTimes(2);
  });

  it('has the key stored before the deploy is sent', async () => {
    const { svc, repo, stellar, codes } = setup();
    stellar.ensureWallet.mockImplementation(async (_f: string, pk: Buffer) => {
      expect(repo.getPendingKey(email)?.public_key_hex).toBe(pk.toString('hex'));
      return 'CWALLET';
    });
    await svc.requestCode(email);
    await svc.verifyCode(email, codes[0]);
    expect(repo.getWallet(email)).toMatchObject({ address: 'CWALLET', public_key_hex: pubOf(stellar.ensureWallet.mock.calls[0]) });
    expect(repo.getPendingKey(email)).toBeUndefined();
  });

  it('after a crash or failure mid-deploy, the next sign-in resumes with the same key', async () => {
    const { svc, restart, repo, stellar, codes } = setup({ emailCodeResendCooldownSecs: 0 });
    stellar.ensureWallet.mockRejectedValueOnce(new Error('timed out'));
    await svc.requestCode(email);
    expect(await status(svc.verifyCode(email, codes[0]))).toBe(503);
    expect(repo.getWallet(email)).toBeUndefined();

    const next = restart();
    await next.requestCode(email);
    await next.verifyCode(email, codes[1]);
    expect(pubOf(stellar.ensureWallet.mock.calls[1])).toBe(pubOf(stellar.ensureWallet.mock.calls[0]));
    expect(repo.getWallet(email)?.address).toBe('CWALLET');
  });

  it('two sign-ins for a new email at once create one wallet', async () => {
    const { svc, stellar, codes } = setup({ emailCodeResendCooldownSecs: 0 });
    let deployed!: (address: string) => void;
    stellar.ensureWallet.mockReturnValue(new Promise((r) => (deployed = r)));
    await svc.requestCode(email);
    const first = svc.verifyCode(email, codes[0]);
    await svc.requestCode(email);
    const second = svc.verifyCode(email, codes[1]);
    deployed('CWALLET');
    expect((await first).address).toBe('CWALLET');
    expect((await second).address).toBe('CWALLET');
    expect(stellar.ensureWallet).toHaveBeenCalledTimes(1);
  });

  it('accepts a code only once', async () => {
    const { svc, codes } = setup();
    await svc.requestCode(email);
    const results = await Promise.all([1, 2].map(() => status(svc.verifyCode(email, codes[0]))));
    expect(results[0]).toBe(200);
    expect(results[1]).toMatch(/No code was requested/);
  });
});

describe('ConsoleEmailSender', () => {
  it.each([{ NODE_ENV: 'production' }, { FLY_APP_NAME: 'app' }])('refuses to log a code in production (%p)', async (env) => {
    const saved = { ...process.env };
    Object.assign(process.env, env);
    try {
      const sender = new ConsoleEmailSender();
      const log = jest.spyOn((sender as any).logger, 'log').mockImplementation(() => undefined);
      await expect(sender.send('a@x.io', 's', 'code 123456')).rejects.toThrow();
      expect(log).not.toHaveBeenCalled();
    } finally {
      process.env = saved;
    }
  });
});
