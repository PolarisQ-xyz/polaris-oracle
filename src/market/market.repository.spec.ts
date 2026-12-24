import { Test } from '@nestjs/testing';
import { DatabaseCloser } from './database.provider';
import { MarketRepository } from './market.repository';
import { AdminActivityRepository } from './admin-activity.repository';

describe('shared DATABASE handle shutdown', () => {
  it('is closed only by DatabaseCloser when the app closes', async () => {
    const closeSpy = jest.fn();
    const db = { close: closeSpy } as any;

    const moduleRef = await Test.createTestingModule({
      providers: [
        { provide: 'DATABASE', useValue: db },
        { provide: DatabaseCloser, useFactory: () => new DatabaseCloser(db) },
        {
          provide: MarketRepository,
          useFactory: () => new MarketRepository(db),
        },
        {
          provide: AdminActivityRepository,
          useFactory: () => new AdminActivityRepository(db),
        },
      ],
    }).compile();

    const app = moduleRef.createNestApplication();
    await app.init();
    await app.close();

    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});

describe('MarketRepository.pruneFactoryRunsOlderThan', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;

  function makeDb(rows: Array<{ id: number; feed: string; created: number }>) {
    const run = jest.fn((sql: string, params: any[] = []) => {
      if (/^\s*DELETE\s+FROM\s+factory_runs/i.test(sql)) {
        const cutoff = params[0];
        const before = rows.length;
        const kept = rows.filter((r) => {
          if (r.created >= cutoff) return true;
          const latestForFeed = rows
            .filter((x) => x.feed === r.feed)
            .reduce((max, x) => (x.created > max.created ? x : max));
          return latestForFeed.id === r.id;
        });
        rows.length = 0;
        rows.push(...kept);
        return { changes: before - kept.length };
      }
      return { changes: 0 };
    });
    return { prepare: jest.fn(() => ({ run })), run } as any;
  }

  it('deletes rows older than the retention cutoff', () => {
    const now = Date.now();
    const rows = [
      { id: 1, feed: 'feed-a', created: now - 40 * DAY_MS },
      { id: 2, feed: 'feed-a', created: now - 35 * DAY_MS },
      { id: 3, feed: 'feed-a', created: now - 1 * DAY_MS },
    ];
    const db = makeDb(rows);
    const repo = new MarketRepository(db);

    repo.pruneFactoryRunsOlderThan(now - 30 * DAY_MS);

    expect(rows.map((r) => r.id)).toEqual([3]);
  });

  it('never prunes the latest created row per feed', () => {
    const now = Date.now();
    const rows = [
      { id: 1, feed: 'feed-a', created: now - 60 * DAY_MS },
      { id: 2, feed: 'feed-b', created: now - 50 * DAY_MS },
      { id: 3, feed: 'feed-a', created: now - 45 * DAY_MS },
    ];
    const db = makeDb(rows);
    const repo = new MarketRepository(db);

    repo.pruneFactoryRunsOlderThan(now - 30 * DAY_MS);

    expect(rows.map((r) => r.id).sort()).toEqual([2, 3]);
  });
});
