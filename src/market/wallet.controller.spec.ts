import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Controller, Get, INestApplication, UseGuards, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { StrKey } from '@stellar/stellar-sdk';
import Database from 'better-sqlite3';
import { AdminActivityRepository } from './admin-activity.repository';
import { AdminGuard } from './admin.guard';
import { AuthRelayService, UnconfirmedTransactionException } from './auth-relay.service';
import { TradeRecorder } from './trade-recorder.service';
import { MARKETS_DB_PATH } from './market.repository';
import { PasskeyWalletRepository } from './passkey-wallet.repository';
import { PerpetualRepository, PERPETUALS_DB_PATH } from './perpetual.repository';
import { StellarService } from './stellar.service';
import { WalletController } from './wallet.controller';
import { WalletDeployRateLimiter } from './wallet-deploy-rate-limiter.service';

@Controller('a')
@UseGuards(AdminGuard)
class AdminA {
  @Get() ok() { return 'ok'; }
}
@Controller('b')
@UseGuards(AdminGuard)
class AdminB {
  @Get() ok() { return 'ok'; }
}

const key = () => `04${randomBytes(64).toString('hex')}`;
const cred = () => randomBytes(32).toString('base64url');
const contractId = () => StrKey.encodeContract(randomBytes(32));

// Over real HTTP with the same ValidationPipe as main.ts, because what is
// being tested is mostly what does and doesn't get through it.
describe('WalletController over HTTP', () => {
  let app: INestApplication;
  let base: string;
  let dir: string;
  let dbPath: string;
  const deployed = new Map<string, string>();
  const stellar = {
    findWallet: jest.fn(async (_f: string, pk: Buffer) => deployed.get(pk.toString('hex'))),
    ensureWallet: jest.fn(async (_f: string, pk: Buffer) => {
      const address = contractId();
      deployed.set(pk.toString('hex'), address);
      return address;
    }),
    getFee: jest.fn().mockResolvedValue(100),
  };
  const relay = { prepare: jest.fn().mockResolvedValue({ entryXdr: 'x' }), submit: jest.fn(), landedLate: jest.fn() };

  async function start(limits: Record<string, number> = {}) {
    const values: Record<string, unknown> = {
      smartWalletFactoryContract: 'CFACTORY',
      adminApiKey: 'secret',
      walletDeployMaxPerHour: 100,
      walletDeployGlobalMaxPerHour: 100,
      relayPrepareMaxPerMinute: 1000,
      relaySubmitMaxPerMinute: 1000,
      ...limits,
    };
    const mod = await Test.createTestingModule({
      controllers: [WalletController, AdminA, AdminB],
      providers: [
        { provide: ConfigService, useValue: { get: (k: string) => values[k] } },
        { provide: StellarService, useValue: stellar },
        { provide: AuthRelayService, useValue: relay },
        { provide: MARKETS_DB_PATH, useValue: dbPath },
        { provide: PERPETUALS_DB_PATH, useValue: dbPath },
        AdminActivityRepository,
        PasskeyWalletRepository,
        PerpetualRepository,
        WalletDeployRateLimiter,
        TradeRecorder,
        AdminGuard,
      ],
    }).compile();
    app = mod.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  }

  const get = async (path: string, headers = {}) => {
    const res = await fetch(base + path, { headers });
    return { status: res.status, body: (await res.json().catch(() => undefined)) as any };
  };
  const post = async (path: string, body: unknown, headers = {}) => {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wallets-'));
    dbPath = join(dir, 'markets.db');
    deployed.clear();
    jest.clearAllMocks();
  });
  afterEach(async () => {
    delete process.env.FLY_APP_NAME;
    await app?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('remembers which wallet a passkey belongs to, across a restart', async () => {
    await start();
    const [publicKeyHex, credentialId] = [key(), cred()];
    const { status, body } = await post('/wallets/deploy', { publicKeyHex, credentialId });
    expect(status).toBe(201);
    await app.close();
    await start();
    expect(await get(`/wallets/by-credential?credentialId=${credentialId}`)).toEqual({
      status: 200,
      body: { address: body.address, publicKeyHex },
    });
  });

  it('still accepts old clients that send no credentialId', async () => {
    await start();
    const { status, body } = await post('/wallets/deploy', { publicKeyHex: key() });
    expect(status).toBe(201);
    expect(Object.keys(body)).toEqual(['address']);
  });

  it('refuses to rebind a known credential to another key, and deploys nothing', async () => {
    await start();
    const [first, credentialId] = [key(), cred()];
    await post('/wallets/deploy', { publicKeyHex: first, credentialId });
    const res = await post('/wallets/deploy', { publicKeyHex: key(), credentialId });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ statusCode: 409, message: expect.any(String) });
    expect(stellar.ensureWallet).toHaveBeenCalledTimes(1);
    expect((await get(`/wallets/by-credential?credentialId=${credentialId}`)).body.publicKeyHex).toBe(first);
  });

  it('two different keys racing for one credential: exactly one wins', async () => {
    await start();
    const credentialId = cred();
    const results = await Promise.all([key(), key()].map((publicKeyHex) => post('/wallets/deploy', { publicKeyHex, credentialId })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it('repeating a deploy is free, and lets an existing wallet record its credential', async () => {
    await start({ walletDeployMaxPerHour: 1 });
    const [publicKeyHex, credentialId] = [key(), cred()];
    const first = await post('/wallets/deploy', { publicKeyHex });
    const again = await post('/wallets/deploy', { publicKeyHex: `04${publicKeyHex.slice(2).toUpperCase()}`, credentialId });
    expect(again).toEqual(first);
    expect(stellar.ensureWallet).toHaveBeenCalledTimes(1);
    expect((await get(`/wallets/by-credential?credentialId=${credentialId}`)).status).toBe(200);
  });

  it.each([
    ['padded', `${'A'.repeat(22)}==`],
    ['standard base64', `${'A'.repeat(21)}+/`],
    ['too short', 'AAAA'],
    ['too long', 'A'.repeat(1365)],
    ['a number', 1234567890],
    ['an object', { $gt: '' }],
  ])('rejects a credentialId that is %s', async (_name, credentialId) => {
    await start();
    expect((await post('/wallets/deploy', { publicKeyHex: key(), credentialId })).status).toBe(400);
    expect(stellar.ensureWallet).not.toHaveBeenCalled();
  });

  it('validates lookups, and answers 404 for an unknown passkey', async () => {
    await start();
    expect((await get(`/wallets/by-credential?credentialId=${cred()}`)).status).toBe(404);
    for (const q of ['', '?credentialId=', '?credentialId=a%20b', `?credentialId=${cred()}&credentialId=${cred()}`]) {
      expect((await get(`/wallets/by-credential${q}`)).status).toBe(400);
    }
    for (const q of ['', '?address=', '?address=GABC', `?address=${'C'.repeat(56)}`]) {
      expect((await get(`/wallets/activity${q}`)).status).toBe(400);
    }
    expect((await get('/wallets/resolve?publicKeyHex=zz')).status).toBe(400);
    expect((await get('/wallets/balance?address=nope')).status).toBe(400);
  });

  it('lists the distinct contracts a wallet acted on, with their kind', async () => {
    await start();
    const [wallet, market, perpetual] = [contractId(), contractId(), contractId()];
    app.get(PerpetualRepository).upsert({ contractId: perpetual, status: 'watching', createdAt: 1, updatedAt: 1 });
    const act = (walletAddress: string, id: string) =>
      app.get(AdminActivityRepository).recordWalletAction({
        contractId: id, walletAddress, functionName: 'buy', collateralAmount: '1', feeBps: 1, txHash: 't', source: 'passkey',
      });
    act(wallet, market);
    act(wallet, market);
    act(wallet, perpetual);
    act(contractId(), contractId());
    const { body } = await get(`/wallets/activity?address=${wallet}`);
    expect(body.contracts).toHaveLength(2);
    expect(body.contracts).toEqual(
      expect.arrayContaining([
        { contractId: market, contractKind: 'market' },
        { contractId: perpetual, contractKind: 'perpetual' },
      ]),
    );
    expect((await get(`/wallets/activity?address=${contractId()}`)).body).toEqual({ contracts: [] });
  });

  it('records a trade for /wallets/activity even when the fee lookup fails', async () => {
    await start();
    const [wallet, market] = [contractId(), contractId()];
    relay.submit.mockResolvedValue({ txHash: 'T', walletAddress: wallet });
    stellar.getFee.mockRejectedValueOnce(new Error('rpc down'));
    const res = await post('/wallets/tx/submit', {
      entryXdr: 'x', validUntilLedgerSeq: 1, contractId: market, function: 'buy',
      args: { prediction: 'Yes', collateral_amount: '1', min_shares_out: '0' },
      assertion: { authenticatorDataHex: '', clientDataJsonBase64: '', signatureHex: '' },
    });
    expect(res).toEqual({ status: 201, body: { txHash: 'T' } });
    expect((await get(`/wallets/activity?address=${wallet}`)).body.contracts).toEqual([{ contractId: market, contractKind: 'market' }]);
  });

  it.each([true, false])('a trade unconfirmed at first answers 504, and is listed only if it landed (%s)', async (landed) => {
    await start();
    const [wallet, market] = [contractId(), contractId()];
    relay.submit.mockRejectedValue(new UnconfirmedTransactionException('T', wallet));
    relay.landedLate.mockResolvedValue(landed);
    const res = await post('/wallets/tx/submit', {
      entryXdr: 'x', validUntilLedgerSeq: 1, contractId: market, function: 'redeem', args: {},
      assertion: { authenticatorDataHex: '', clientDataJsonBase64: '', signatureHex: '' },
    });
    expect(res).toMatchObject({ status: 504, body: { message: expect.stringMatching(/not confirmed yet/) } });
    expect((await get(`/wallets/activity?address=${wallet}`)).body.contracts).toHaveLength(landed ? 1 : 0);
  });

  it('limits deploys per client behind Fly, not per proxy, and ignores the header elsewhere', async () => {
    await start({ walletDeployMaxPerHour: 1 });
    const from = (ip: string) => post('/wallets/deploy', { publicKeyHex: key() }, { 'fly-client-ip': ip });
    process.env.FLY_APP_NAME = 'app';
    expect((await from('203.0.113.1')).status).toBe(201);
    expect((await from('203.0.113.1')).status).toBe(429);
    expect((await from('203.0.113.2')).status).toBe(201);
    delete process.env.FLY_APP_NAME;
    expect((await from('203.0.113.3')).status).toBe(201); // the socket address, first use
    expect((await from('203.0.113.4')).status).toBe(429); // same socket, a made-up header changes nothing
  });

  it('limits prepare calls', async () => {
    await start({ relayPrepareMaxPerMinute: 2 });
    const body = { walletAddress: contractId(), contractId: contractId(), function: 'redeem', args: {} };
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await post('/wallets/tx/prepare', body)).status);
    expect(statuses).toEqual([201, 201, 429]);
  });

  it('counts wrong admin keys across controllers, not per controller', async () => {
    await start();
    for (let i = 0; i < 5; i++) {
      expect((await get('/a', { 'x-admin-key': 'no' })).status).toBe(401);
      expect((await get('/b', { 'x-admin-key': 'no' })).status).toBe(401);
    }
    expect((await get('/a', { 'x-admin-key': 'secret' })).status).toBe(429);
    expect((await get('/b', { 'x-admin-key': 'secret' })).status).toBe(429);
  });

  it('starts on an existing production database without touching its rows', async () => {
    const old = new Database(dbPath);
    old.exec(`
      CREATE TABLE wallet_actions (id INTEGER PRIMARY KEY AUTOINCREMENT, contract_id TEXT NOT NULL, wallet_address TEXT NOT NULL,
        function TEXT NOT NULL, collateral_amount TEXT, fee_bps INTEGER, tx_hash TEXT NOT NULL, source TEXT NOT NULL, created_at INTEGER NOT NULL);`);
    const [wallet, market] = [contractId(), contractId()];
    old.prepare(`INSERT INTO wallet_actions VALUES (1, ?, ?, 'buy', '1', 1, 't', 'passkey', 1)`).run(market, wallet);
    old.close();
    await start();
    expect((await get(`/wallets/activity?address=${wallet}`)).body.contracts).toEqual([{ contractId: market, contractKind: 'market' }]);
  });
});
