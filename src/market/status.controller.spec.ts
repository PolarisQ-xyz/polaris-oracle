import type { AddressInfo } from 'node:net';
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { HealthService } from './health.service';
import { MarketRepository } from './market.repository';
import { StatusController } from './status.controller';
import { StellarService } from './stellar.service';

const nowSecs = () => Math.floor(Date.now() / 1000);

function setup(opts: { markets?: object[]; vaultBalance?: jest.Mock; config?: Record<string, unknown> } = {}) {
  const vaultBalance = opts.vaultBalance ?? jest.fn().mockResolvedValue(5_000_000_000n);
  const values: Record<string, unknown> = {
    vaultContract: 'CVAULT',
    marketFactoryInitialLiquidityStroops: '1000000000',
    stellarNetwork: 'testnet',
    emailLoginEnabled: false,
    ...opts.config,
  };
  const markets = { getAll: () => opts.markets ?? [{ status: 'watching', expiry: nowSecs() + 60 }] };
  const config = { get: (k: string) => values[k] };
  const health = new HealthService(markets as unknown as MarketRepository, { vaultBalance } as unknown as StellarService, config as unknown as ConfigService);
  return { health, vaultBalance, config };
}

describe('HealthService', () => {
  afterEach(() => jest.useRealTimers());

  it('is ok with an open market and a funded vault', async () => {
    await expect(setup().health.check()).resolves.toEqual({ status: 'ok', openMarkets: 1, reasons: [] });
  });

  it('counts only markets that can still be traded', async () => {
    const { health } = setup({
      markets: [
        { status: 'watching', expiry: nowSecs() - 1 },
        { status: 'pending', expiry: nowSecs() + 60 },
        { status: 'settled', expiry: nowSecs() - 60 },
      ],
    });
    await expect(health.check()).resolves.toEqual({
      status: 'degraded',
      openMarkets: 0,
      reasons: ['No market is open for trading.'],
    });
  });

  it('reports a short vault without its balance or address', async () => {
    const { health } = setup({ vaultBalance: jest.fn().mockResolvedValue(19_999_999n) });
    const report = await health.check();
    expect(report).toMatchObject({ status: 'degraded', openMarkets: 1 });
    expect(report.reasons).toHaveLength(1);
    expect(report.reasons[0]).toMatch(/too low/);
    expect(JSON.stringify(report)).not.toMatch(/19999999|CVAULT/);
  });

  it('reports an unreadable vault without the raw error, and an unconfigured one', async () => {
    const failing = setup({ vaultBalance: jest.fn().mockRejectedValue(new Error('secret-host:443 refused')) });
    const report = await failing.health.check();
    expect(report.reasons).toEqual(['The vault that funds new markets could not be checked.']);
    const none = setup({ config: { vaultContract: undefined } });
    expect((await none.health.check()).status).toBe('degraded');
    expect(none.vaultBalance).not.toHaveBeenCalled();
  });

  it('reads the chain once a minute however often it is asked, concurrently or not', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const { health, vaultBalance } = setup();
      await Promise.all([health.check(), health.check(), health.check()]);
      for (let i = 0; i < 20; i++) await health.check();
      expect(vaultBalance).toHaveBeenCalledTimes(1);
      now.mockReturnValue(1_061_000);
      await health.check();
      expect(vaultBalance).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('answers promptly while the RPC node hangs, and recovers afterwards', async () => {
    jest.useFakeTimers();
    const vaultBalance = jest.fn().mockReturnValueOnce(new Promise(() => undefined)).mockResolvedValue(5_000_000_000n);
    const { health } = setup({ vaultBalance, markets: [{ status: 'watching', expiry: nowSecs() + 9999 }] });
    const first = health.check();
    await jest.advanceTimersByTimeAsync(1_500);
    expect((await first).reasons).toEqual(['The vault that funds new markets has not been checked yet.']);
    await jest.advanceTimersByTimeAsync(20_000); // the hung read is given up on
    expect((await health.check()).reasons).toEqual(['The vault that funds new markets could not be checked.']);
    await jest.advanceTimersByTimeAsync(60_000);
    await health.check(); // stale answer, starts a refresh
    await jest.advanceTimersByTimeAsync(0);
    expect((await health.check()).status).toBe('ok');
  });
});

describe('StatusController over HTTP', () => {
  let app: INestApplication;
  afterEach(() => app?.close());

  it('answers 200 even when degraded, and exposes only the agreed config', async () => {
    const { health, config } = setup({ markets: [], vaultBalance: jest.fn().mockRejectedValue(new Error('x')) });
    const mod = await Test.createTestingModule({
      controllers: [StatusController],
      providers: [
        { provide: HealthService, useValue: health },
        { provide: ConfigService, useValue: config },
      ],
    }).compile();
    app = mod.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    const base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;

    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'degraded', openMarkets: 0 });
    expect(await (await fetch(`${base}/config/public`)).json()).toEqual({ network: 'testnet', emailLoginEnabled: false });
  });
});
