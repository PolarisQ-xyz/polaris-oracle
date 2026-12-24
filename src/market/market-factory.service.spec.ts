import { ConfigService } from '@nestjs/config';
import { MarketFactoryService, type FeedCatalogEntry } from './market-factory.service';
import { MarketRepository } from './market.repository';
import { MarketService } from './market.service';
import { MarketEvents } from './market-events';
import type { AdminActivityRepository } from './admin-activity.repository';
import type { StellarService } from './stellar.service';
import type { WatchedMarket } from './market.types';

// Same "hand-rolled fakes, no real StellarService/network SDK" pattern as
// market.service.spec.ts — this suite is pure orchestration logic.

const XLM_ENTRY: FeedCatalogEntry = { feedId: 100, hermesFeedId: '0xaaaa', symbol: 'XLM/USD' };
const BTC_ENTRY: FeedCatalogEntry = { feedId: 200, hermesFeedId: '0xbbbb', symbol: 'BTC/USD' };

/** Flushes fire-and-forget async chains (`void this.run()`, the 'finalized' listener's `void this.rollFeed(...)`) the same way market.service.spec.ts does. */
async function flushMicrotasks(iterations = 20): Promise<void> {
  for (let i = 0; i < iterations; i++) {
    await Promise.resolve();
  }
}

function makeRepo(existing: WatchedMarket[] = []): MarketRepository {
  return {
    getByFeedId: jest.fn((feedId: number) => existing.filter((m) => m.feedId === feedId)),
  } as unknown as MarketRepository;
}

function makeMarkets(): MarketService {
  return { watch: jest.fn() } as unknown as MarketService;
}

function makeActivity(): AdminActivityRepository {
  return { recordVaultFlow: jest.fn() } as unknown as AdminActivityRepository;
}

function makeConfig(overrides: Record<string, unknown> = {}): ConfigService {
  const values: Record<string, unknown> = {
    feedCatalog: [XLM_ENTRY],
    vaultContract: 'CVAULT',
    lazerContract: 'CLAZER',
    nativeXlmSac: 'CNATIVE',
    reflectorContract: 'CREFLECTOR',
    reflectorAsset: 'XLM',
    reflectorMaxStalenessSecs: '600',
    reflectorToleranceBps: 150,
    pythHermesUrl: 'https://hermes.example',
    marketFactoryIntervalSecs: 21600,
    marketFactoryExpirySecs: 86400,
    marketFactoryGracePeriodSecs: 3600,
    marketFactoryBaseFeeBps: 100,
    marketFactoryMinFeeBps: 20,
    marketFactoryInitialLiquidityStroops: '1000000000',
    ...overrides,
  };
  return { get: jest.fn((key: string) => values[key]) } as unknown as ConfigService;
}

