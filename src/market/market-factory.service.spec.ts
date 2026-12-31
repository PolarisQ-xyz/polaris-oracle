import { ConfigService } from '@nestjs/config';
import { MarketFactoryService, type FeedCatalogEntry } from './market-factory.service';
import { MarketRepository } from './market.repository';
import { MarketService } from './market.service';
import { MarketEvents } from './market-events';
import { VaultRepository } from './vault.repository';
import { VaultService } from './vault.service';
import type { AdminActivityRepository } from './admin-activity.repository';
import type { WatchedMarket } from './market.types';

// Same "hand-rolled fakes, no real StellarService/network SDK" pattern as
// market.service.spec.ts — this suite is pure orchestration logic.

const XLM_ENTRY: FeedCatalogEntry = { feedId: 100, hermesFeedId: '0xaaaa', symbol: 'XLM/USD' };
const BTC_ENTRY: FeedCatalogEntry = { feedId: 200, hermesFeedId: '0xbbbb', symbol: 'BTC/USD' };

/** Flushes fire-and-forget async chains (`void this.run()`, the 'finalized' listener's `void this.rollFeed(...)`) the same way market.service.spec.ts does. */
async function flushMicrotasks(iterations = 60): Promise<void> {
  for (let i = 0; i < iterations; i++) {
    await Promise.resolve();
  }
}

