import Database from 'better-sqlite3';
import { MarketRepository } from './market.repository';
import type { WatchedMarket } from './market.types';

function makeMarket(overrides: Partial<WatchedMarket> = {}): WatchedMarket {
  return {
    contractId: 'C1',
    strikePriceCents: '100',
    expiry: 1000,
    gracePeriodSecs: 60,
    feedId: 1,
    status: 'active',
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

describe('MarketRepository', () => {
  let db: Database.Database;
  let repo: MarketRepository;

  beforeEach(() => {
    db = new Database(':memory:');
    repo = new MarketRepository(db);
  });

  afterEach(() => {
    db.close();
  });

  describe('upsert / getAll / getById / getByFeedId', () => {
    it('upserts and retrieves a market by id', () => {
      repo.upsert(makeMarket({ contractId: 'C1' }));
      expect(repo.getById('C1')?.contractId).toBe('C1');
    });

    it('returns all markets ordered by created_at DESC', () => {
      repo.upsert(makeMarket({ contractId: 'C1', createdAt: 100 }));
      repo.upsert(makeMarket({ contractId: 'C2', createdAt: 200 }));
      expect(repo.getAll().map((m) => m.contractId)).toEqual(['C2', 'C1']);
    });

    it('returns markets by feed id', () => {
      repo.upsert(makeMarket({ contractId: 'C1', feedId: 1 }));
      repo.upsert(makeMarket({ contractId: 'C2', feedId: 2 }));
      expect(repo.getByFeedId(1).map((m) => m.contractId)).toEqual(['C1']);
    });
  });

  describe('list', () => {
    it('filters by multiple statuses using IN (...)', () => {
      repo.upsert(makeMarket({ contractId: 'C1', status: 'active', createdAt: 100 }));
      repo.upsert(makeMarket({ contractId: 'C2', status: 'settled', createdAt: 200 }));
      repo.upsert(makeMarket({ contractId: 'C3', status: 'failed', createdAt: 300 }));

      const result = repo.list({ status: ['active', 'settled'] });
      expect(result.map((m) => m.contractId)).toEqual(['C2', 'C1']);
    });

    it('clamps limit at 500', () => {
      const insert = db.prepare(
        `INSERT INTO markets (contract_id, strike_price_cents, expiry, grace_period_secs, feed_id, status, created_at, updated_at)
         VALUES (?, '100', 1000, 60, 1, 'active', ?, ?)`,
      );
      const tx = db.transaction(() => {
        for (let i = 0; i < 600; i++) {
          insert.run(`C${i}`, i, i);
        }
      });
      tx();

      expect(repo.list({ limit: 1000 })).toHaveLength(500);
    });

    it('treats before cursor as exclusive', () => {
      repo.upsert(makeMarket({ contractId: 'C1', createdAt: 100 }));
      repo.upsert(makeMarket({ contractId: 'C2', createdAt: 200 }));
      repo.upsert(makeMarket({ contractId: 'C3', createdAt: 300 }));

      const result = repo.list({ before: '200' });
      expect(result.map((m) => m.contractId)).toEqual(['C1']);
    });

    it('orders results by created_at DESC', () => {
      repo.upsert(makeMarket({ contractId: 'C1', createdAt: 100 }));
      repo.upsert(makeMarket({ contractId: 'C2', createdAt: 300 }));
      repo.upsert(makeMarket({ contractId: 'C3', createdAt: 200 }));

      expect(repo.list({}).map((m) => m.contractId)).toEqual(['C2', 'C3', 'C1']);
    });

    it('combines status filter with before cursor', () => {
      repo.upsert(makeMarket({ contractId: 'C1', status: 'active', createdAt: 100 }));
      repo.upsert(makeMarket({ contractId: 'C2', status: 'settled', createdAt: 200 }));
      repo.upsert(makeMarket({ contractId: 'C3', status: 'active', createdAt: 300 }));

      const result = repo.list({ status: ['active'], before: '300' });
      expect(result.map((m) => m.contractId)).toEqual(['C1']);
    });

    it('walks two pages with before returning every row exactly once', () => {
      repo.upsert(makeMarket({ contractId: 'C1', createdAt: 100 }));
      repo.upsert(makeMarket({ contractId: 'C2', createdAt: 200 }));
      repo.upsert(makeMarket({ contractId: 'C3', createdAt: 300 }));
      repo.upsert(makeMarket({ contractId: 'C4', createdAt: 400 }));

      const page1 = repo.list({ limit: 2 });
      expect(page1.map((m) => m.contractId)).toEqual(['C4', 'C3']);

      const page2 = repo.list({ limit: 2, before: String(page1[page1.length - 1].createdAt) });
      expect(page2.map((m) => m.contractId)).toEqual(['C2', 'C1']);

      const all = [...page1, ...page2].map((m) => m.contractId);
      expect(all).toHaveLength(4);
      expect(new Set(all).size).toBe(4);
    });
  });
});