function watchedMarket(overrides: Partial<WatchedMarket> = {}): WatchedMarket {
  const now = Date.now();
  return {
    contractId: 'CEXISTING',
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

function mockHermesFetch(priceCents: { price: string; expo: number } | 'error' | 'empty') {
  global.fetch = jest.fn(async () => {
    if (priceCents === 'error') {
      return { ok: false, status: 503 } as Response;
    }
    if (priceCents === 'empty') {
      return { ok: true, json: async () => ({ parsed: [] }) } as unknown as Response;
    }
    return {
      ok: true,
      json: async () => ({ parsed: [{ price: { price: priceCents.price, expo: priceCents.expo } }] }),
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

describe('MarketFactoryService — run()', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('skips a feed that already has an open market', async () => {
    const repo = makeRepo([watchedMarket({ feedId: 100, status: 'watching' })]);
    const markets = makeMarkets();
    const stellar = { vaultWithdraw: jest.fn(), deployMarket: jest.fn() };
    const config = makeConfig();
    mockHermesFetch({ price: '10000000', expo: -8 });

    const svc = new MarketFactoryService(repo, markets, stellar as any, config, new MarketEvents(), makeActivity());
    const result = await svc.run();

    expect(result.skipped).toEqual(['XLM/USD']);
    expect(result.created).toEqual([]);
    expect(stellar.vaultWithdraw).not.toHaveBeenCalled();
    expect(stellar.deployMarket).not.toHaveBeenCalled();
  });

  it('creates a market for a feed with no open market, funded from the vault, treasury set to the vault', async () => {
    const repo = makeRepo([]);
    const markets = makeMarkets();
    const stellar = {
      vaultWithdraw: jest.fn().mockResolvedValue('WITHDRAWTX'),
      deployMarket: jest.fn().mockResolvedValue({ contractId: 'CNEWMARKET', initTxHash: 'INITTX' }),
    };
    const config = makeConfig();
    mockHermesFetch({ price: '10000000', expo: -8 }); // 0.10 USD -> 10 cents

    const svc = new MarketFactoryService(repo, markets, stellar as any, config, new MarketEvents(), makeActivity());
    const result = await svc.run();

    expect(stellar.vaultWithdraw).toHaveBeenCalledWith('CVAULT', 1_000_000_000n);
    expect(stellar.deployMarket).toHaveBeenCalledWith(
      expect.objectContaining({
        strikePriceCents: 10n,
        feedId: 100,
        treasury: 'CVAULT',
        collateralAsset: 'CNATIVE',
        lazerContract: 'CLAZER',
        initialLiquidityStroops: 1_000_000_000n,
      }),
    );
    expect(markets.watch).toHaveBeenCalledWith(
      expect.objectContaining({ contractId: 'CNEWMARKET', feedId: 100, strikePriceCents: '10' }),
    );
    expect(result.created).toEqual([{ symbol: 'XLM/USD', contractId: 'CNEWMARKET', strikePriceCents: '10' }]);
    expect(result.failed).toEqual([]);
  });

  it('falls back to Reflector for a strike price when Hermes fails, instead of failing the whole feed', async () => {
    // Regression for a real bug found live: Pyth's public Hermes endpoint
    // started rejecting every price request with a bare 401 (confirmed
    // global, not feed-specific), which would otherwise have silently
    // blocked market creation forever — see StellarService.getReflectorPriceCents's
    // doc comment. Strike price is an estimate the factory picks, not
    // something settlement correctness depends on, so falling back to the
    // already-trusted Reflector dependency is safe.
    const repo = makeRepo([]);
    const markets = makeMarkets();
    const stellar = {
      vaultWithdraw: jest.fn().mockResolvedValue('WITHDRAWTX'),
      deployMarket: jest.fn().mockResolvedValue({ contractId: 'CNEWMARKET', initTxHash: 'INITTX' }),
      getReflectorPriceCents: jest.fn().mockResolvedValue(19n),
    };
    const config = makeConfig();
    mockHermesFetch('error');

    const svc = new MarketFactoryService(repo, markets, stellar as any, config, new MarketEvents(), makeActivity());
    const result = await svc.run();

    expect(stellar.getReflectorPriceCents).toHaveBeenCalledWith('CREFLECTOR', 'XLM');
    expect(stellar.deployMarket).toHaveBeenCalledWith(expect.objectContaining({ strikePriceCents: 19n }));
    expect(result.created).toEqual([{ symbol: 'XLM/USD', contractId: 'CNEWMARKET', strikePriceCents: '19' }]);
    expect(result.failed).toEqual([]);
  });

  it('a vault-withdrawal failure fails that feed loudly and does not deploy an underfunded market', async () => {
    const repo = makeRepo([]);
    const markets = makeMarkets();
    const stellar = {
      vaultWithdraw: jest.fn().mockRejectedValue(new Error('vault balance too low')),
      deployMarket: jest.fn(),
    };
    const config = makeConfig();
    mockHermesFetch({ price: '10000000', expo: -8 });

    const svc = new MarketFactoryService(repo, markets, stellar as any, config, new MarketEvents(), makeActivity());
    const result = await svc.run();

    expect(stellar.deployMarket).not.toHaveBeenCalled();
    expect(markets.watch).not.toHaveBeenCalled();
    expect(result.failed).toEqual([{ symbol: 'XLM/USD', error: 'vault balance too low' }]);
    expect(result.created).toEqual([]);
  });

  it('a bad Hermes lookup for one feed falls back to Reflector for that feed alone, and does not disturb a feed whose Hermes lookup succeeds', async () => {
    // Was "...fails that feed independently..." before the Hermes-401
    // fallback above existed — a bad Hermes lookup no longer f

  it('retries a failed redeem_from_market on a later run and stops retrying once it succeeds', async () => {
    const repo = makeRepo([watchedMarket({ feedId: 100, status: 'watching' })]);
    const markets = makeMarkets();
    const activity = makeActivity();
    const failedRow = {
      id: 'flow-1',
      marketContractId: 'CFAILEDMARKET',
      status: 'failed',
      createdAt: Date.now() - 60_000,
    };
    (activity as any).getFailedVaultRedemptions = jest.fn().mockResolvedValue([failedRow]);
    (activity as any).hasSuccessfulRedemption = jest.fn().mockResolvedValue(false);
    (activity as any).markVaultFlowResolved = jest.fn().mockResolvedValue(undefined);

    const stellar = {
      vaultWithdraw: jest.fn(),
      deployMarket: jest.fn(),
      redeemFromMarket: jest
        .fn()
        .mockRejectedValueOnce(new Error('tx_bad_seq'))
        .mockResolvedValueOnce('REDEEMTX'),
    };
    const config = makeConfig();
    mockHermesFetch({ price: '10000000', expo: -8 });

    const svc = new MarketFactoryService(repo, markets, stellar as any, config, new MarketEvents(), activity);

    // First run: redemption fails, row stays failed.
    await svc.run();
    expect(stellar.redeemFromMarket).toHaveBeenCalledTimes(1);
    expect((activity as any).markVaultFlowResolved).not.toHaveBeenCalled();

    // Second run: retry succeeds, row is marked resolved.
    await svc.run();
    expect(stellar.redeemFromMarket).toHaveBeenCalledTimes(2);
    expect((activity as any).markVaultFlowResolved).toHaveBeenCalledWith('flow-1');

    // Third run: no longer retried because a successful redemption now exists.
    (activity as any).hasSuccessfulRedemption = jest.fn().mockResolvedValue(true);
    await svc.run();
    expect(stellar.redeemFromMarket).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// Issue #268 — pause state must persist across restarts

describe('MarketFactoryService — pause persistence', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function makeKvActivity(initial: Record<string, string> = {}) {
    const store = new Map<string, string>(Object.entries(initial));
    const activity = {
      recordVaultFlow: jest.fn(),
      getKv: jest.fn(async (key: string) => store.get(key) ?? null),
      setKv: jest.fn(async (key: string, value: string) => {
        store.set(key, value);
      }),
    };
    return { activity: activity as unknown as AdminActivityRepository, store, raw: activity };
  }

  it('pause() writes factory_paused=1 and resume() clears it', async () => {
    const repo = makeRepo([]);
    const markets = makeMarkets();
    const stellar = { vaultWithdraw: jest.fn(), deployMarket: jest.fn() };
    const config = makeConfig();
    const { activity, store } = makeKvActivity();

    const svc = new MarketFactoryService(repo, markets, stellar as any, config, new MarketEvents(), activity);

    await svc.pause();
    expect(svc.isPaused()).toBe(true);
    expect(store.get('factory_paused')).toBe('1');

    await svc.resume();
    expect(svc.isPaused()).toBe(false);
    expect(store.get('factory_paused')).not.toBe('1');
  });

  it('a fresh service instance starts paused when factory_paused=1 is persisted', async () => {
    const repo = makeRepo([]);
    const markets = makeMarkets();
    const stellar = { vaultWithdraw: jest.fn(), deployMarket: jest.fn() };
    const config = makeConfig();
    const { activity } = makeKvActivity({ factory_paused: '1' });

    const svc = new MarketFactoryService(repo, markets, stellar as any, config, new MarketEvents(), activity);
    await svc.onModuleInit();

    expect(svc.isPaused()).toBe(true);
    // A paused factory must not create markets on boot.
    expect(stellar.deployMarket).not.toHaveBeenCalled();
    svc.onModuleDestroy();
  });
});

// ---------------------------------------------------------------------------
// Issue #269 — deploy-then-watch failures must be re-tracked, not re-deployed

describe('MarketFactoryService — orphan re-tracking', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('re-tracks the same contractId on the next rollFeed when watch() throws once', async () => {
    const repo = makeRepo([]);
    const markets = makeMarkets();
    (markets.watch as jest.Mock).mockRejectedValueOnce(new Error('watch failed'));
    const stellar = {
      vaultWithdraw: jest.fn().mockResolvedValue('WITHDRAWTX'),
      deployMarket: jest.fn().mockResolvedValue({ contractId: 'CORPHAN', initTxHash: 'INITTX' }),
    };
    const config = makeConfig();
    mockHermesFetch({ price: '10000000', expo: -8 });

    const svc = new MarketFactoryService(repo, markets, stellar as any, config, new MarketEvents(), makeActivity());

    const first = await (svc as any).rollFeed(XLM_ENTRY);
    expect(first.status).toBe('failed');
    expect(stellar.deployMarket).toHaveBeenCalledTimes(1);

    const second = await (svc as any).rollFeed(XLM_ENTRY);
    expect(second.status).toBe('created');
    expect(stellar.deployMarket).toHaveBeenCalledTimes(1);
    expect(markets.watch).toHaveBeenLastCalledWith(
      expect.objectContaining({ contractId: 'CORPHAN', feedId: 100 }),
    );
  });
});
