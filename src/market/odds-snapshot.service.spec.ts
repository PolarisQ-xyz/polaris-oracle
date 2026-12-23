import { ConfigService } from '@nestjs/config';
import { OddsSnapshotService } from './odds-snapshot.service';
import type { MarketService } from './market.service';
import type { PerpetualService } from './perpetual.service';
import type { StellarService } from './stellar.service';
import type { OddsSnapshotRepository } from './odds-snapshot.repository';
import type { WatchedMarket, WatchedPerpetual } from './market.types';

function watchedMarket(overrides: Partial<WatchedMarket> = {}): WatchedMarket {
  const now = Date.now();
  return {
    contractId: 'C1',
    strikePriceCents: '1000',
    expiry: Math.floor(now / 1000) + 3600,
    gracePeriodSecs: 3600,
    feedId: 100,
    status: 'watching',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function watchedPerpetual(overrides: Partial<WatchedPerpetual> = {}): WatchedPerpetual {
  const now = Date.now();
  return {
    contractId: 'P1',
    feedId: 200,
    status: 'watching',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeConfig() {
  return { get: () => 300 } as unknown as ConfigService;
}

function makePerpetuals(list: WatchedPerpetual[] = []) {
  return { list: jest.fn().mockReturnValue(list) } as unknown as PerpetualService;
}

describe('OddsSnapshotService.run()', () => {
  it('records a snapshot for every open market, skipping closed ones', async () => {
    const markets = {
      list: jest.fn().mockReturnValue([
        watchedMarket({ contractId: 'C1', status: 'watching' }),
        watchedMarket({ contractId: 'C2', status: 'settled' }),
      ]),
    } as unknown as MarketService;
    const stellar = { getPrice: jest.fn().mockResolvedValue({ yesBps: 6000, noBps: 4000 }) } as unknown as StellarService;
    const snapshots = { record: jest.fn(), pruneOlderThan: jest.fn() } as unknown as OddsSnapshotRepository;

    const svc = new OddsSnapshotService(markets, makePerpetuals(), stellar, snapshots, makeConfig());
    await svc.run();

    expect(stellar.getPrice).toHaveBeenCalledTimes(1);
    expect(stellar.getPrice).toHaveBeenCalledWith('C1');
    expect(snapshots.record).toHaveBeenCalledWith('C1', 6000, 4000);
    expect(snapshots.pruneOlderThan).toHaveBeenCalled();
  });

  it('snapshots pending markets (still Open on-chain) but not settled or cancelled ones', async () => {
    const markets = {
      list: jest.fn().mockReturnValue([
        watchedMarket({ contractId: 'C1', status: 'pending' }),
        watchedMarket({ contractId: 'C2', status: 'settled' }),
        watchedMarket({ contractId: 'C3', status: 'cancelled' }),
      ]),
    } as unknown as MarketService;
    const stellar = { getPrice: jest.fn().mockResolvedValue({ yesBps: 6000, noBps: 4000 }) } as unknown as StellarService;
    const snapshots = { record: jest.fn(), pruneOlderThan: jest.fn() } as unknown as OddsSnapshotRepository;

    const svc = new OddsSnapshotService(markets, makePerpetuals(), stellar, snapshots, makeConfig());
    await svc.run();

    expect(snapshots.record).toHaveBeenCalledTimes(1);
    expect(snapshots.record).toHaveBeenCalledWith('C1', 6000, 4000);
  });

  it('records a snapshot for watching perpetuals via getPerpetualPrice', async () => {
    const markets = { list: jest.fn().mockReturnValue([]) } as unknown as MarketService;
    const perpetuals = makePerpetuals([
      watchedPerpetual({ contractId: 'P1', status: 'watching' }),
      watchedPerpetual({ contractId: 'P2', status: 'settled' }),
    ]);
    const stellar = {
      getPrice: jest.fn(),
      getPerpetualPrice: jest.fn().mockResolvedValue({ yesBps: 5500, noBps: 4500 }),
    } as unknown as StellarService;
    const snapshots = { record: jest.fn(), pruneOlderThan: jest.fn() } as unknown as OddsSnapshotRepository;

    const svc = new OddsSnapshotService(markets, perpetuals, stellar, snapshots, makeConfig());
    await svc.run();

    expect(stellar.getPerpetualPrice).toHaveBeenCalledTimes(1);
    expect(stellar.getPerpetualPrice).toHaveBeenCalledWith('P1');
    expect(snapshots.record).toHaveBeenCalledWith('P1', 5500, 4500);
  });

  it('a failed price read for one market does not stop the rest from being recorded', async () => {
    const markets = {
      list: jest.fn().mockReturnValue([
        watchedMarket({ contractId: 'C1', status: 'watching' }),
        watchedMarket({ contractId: 'C2', status: 'watching' }),
      ]),
    } as unknown as MarketService;
    const stellar = {
      getPrice: jest.fn().mockImplementation(async (id: string) => {
        if (id === 'C1') throw new Error('RPC hiccup');
        return { yesBps: 5000, noBps: 5000 };
      }),
    } as unknown as StellarService;
    const snapshots = { record: jest.fn(), pruneOlderThan: jest.fn() } as unknown as OddsSnapshotRepository;

    const svc = new OddsSnapshotService(markets, makePerpetuals(), stellar, snapshots, makeConfig());
    await svc.run();

    expect(snapshots.record).toHaveBeenCalledTimes(1);
    expect(snapshots.record).toHaveBeenCalledWith('C2', 5000, 5000);
  });
});