function makeRepo(existing: WatchedMarket[] = []): MarketRepository {
  return {
    getByFeedId: jest.fn((feedId: number) => existing.filter((m) => m.feedId === feedId)),
    getById: jest.fn((id: string) => existing.find((m) => m.contractId === id)),
    getAll: jest.fn(() => existing),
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

/** Real VaultService over an in-memory database, so these tests cover the money path as it actually runs. The vault is full unless a test says otherwise. */
function makeFactory(
  repo: MarketRepository,
  markets: MarketService,
  stellar: Record<string, jest.Mock>,
  config: ConfigService,
  events: MarketEvents,
  activity: AdminActivityRepository,
  vaultRepo = new VaultRepository(':memory:', config),
): MarketFactoryService {
  stellar.vaultBalance ??= jest.fn().mockResolvedValue(10_000_000_000n);
  stellar.getMarketState ??= jest.fn().mockResolvedValue({ status: 'ResolvedYes' });
  stellar.getPosition ??= jest.fn().mockResolvedValue([0n, 0n]);
  const vault = new VaultService(vaultRepo, repo, stellar as any, config);
  return new MarketFactoryService(repo, markets, stellar as any, config, events, activity, vault);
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

    const svc = makeFactory(repo, markets, stellar, config, new MarketEvents(), makeActivity());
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
    mockHermesFetch({ price: '10000000', expo: -8 }); // 10.0 cents -> line at 10.5

    const svc = makeFactory(repo, markets, stellar, config, new MarketEvents(), makeActivity());
    const result = await svc.run();

    expect(stellar.vaultWithdraw).toHaveBeenCalledWith('CVAULT', 1_000_000_000n, expect.any(Function));
    expect(stellar.deployMarket).toHaveBeenCalledWith(
      expect.objectContaining({
        strikePriceCents: 11n,
        feedId: 100,
        treasury: 'CVAULT',
        collateralAsset: 'CNATIVE',
        lazerContract: 'CLAZER',
        initialLiquidityStroops: 1_000_000_000n,
      }),
      expect.any(Function),
    );
    expect(markets.watch).toHaveBeenCalledWith(
      expect.objectContaining({ contractId: 'CNEWMARKET', feedId: 100, strikePriceCents: '11' }),
    );
    expect(result.created).toEqual([{ symbol: 'XLM/USD', contractId: 'CNEWMARKET', strikePriceCents: '11' }]);
    expect(result.failed).toEqual([]);
  });

  it('falls back to Reflector for a strike price when Hermes fails, instead of failing the whole feed', async () => {
    // Regression for a real bug found live: Pyth's public Hermes endpoint
    // started rejecting every price request with a bare 401 (confirmed
    // global, not feed-specific), which would otherwise have silently
    // blocked market creation forever — see StellarService.getReflectorStrikeCents's
    // doc comment. Strike price is an estimate the factory picks, not
    // something settlement correctness depends on, so falling back to the
    // already-trusted Reflector dependency is safe.
    const repo = makeRepo([]);
    const markets = makeMarkets();
    const stellar = {
      vaultWithdraw: jest.fn().mockResolvedValue('WITHDRAWTX'),
      deployMarket: jest.fn().mockResolvedValue({ contractId: 'CNEWMARKET', initTxHash: 'INITTX' }),
      getReflectorStrikeCents: jest.fn().mockResolvedValue(19n),
    };
    const config = makeConfig();
    mockHermesFetch('error');

    const svc = makeFactory(repo, markets, stellar, config, new MarketEvents(), makeActivity());
    const result = await svc.run();

    expect(stellar.getReflectorStrikeCents).toHaveBeenCalledWith('CREFLECTOR', 'XLM');
    expect(stellar.deployMarket).toHaveBeenCalledWith(expect.objectContaining({ strikePriceCents: 19n }), expect.any(Function));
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

    const svc = makeFactory(repo, markets, stellar, config, new MarketEvents(), makeActivity());
    const result = await svc.run();

    expect(stellar.deployMarket).not.toHaveBeenCalled();
    expect(markets.watch).not.toHaveBeenCalled();
    expect(result.failed).toEqual([{ symbol: 'XLM/USD', error: 'vault balance too low' }]);
    expect(result.created).toEqual([]);
  });

  it('a bad Hermes lookup for one feed falls back to Reflector for that feed alone, and does not disturb a feed whose Hermes lookup succeeds', async () => {
    // Was "...fails that feed independently..." before the Hermes-401
    // fallback above existed — a bad Hermes lookup no longer fails a feed
    // at all, so this now asserts both feeds still succeed independently,
    // each via its own price source.
    const repo = makeRepo([]);
    const markets = makeMarkets();
    let deployCall = 0;
    const stellar = {
      vaultWithdraw: jest.fn().mockResolvedValue('WITHDRAWTX'),
      deployMarket: jest.fn().mockImplementation(async () => {
        deployCall++;
        return { contractId: deployCall === 1 ? 'CXLM' : 'CBTC', initTxHash: 'INITTX' };
      }),
      getReflectorStrikeCents: jest.fn().mockResolvedValue(19n),
    };
    const config = makeConfig({ feedCatalog: [XLM_ENTRY, BTC_ENTRY] });

    let call = 0;
    global.fetch = jest.fn(async () => {
      call++;
      if (call === 1) return { ok: false, status: 503 } as Response;
      return {
        ok: true,
        json: async () => ({ parsed: [{ price: { price: '5000000000000', expo: -8 } }] }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const svc = makeFactory(repo, markets, stellar, config, new MarketEvents(), makeActivity());
    const result = await svc.run();

    expect(result.failed).toEqual([]);
    expect(result.created).toEqual(
      expect.arrayContaining([
        { symbol: 'XLM/USD', contractId: 'CXLM', strikePriceCents: '19' },
        { symbol: 'BTC/USD', contractId: 'CBTC', strikePriceCents: '5000001' },
      ]),
    );
  });

  it('surfaces missing config as a per-feed failure rather than throwing out of run()', async () => {
    const repo = makeRepo([]);
    const markets = makeMarkets();
    const stellar = { vaultWithdraw: jest.fn(), deployMarket: jest.fn() };
    const config = makeConfig({ vaultContract: undefined });
    mockHermesFetch({ price: '10000000', expo: -8 });

    const svc = makeFactory(repo, markets, stellar, config, new MarketEvents(), makeActivity());
    const result = await svc.run();

    expect(result.failed).toHaveLength(1);
    expect(result.failed[0].symbol).toBe('XLM/USD');
    expect(stellar.vaultWithdraw).not.toHaveBeenCalled();
  });
});

describe('MarketFactoryService — auto-rolling successors', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('creates a successor immediately when a finalized event fires for a catalog feed, not just on the next sweep', async () => {
    // Starts with an open market for the feed (boot state) so onModuleInit's
    // own immediate reconciliation pass correctly no-ops — isolates the
    // assertion to the event path, not the boot pass.
    const existing: WatchedMarket[] = [watchedMarket({ feedId: 100, status: 'watching', contractId: 'COLD' })];
    const repo = makeRepo(existing);
    const markets = makeMarkets();
    const stellar = {
      vaultWithdraw: jest.fn().mockResolvedValue('WITHDRAWTX'),
      deployMarket: jest.fn().mockResolvedValue({ contractId: 'CNEW', initTxHash: 'INITTX' }),
    };
    const config = makeConfig();
    const events = new MarketEvents();
    mockHermesFetch({ price: '10000000', expo: -8 });

    const svc = makeFactory(repo, markets, stellar, config, events, makeActivity());
    svc.onModuleInit();
    await flushMicrotasks(); // let the boot-time run() settle — COLD is still watching, so it should skip
    expect(stellar.deployMarket).not.toHaveBeenCalled();

    // Simulate MarketService.persist() having just transitioned COLD to a
    // terminal status and emitted 'finalized' — same shape trySettle/
    // tryCancel produce.
    existing[0] = { ...existing[0], status: 'settled' };
    events.emit('finalized', existing[0]);
    await flushMicrotasks();

    expect(stellar.deployMarket).toHaveBeenCalledWith(expect.objectContaining({ feedId: 100 }), expect.any(Function));
    expect(markets.watch).toHaveBeenCalledWith(expect.objectContaining({ contractId: 'CNEW' }));
    svc.onModuleDestroy();
  });

  it('ignores a finalized event for a feed that is not in the catalog', async () => {
    // Repo starts with an open market for the catalog's own feed so the
    // boot-time reconciliation pass (which always runs once) has nothing to
    // create — isolates the assertion to the finalized-event path itself,
    // same reasoning as the test above.
    const repo = makeRepo([watchedMarket({ feedId: 100, status: 'watching' })]);
    const markets = makeMarkets();
    const stellar = { vaultWithdraw: jest.fn(), deployMarket: jest.fn() };
    const config = makeConfig();
    const events = new MarketEvents();
    mockHermesFetch({ price: '10000000', expo: -8 });

    const svc = makeFactory(repo, markets, stellar, config, events, makeActivity());
    svc.onModuleInit();
    await flushMicrotasks();
    stellar.deployMarket.mockClear();

    events.emit('finalized', watchedMarket({ feedId: 999, status: 'settled' }));
    await flushMicrotasks();

    expect(stellar.deployMarket).not.toHaveBeenCalled();
    svc.onModuleDestroy();
  });

  it('does not start a second concurrent roll for a feed already being rolled', async () => {
    const repo = makeRepo([]);
    const markets = makeMarkets();
    const stellar = {
      vaultWithdraw: jest.fn().mockResolvedValue('WITHDRAWTX'),
      deployMarket: jest.fn().mockResolvedValue({ contractId: 'CNEW', initTxHash: 'INITTX' }),
    };
    const config = makeConfig();
    mockHermesFetch({ price: '10000000', expo: -8 });

    const svc = makeFactory(repo, markets, stellar, config, new MarketEvents(), makeActivity());
    // Both calls' synchronous prefix (hasOpenMarket + rolling.add) runs to
    // completion before either hits its first await (inside the Hermes
    // fetch) — JS run-to-completion semantics guarantee the second call
    // sees the first's reservation already in place.
    const p1 = (svc as any).rollFeed(XLM_ENTRY);
    const p2 = (svc as any).rollFeed(XLM_ENTRY);
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(stellar.vaultWithdraw).toHaveBeenCalledTimes(1);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual(['created', 'skipped']);
  });
});

describe('MarketFactoryService — a failed deploy never costs the vault twice', () => {
  const setup = (stellar: Record<string, jest.Mock>, existing: WatchedMarket[] = []) => {
    const config = makeConfig();
    const vaultRepo = new VaultRepository(':memory:', config);
    const markets = makeMarkets();
    mockHermesFetch({ price: '10000000', expo: -8 });
    const activity = makeActivity();
    const svc = makeFactory(makeRepo(existing), markets, stellar, config, new MarketEvents(), activity, vaultRepo);
    return { svc, markets, vaultRepo, activity };
  };
  const withdrawOk = () =>
    jest.fn(async (_v: string, _a: bigint, onSigned: (h: string) => void) => {
      onSigned('WITHDRAWTX');
      return 'WITHDRAWTX';
    });

  afterEach(() => jest.restoreAllMocks());

  it('withdraws once however many times the deploy fails, then uses that same money', async () => {
    const stellar = {
      vaultWithdraw: withdrawOk(),
      deployMarket: jest.fn().mockRejectedValue(new Error('deploy failed')),
    };
    const { svc, vaultRepo } = setup(stellar);
    for (let i = 0; i < 5; i++) {
      expect((await svc.run()).failed).toEqual([{ symbol: 'XLM/USD', error: 'deploy failed' }]);
    }
    expect(stellar.vaultWithdraw).toHaveBeenCalledTimes(1);

    stellar.deployMarket.mockResolvedValue({ contractId: 'CNEW', initTxHash: '' });
    expect((await svc.run()).created).toHaveLength(1);
    expect(stellar.vaultWithdraw).toHaveBeenCalledTimes(1);
    expect(vaultRepo.listSeeds()).toEqual([]);

    // The seed is spent: the market after that one needs its own withdrawal.
    await svc.run();
    expect(stellar.vaultWithdraw).toHaveBeenCalledTimes(2);
  });

  it('adopts a market that was funded on-chain although the deploy reported failure', async () => {
    const stellar = {
      vaultWithdraw: withdrawOk(),
      deployMarket: jest.fn(async (_p: unknown, onDeployed: (id: string) => void) => {
        onDeployed('CLOST');
        throw new Error('timed out');
      }),
      isMarketInitialized: jest.fn().mockResolvedValue(true),
      getMarketState: jest
        .fn()
        .mockResolvedValue({ status: 'Open', strikePrice: '11', expiry: '2000000000', gracePeriod: '3600', feedId: 100 }),
    };
    const { svc, markets, vaultRepo, activity } = setup(stellar);
    await svc.run();
    const second = await svc.run();

    expect(second.created).toEqual([{ symbol: 'XLM/USD', contractId: 'CLOST', strikePriceCents: '11' }]);
    expect(markets.watch).toHaveBeenCalledWith({
      contractId: 'CLOST',
      strikePriceCents: '11',
      expiry: 2_000_000_000,
      gracePeriodSecs: 3600,
      feedId: 100,
    });
    expect(stellar.deployMarket).toHaveBeenCalledTimes(1);
    expect(vaultRepo.listSeeds()).toEqual([]);
    expect(activity.recordVaultFlow).toHaveBeenCalledWith({
      vaultContractId: 'CVAULT', amountStroops: '1000000000', marketContractId: 'CLOST', txHash: 'WITHDRAWTX',
    });
  });

  it('prices the market after the money is ready, however long that took', async () => {
    const start = Date.now();
    const stellar = {
      vaultWithdraw: jest.fn(async () => {
        jest.spyOn(Date, 'now').mockReturnValue(start + 600_000);
        mockHermesFetch({ price: '20000000', expo: -8 }); // the price doubles meanwhile
        return 'WITHDRAWTX';
      }),
      deployMarket: jest.fn().mockResolvedValue({ contractId: 'CNEW', initTxHash: '' }),
    };
    const { svc } = setup(stellar);
    await svc.run();
    expect(stellar.deployMarket.mock.calls[0][0]).toMatchObject({
      strikePriceCents: 21n,
      expiry: BigInt(Math.floor((start + 600_000) / 1000) + 86_400),
    });
  });

  it('redeploys with the same money when the earlier contract was never funded', async () => {
    const stellar = {
      vaultWithdraw: withdrawOk(),
      deployMarket: jest
        .fn()
        .mockImplementationOnce(async (_p: unknown, onDeployed: (id: string) => void) => {
          onDeployed('CEMPTY');
          throw new Error('initialize failed');
        })
        .mockResolvedValueOnce({ contractId: 'CNEW', initTxHash: '' }),
      isMarketInitialized: jest.fn().mockResolvedValue(false),
    };
    const { svc } = setup(stellar);
    await svc.run();
    expect((await svc.run()).created[0].contractId).toBe('CNEW');
    expect(stellar.vaultWithdraw).toHaveBeenCalledTimes(1);
  });

  it('deploys nothing while it cannot tell whether the earlier market was funded', async () => {
    const stellar = {
      vaultWithdraw: withdrawOk(),
      deployMarket: jest.fn(async (_p: unknown, onDeployed: (id: string) => void) => {
        onDeployed('CLOST');
        throw new Error('timed out');
      }),
      isMarketInitialized: jest.fn().mockRejectedValue(new Error('rpc down')),
    };
    const { svc } = setup(stellar);
    await svc.run();
    expect((await svc.run()).failed[0].error).toBe('rpc down');
    expect(stellar.deployMarket).toHaveBeenCalledTimes(1);
  });

  it('does not re-track a market it already tracks after a crash before the seed was released', async () => {
    const stellar = {
      vaultWithdraw: withdrawOk(),
      deployMarket: jest.fn().mockResolvedValue({ contractId: 'CNEW', initTxHash: '' }),
    };
    const { svc, markets, vaultRepo } = setup(stellar, [watchedMarket({ contractId: 'CDONE', status: 'settled' })]);
    vaultRepo.beginSeed(100, 1_000_000_000n);
    vaultRepo.markSeedHeld(100);
    vaultRepo.setSeedMarket(100, 'CDONE');
    await svc.run();
    expect(markets.watch).toHaveBeenCalledTimes(1);
    expect(markets.watch).toHaveBeenCalledWith(expect.objectContaining({ contractId: 'CNEW' }));
    expect(stellar.vaultWithdraw).toHaveBeenCalledTimes(1);
  });
});
