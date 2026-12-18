import { MarketFactoryService } from './market-factory.service';
import { MarketRepository } from './market.repository';

describe('MarketFactoryService factory_runs retention', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;

  function createService(repo: Partial<MarketRepository>, retentionDays?: number) {
    const config = {
      get: jest.fn((key: string) => {
        if (key === 'MARKET_FACTORY_RETENTION_DAYS') {
          return retentionDays === undefined ? undefined : String(retentionDays);
        }
        return undefined;
      }),
    };
    return new MarketFactoryService(repo as MarketRepository, config as any);
  }

  it('prunes factory_runs older than the default 30 day retention at the end of run()', async () => {
    const repo = {
      listFeeds: jest.fn().mockResolvedValue([]),
      pruneFactoryRunsOlderThan: jest.fn().mockResolvedValue(0),
    };
    const service = createService(repo);

    const before = Date.now();
    await service.run();
    const after = Date.now();

    expect(repo.pruneFactoryRunsOlderThan).toHaveBeenCalledTimes(1);
    const cutoff = repo.pruneFactoryRunsOlderThan.mock.calls[0][0];
    expect(cutoff).toBeGreaterThanOrEqual(before - 30 * DAY_MS);
    expect(cutoff).toBeLessThanOrEqual(after - 30 * DAY_MS);
  });

  it('uses a configurable retention period when provided', async () => {
    const repo = {
      listFeeds: jest.fn().mockResolvedValue([]),
      pruneFactoryRunsOlderThan: jest.fn().mockResolvedValue(0),
    };
    const service = createService(repo, 7);

    const before = Date.now();
    await service.run();
    const after = Date.now();

    expect(repo.pruneFactoryRunsOlderThan).toHaveBeenCalledTimes(1);
    const cutoff = repo.pruneFactoryRunsOlderThan.mock.calls[0][0];
    expect(cutoff).toBeGreaterThanOrEqual(before - 7 * DAY_MS);
    expect(cutoff).toBeLessThanOrEqual(after - 7 * DAY_MS);
  });
});
