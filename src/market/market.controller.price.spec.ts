import { ConfigService } from '@nestjs/config';
import { MarketController } from './market.controller';
import type { MarketService } from './market.service';
import type { MarketFactoryService } from './market-factory.service';
import type { StellarService } from './stellar.service';
import type { FaucetService } from './faucet.service';
import type { OddsSnapshotRepository } from './odds-snapshot.repository';

function makeController(opts: {
  yesBps: number;
  noBps: number;
  pastSnapshot?: { yesBps: number; noBps: number; capturedAt: number };
}) {
  const stellar = { getPrice: jest.fn().mockResolvedValue({ yesBps: opts.yesBps, noBps: opts.noBps }) } as unknown as StellarService;
  const oddsSnapshots = {
    closestBefore: jest.fn().mockReturnValue(opts.pastSnapshot),
  } as unknown as OddsSnapshotRepository;
  const config = { get: (key: string) => (key === 'oddsChangeWindowSecs' ? 3600 : undefined) } as unknown as ConfigService;

  const controller = new MarketController(
    {} as MarketService,
    {} as MarketFactoryService,
    stellar,
    {} as FaucetService,
    config,
    oddsSnapshots,
    { recordAdminAction: jest.fn() } as unknown as import('./admin-activity.repository').AdminActivityRepository,
  );
  return { controller, oddsSnapshots };
}

describe('MarketController.price — the "Chg" figure the frontend ticker shows', () => {
  it('reports a real yesBpsChange when a snapshot from the configured window exists', async () => {
    const { controller, oddsSnapshots } = makeController({
      yesBps: 6200,
      noBps: 3800,
      pastSnapshot: { yesBps: 5000, noBps: 5000, capturedAt: 1000 },
    });

    const result = await controller.price('C1');

    expect(result).toEqual({ yesBps: 6200, noBps: 3800, yesBpsChange: 1200 });
    expect(oddsSnapshots.closestBefore).toHaveBeenCalledWith('C1', expect.any(Number));
  });

  it('reports null, not 0, when no snapshot exists that far back yet', async () => {
    const { controller } = makeController({ yesBps: 5000, noBps: 5000, pastSnapshot: undefined });

    const result = await controller.price('C1');

    expect(result.yesBpsChange).toBeNull();
  });
});

describe('MarketController.retryPending — async background retries', () => {
  it('returns 202 promptly without waiting for slow settles across three pending markets', async () => {
    const pending = [
      { id: 'm1', contractId: 'C1', endTime: Date.now() - 1000 },
      { id: 'm2', contractId: 'C2', endTime: Date.now() - 1000 },
      { id: 'm3', contractId: 'C3', endTime: Date.now() - 1000 },
    ];
    const trySettle = jest.fn(
      () => new Promise<void>((resolve) => setTimeout(resolve, 200)),
    );
    const markets = {
      listPending: jest.fn().mockResolvedValue(pending),
      trySettle,
      tryCancel: jest.fn(),
      recordRetryError: jest.fn(),
    } as unknown as MarketService;

    const controller = new MarketController(
      markets,
      {} as MarketFactoryService,
      {} as StellarService,
      {} as FaucetService,
      { get: () => undefined } as unknown as ConfigService,
      {} as OddsSnapshotRepository,
      { recordAdminAction: jest.fn() } as unknown as import('./admin-activity.repository').AdminActivityRepository,
    );

    const started = Date.now();
    const result = await controller.retryPending();
    const elapsed = Date.now() - started;

    expect(result).toEqual({ queued: ['m1', 'm2', 'm3'] });
    expect(elapsed).toBeLessThan(100);
    expect(trySettle).not.toHaveBeenCalled();

    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(trySettle).toHaveBeenCalledTimes(3);
  });
});
