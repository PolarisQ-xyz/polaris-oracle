import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { EmailAuthService } from './email-auth.service';
import { EmailAuthRepository } from './email-auth.repository';
import { ConsoleEmailSender, EmailDeliveryUnknownError, ResendEmailSender } from './email-sender';
import { encryptAtRest } from './email-crypto';
import { generateP256Keypair } from './email-wallet-signer';

// Hand-rolled fakes rather than a Nest TestingModule — mirrors the pattern
// used elsewhere in this repo (see market.service.spec.ts) for keeping unit
// tests fast and independent of the real Stellar SDK / relay.

function config(overrides: Record<string, unknown> = {}): ConfigService {
  const values: Record<string, unknown> = {
    emailLoginEnabled: true,
    emailCodeMaxPerHourPerAddress: 5,
    emailCodeMaxPerHourPerClient: 100,
    emailCodeGlobalMaxPerHour: 100,
    relaySubmitMaxPerMinute: 30,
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
    expect(await status(svc.requestCode(email, 'IP'))).toBe(503);
    expect(await status(svc.verifyCode(email, '123456'))).toBe(503);
    expect(sender.send).not.toHaveBeenCalled();
    expect(repo.getCode(email)).toBeUndefined();
  });

  it('a failed send leaves no cooldown behind, so the user can retry at once', async () => {
    const { svc, sender, codes } = setup();
    sender.send.mockRejectedValueOnce(new Error('provider down'));
    expect(await status(svc.requestCode(email, 'IP'))).toBe(503);
    expect(await status(svc.requestCode(email, 'IP'))).toBe(200);
    expect(codes).toHaveLength(1);
    expect(await status(svc.requestCode(email, 'IP'))).toMatch(/Please wait/);
  });

  it('caps codes per address and in total', async () => {
    const perAddress = setup({ emailCodeResendCooldownSecs: 0, emailCodeMaxPerHourPerAddress: 2 });
    expect(await status(perAddress.svc.requestCode(email, 'IP'))).toBe(200);
    expect(await status(perAddress.svc.requestCode(' USER@example.com ', 'IP'))).toBe(200);
    expect(await status(perAddress.svc.requestCode(email, 'IP'))).toBe(429);
    expect(await status(perAddress.svc.requestCode('other@example.com', 'IP'))).toBe(200);

    const total = setup({ emailCodeGlobalMaxPerHour: 2 });
    for (const [who, want] of [['a@x.io', 200], ['b@x.io', 200], ['c@x.io', 429]] as const) {
      expect(await status(total.svc.requestCode(who, 'IP'))).toBe(want);
    }
    expect(total.sender.send).toHaveBeenCalledTimes(2);
  });

  it('one client cannot use up everyone else\'s codes', async () => {
    const { svc } = setup({ emailCodeMaxPerHourPerClient: 2, emailCodeGlobalMaxPerHour: 3 });
    const asked = [];
    for (let i = 0; i < 5; i++) asked.push(await status(svc.requestCode(`fake${i}@x.io`, 'ATTACKER')));
    expect(asked).toEqual([200, 200, 429, 429, 429]);
    expect(await status(svc.requestCode(email, 'IP'))).toBe(200);
  });

  it('a code whose delivery is uncertain still works when it arrives', async () => {
    const { svc, sender, codes } = setup();
    const record = sender.send.getMockImplementation() as (...a: unknown[]) => Promise<void>;
    sender.send.mockImplementationOnce((async (...a: unknown[]) => {
      await record(...a);
      throw new EmailDeliveryUnknownError('timeout');
    }) as never);
    expect(await status(svc.requestCode(email, 'IP'))).toBe(200);
    expect(await status(svc.verifyCode(email, codes[0]))).toBe(200);
  });

  it('tells a refused email from one with no answer', async () => {
    const resend = new ResendEmailSender(config({ resendApiKey: 'k', emailFrom: 'f' }));
    const fetchMock = jest.spyOn(global, 'fetch');
    try {
      fetchMock.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));
      await expect(resend.send('a', 'b', 'c')).rejects.toBeInstanceOf(EmailDeliveryUnknownError);
      fetchMock.mockResolvedValueOnce(new Response('no', { status: 422 }));
      jest.spyOn((resend as any).logger, 'error').mockImplementation(() => undefined);
      await expect(resend.send('a', 'b', 'c')).rejects.not.toBeInstanceOf(EmailDeliveryUnknownError);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('has the key stored before the deploy is sent', async () => {
    const { svc, repo, stellar, codes } = setup();
    stellar.ensureWallet.mockImplementation(async (_f: string, pk: Buffer) => {
      expect(repo.getPendingKey(email)?.public_key_hex).toBe(pk.toString('hex'));
      return 'CWALLET';
    });
    await svc.requestCode(email, 'IP');
    await svc.verifyCode(email, codes[0]);
    expect(repo.getWallet(email)).toMatchObject({ address: 'CWALLET', public_key_hex: pubOf(stellar.ensureWallet.mock.calls[0]) });
    expect(repo.getPendingKey(email)).toBeUndefined();
  });

  it('after a crash or failure mid-deploy, the next sign-in resumes with the same key', async () => {
    const { svc, restart, repo, stellar, codes } = setup({ emailCodeResendCooldownSecs: 0 });
    stellar.ensureWallet.mockRejectedValueOnce(new Error('timed out'));
    await svc.requestCode(email, 'IP');
    expect(await status(svc.verifyCode(email, codes[0]))).toBe(503);
    expect(repo.getWallet(email)).toBeUndefined();

    const next = restart();
    await next.requestCode(email, 'IP');
    await next.verifyCode(email, codes[1]);
    expect(pubOf(stellar.ensureWallet.mock.calls[1])).toBe(pubOf(stellar.ensureWallet.mock.calls[0]));
    expect(repo.getWallet(email)?.address).toBe('CWALLET');
  });

  it('two sign-ins for a new email at once create one wallet', async () => {
    const { svc, stellar, codes } = setup({ emailCodeResendCooldownSecs: 0 });
    let deployed!: (address: string) => void;
    stellar.ensureWallet.mockReturnValue(new Promise((r) => (deployed = r)));
    await svc.requestCode(email, 'IP');
    const first = svc.verifyCode(email, codes[0]);
    await svc.requestCode(email, 'IP');
    const second = svc.verifyCode(email, codes[1]);
    deployed('CWALLET');
    expect((await first).address).toBe('CWALLET');
    expect((await second).address).toBe('CWALLET');
    expect(stellar.ensureWallet).toHaveBeenCalledTimes(1);
  });

  it('accepts a code only once', async () => {
    const { svc, codes } = setup();
    await svc.requestCode(email, 'IP');
    const results = await Promise.all([1, 2].map(() => status(svc.verifyCode(email, codes[0]))));
    expect(results[0]).toBe(200);
    expect(results[1]).toMatch(/No code was requested/);
  });
});

describe('EmailAuthService.trade', () => {
  const ID = '3f0b8f0e-6a55-4c1e-9d0a-0d1c2b3a4f5e';
  const OTHER = '3f0b8f0e-6a55-4c1e-9d0a-0d1c2b3a4f5f';

  function setup(overrides: Record<string, unknown> = {}) {
    const cfg = config({ emailWalletRpId: 'localhost', emailWalletOrigin: 'http://localhost:3000', ...overrides });
    const repo = new EmailAuthRepository(':memory:', cfg);
    const { privateKey, publicKey } = generateP256Keypair();
    for (const email of ['a@b.c', 'd@e.f']) {
      repo.savePendingKey(email, publicKey.toString('hex'), encryptAtRest(privateKey, '11'.repeat(32)));
      repo.completeWallet(email, `CWALLET-${email}`);
    }
    let sent = 0;
    const relay = {
      prepare: jest.fn().mockResolvedValue({ signaturePayloadHex: '22'.repeat(32), entryXdr: 'x', validUntilLedgerSeq: 1 }),
      submit: jest.fn(async () => ({ txHash: `tx${++sent}`, walletAddress: 'CWALLET' })),
    };
    const make = () => new EmailAuthService(cfg, repo, {} as any, relay as any, {} as any, {} as any);
    const svc = make();
    const buy = (id?: string, email = 'a@b.c', on = svc) => on.trade(email, id, 'CMARKET', 'buy', { amount: '1' });
    return { buy, restart: make, relay };
  }
  const status = (p: Promise<unknown>) => p.then(() => 200, (e) => e.getStatus?.());

  it('a request re-sent while the first is running, or after it, trades once and gets the same answer', async () => {
    const { buy, relay } = setup();
    const [a, b] = await Promise.all([buy(ID), buy(ID.toUpperCase())]);
    const c = await buy(ID);
    expect(relay.submit).toHaveBeenCalledTimes(1);
    expect([a, b, c].map((r) => r.txHash)).toEqual(['tx1', 'tx1', 'tx1']);
  });

  it('new ids, other users and callers without an id all trade', async () => {
    const { buy, relay } = setup();
    await buy(ID);
    await buy(OTHER);
    await buy(ID, 'd@e.f');
    await buy();
    await buy();
    expect(relay.submit).toHaveBeenCalledTimes(5);
  });

  it('a repeat of a failed trade fails the same way and is not sent again', async () => {
    const { buy, relay } = setup();
    relay.submit.mockRejectedValue(new Error('boom'));
    await expect(buy(ID)).rejects.toThrow('boom');
    await expect(buy(ID)).rejects.toThrow('boom');
    expect(relay.submit).toHaveBeenCalledTimes(1);
  });

  it('after a restart a repeat answers 504 instead of trading', async () => {
    const { buy, restart, relay } = setup();
    await buy(ID);
    expect(await status(buy(ID, 'a@b.c', restart()))).toBe(504);
    expect(relay.submit).toHaveBeenCalledTimes(1);
  });

  it('limits trades per user, and repeats do not count', async () => {
    const { buy } = setup({ relaySubmitMaxPerMinute: 1 });
    await buy(ID);
    expect(await status(buy(ID))).toBe(200);
    expect(await status(buy(OTHER))).toBe(429);
    expect(await status(buy(OTHER, 'd@e.f'))).toBe(200);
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
