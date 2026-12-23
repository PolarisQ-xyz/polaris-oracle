import { ConfigService } from '@nestjs/config';
import { MarketService } from './market.service';
import { MarketRepository } from './market.repository';
import { MarketEvents } from './market-events';
import type { AdminActivityRepository } from './admin-activity.repository';
import type { WatchedMarket } from './market.types';

function makeActivity(): AdminActivityRepository {
  return { recordSettlementCheck: jest.fn() } as unknown as AdminActivityRepository;
}

// This suite is pure orchestration logic — it doesn't need the real
// StellarService (which pulls in @stellar/stellar-sdk) or OracleService, so
// both are hand-rolled fakes rather than the real classes. Mirrors the
// pattern used elsewhere in this repo for keeping unit tests fast and
// independent of network SDKs.

function makeRepo(): MarketRepository {
  const store = new Map<string, WatchedMarket>();
  return {
    upsert: jest.fn((m: WatchedMarket) => store.set(m.contractId, { ...m })),
    getAll: jest.fn(() => [...store.values()]),
    getById: jest.fn((id: string) => store.get(id)),
    onModuleDestroy: jest.fn(),
  } as unknown as MarketRepository;
}

/**
 * Flushes pending microtasks — needed because `trySettle`/`tryCancel`'s
 * fire-and-forget async chains (`void this.trySettle(m)`) run detached from
 * the test's own await chain. A fixed number of `await Promise.resolve()`
 * calls is fragile: it silently under-flushes (and the test starts failing
 * on an unrelated assertion, as happened here) whenever a code path grows
 * one more `await` hop, e.g. when `reconcileWithChain` was added. Looping
 * until nothing is scheduled anymore doesn't have that failure mode.
 */
async function flushMicrotasks(iterations = 20): Promise<void> {
  for (let i = 0; i < iterations; i++) {
    await Promise.resolve();
  }
}

function sample(overrides: Partial<WatchedMarket> = {}): WatchedMarket {
  const now = Date.now();
  return {
    contractId: 'CCONTRACT1',
    strikePriceCents: '1500000',
    expiry: Math.floor(now / 1000) - 10, // already expired
    gracePeriodSecs: 3600,
    feedId: 100,
    status: 'watching',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('MarketService — settlement orchestration', () => {
  it('settles when the oracle is available and returns a valid payload', async () => {
    const repo = makeRepo();
    const stellar = { settle: jest.fn().mockResolvedValue('TXHASH1'), cancel: jest.fn() };
    const oracle = {
      isAvailable: true,
      waitForUpdate: jest.fn().mockResolvedValue({ payload: Buffer.from('payload'), priceCents: undefined }),
    };
    const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());

    const m = svc.watch(sample());
    // watch() arms synchronously via a microtask chain (now >= expiry, < grace end) — flush it.
    await flushMicrotasks();

    expect(stellar.settle).toHaveBeenCalledWith('CCONTRACT1', Buffer.from('payload'));
    expect(svc.get(m.contractId)?.status).toBe('settled');
    expect(svc.get(m.contractId)?.settleTxHash).toBe('TXHASH1');
    expect(stellar.cancel).not.toHaveBeenCalled();
  });

  it('settles via Reflector when the oracle is unavailable and the Reflector-only path succeeds', async () => {
    // No Lazer payload at all (no PYTH_LAZER_TOKEN configured) no longer
    // means an automatic refund — the contract's Reflector-only
    // settle_via_reflector path is tried first, and a market really can
    // resolve YES/NO from it, same as a genuine Lazer-verified settle.
    const repo = makeRepo();
    const stellar = {
      settle: jest.fn(),
      cancel: jest.fn(),
      settleViaReflector: jest.fn().mockResolvedValue('REFLECTORTX'),
    };
    const oracle = { isAvailable: false, waitForUpdate: jest.fn() };
    const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());

    const m = svc.watch(sample());
    await flushMicrotasks();

    expect(stellar.settleViaReflector).toHaveBeenCalledWith('CCONTRACT1');
    expect(stellar.settle).not.toHaveBeenCalled();
    expect(svc.get(m.contractId)?.status).toBe('settled');
    expect(svc.get(m.contractId)?.settleTxHash).toBe('REFLECTORTX');
    expect(stellar.cancel).not.toHaveBeenCalled();
  });

  it('never strands funds: falls back to cancel when the oracle is unavailable and the Reflector-only settle also fails', async () => {
    // Covers e.g. a market deployed from a wasm older than
    // settle_via_reflector's existence, or Reflector itself being
    // unavailable/stale/divergent — the cancel liveness backstop must
    // still be there underneath the new path, not replaced by it.
    jest.useFakeTimers();
    try {
      const repo = makeRepo();
      const stellar = {
        settle: jest.fn(),
        cancel: jest.fn().mockResolvedValue('CANCELTX'),
        settleViaReflector: jest.fn().mockRejectedValue(new Error('settle_via_reflector not found on this contract')),
        getMarketState: jest.fn().mockRejectedValue(new Error('rpc down')),
      };
      const oracle = { isAvailable: false, waitForUpdate: jest.fn() };
      const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());

      const m = sample({ gracePeriodSecs: 60 });
      svc.watch(m);
      // reconcileWithChain retries its (also-failing) getMarketState read
      // 3 times, 750ms apart, before giving up and falling through — the
      // async variant interleaves microtask flushing between each timer
      // fire, needed since each retry's delay is only scheduled after the
      // previous attempt's promise rejection has already been handled.
      await jest.advanceTimersByTimeAsync(3 * 750);

      expect(stellar.settleViaReflector).toHaveBeenCalledWith('CCONTRACT1');
      expect(stellar.settle).not.toHaveBeenCalled();
      expect(svc.get(m.contractId)?.status).toBe('watching'); // fallback scheduled, not yet fired

      await jest.advanceTimersByTimeAsync(60_000 + 1000);

      expect(stellar.cancel).toHaveBeenCalledWith('CCONTRACT1');
      expect(svc.get(m.contractId)?.status).toBe('cancelled');
    } finally {
      jest.useRealTimers();
    }
  });

  it('never strands funds: a thrown settle error still schedules a cancel fallback', async () => {
    jest.useFakeTimers();
    try {
      const repo = makeRepo();
      const stellar = {
        settle: jest.fn().mockRejectedValue(new Error('rpc exploded')),
        cancel: jest.fn().mockResolvedValue('CANCELTX'),
        getMarketState: jest.fn().mockRejectedValue(new Error('rpc down too')),
      };
      const oracle = { isAvailable: true, waitForUpdate: jest.fn().mockResolvedValue({ payload: Buffer.from('x'), priceCents: undefined }) };
      const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());

      const m = sample({ gracePeriodSecs: 60 });
      svc.watch(m);
      // trySettle now retries a failed attempt SETTLE_RETRY_ATTEMPTS times
      // (75s apart) before giving up — by the time the last attempt fails,
      // the grace period (60s) has long since elapsed, so
      // scheduleCancelFallback's own delay clamps to ~0 and cancellation
      // follows immediately within the same advance. Assert the retries
      // actually happened (not just the end state) and that nothing got
      // stranded along the way.
      await jest.advanceTimersByTimeAsync(300_000);

      expect(stellar.settle).toHaveBeenCalledTimes(3); // SETTLE_RETRY_ATTEMPTS
      expect(stellar.cancel).toHaveBeenCalled();
      expect(svc.get(m.contractId)?.status).toBe('cancelled');
    } finally {
      jest.useRealTimers();
    }
  });

  it('calls oracle.waitForUpdate exactly settleRetryAttempts times on repeated failure, then falls through to cancel (#267)', async () => {
    // Regression for #267: with settleRetryAttempts left undefined by the
    // config factory, the retry loop body never ran at all, so trySettle
    // returned without settling, persisting, or scheduling a cancel
    // fallback. Here the config supplies a defined retry count and a
    // persistent oracle failure must be retried exactly that many times
    // before the cancel backstop takes over.
    jest.useFakeTimers();
    try {
      const repo = makeRepo();
      const stellar = {
        settle: jest.fn(),
        cancel: jest.fn().mockResolvedValue('CANCELTX'),
        getMarketState: jest.fn().mockResolvedValue({ status: 'Open' }),
      };
      const oracle = {
        isAvailable: true,
        waitForUpdate: jest.fn().mockRejectedValue(new Error('oracle unavailable')),
      };
      const config = {
        get: jest.fn((key: string) => {
          const values: Record<string, unknown> = {
            settleRetryAttempts: 3,
            settleRetryDelayMs: 75_000,
            settleTimeoutMs: 30_000,
            reconcileReadAttempts: 3,
            ledgerLagBufferMs: 8_000,
          };
          return values[key];
        }),
      } as unknown as ConfigService;
      const svc = new MarketService(repo, stellar as any, oracle as any, config, new MarketEvents(), makeActivity());

      const m = sample({ gracePeriodSecs: 60 });
      svc.watch(m);
      await jest.advanceTimersByTimeAsync(300_000);

      expect(oracle.waitForUpdate).toHaveBeenCalledTimes(3); // settleRetryAttempts
      expect(stellar.settle).not.toHaveBeenCalled();
      expect(stellar.cancel).toHaveBeenCalledWith('CCONTRACT1');
      expect(svc.get(m.contractId)?.status).toBe('cancelled');
    } finally {
      jest.useRealTimers();
    }
  });

  it('recovers from a transient settle failure on retry instead of falling straight to cancel', async () => {
    // The whole reason trySettle retries at all now: a blip that clears up
    // on its own (e.g. a Reflector staleness window that rolls forward)
    // shouldn't be treated identically to a permanent divergence. First
    // attempt fails, second succeeds — must end up settled, and must not
    // have scheduled a cancel fallback along the way.
    jest.useFakeTimers();
    try {
      const repo = makeRepo();
      const stellar = {
        settle: jest.fn().mockRejectedValueOnce(new Error('transient blip')).mockResolvedValueOnce('TXHASH1'),
        cancel: jest.fn(),
        getMarketState: jest.fn().mockRejectedValue(new Error('rpc down too')), // nothing to reconcile against yet
      };
      const oracle = {
        isAvailable: true,
        waitForUpdate: jest.fn().mockResolvedValue({ payload: Buffer.from('x'), priceCents: undefined }),
      };
      const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());

      const m = sample({ gracePeriodSecs: 3600 }); // long grace — retries must land well inside it
      svc.watch(m);
      await jest.advanceTimersByTimeAsync(80_000); // past the single 75s inter-attempt delay + reconcileWithChain's own read-retry overhead

      expect(stellar.settle).toHaveBeenCalledTimes(2);
      expect(svc.get(m.contractId)?.status).toBe('settled');
      expect(svc.get(m.contractId)?.settleTxHash).toBe('TXHASH1');
      expect(stellar.cancel).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('reconciles instead of stranding status as "pending" when settle failed locally but had already succeeded on-chain', async () => {
    // Models a crash between the on-chain settle tx confirming and this
    // service persisting that fact: the retry's settle() call fails
    // (AlreadyFinalized on-chain), but the market is actually fine — status
    // must sync to 'settled', not get stuck reporting a failure forever.
    const repo = makeRepo();
    const stellar = {
      settle: jest.fn().mockRejectedValue(new Error('AlreadyFinalized')),
      cancel: jest.fn(),
      getMarketState: jest.fn().mockResolvedValue({ status: 'ResolvedYes' }),
    };
    const oracle = { isAvailable: true, waitForUpdate: jest.fn().mockResolvedValue({ payload: Buffer.from('x'), priceCents: undefined }) };
    const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());

    const m = sample({ gracePeriodSecs: 60 });
    svc.watch(m);
    await flushMicrotasks();

    expect(svc.get(m.contractId)?.status).toBe('settled');
    expect(svc.get(m.contractId)?.lastError).toBeUndefined();
    expect(stellar.cancel).not.toHaveBeenCalled(); // no bogus fallback scheduled once reconciled
  });

  it('reconciles instead of stranding status as "pending" when cancel failed locally but had already succeeded on-chain', async () => {
    const repo = makeRepo();
    const stellar = {
      settle: jest.fn(),
      cancel: jest.fn().mockRejectedValue(new Error('AlreadyFinalized')),
      getMarketState: jest.fn().mockResolvedValue({ status: 'Cancelled' }),
    };
    const oracle = { isAvailable: true, waitForUpdate: jest.fn() };
    const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());

    const m = sample({ status: 'pending' });
    repo.upsert(m);

    await svc.triggerCancel(m.contractId);

    expect(svc.get(m.contractId)?.status).toBe('cancelled');
    expect(svc.get(m.contractId)?.lastError).toBeUndefined();
  });

  it('retries the reconcile read past a transient RPC hiccup instead of stranding status as "pending"', async () => {
    // Regression for: confirmed live against testnet that a single failed
    // getMarketState() read inside reconcileWithChain — even moments after
    // the market had genuinely finalized on-chain — left it reporting
    // 'pending' with a stale error forever, since tryCancel/trySettle never
    // auto-retry. The read now gets a few attempts before giving up.
    jest.useFakeTimers();
    try {
      const repo = makeRepo();
      const stellar = {
        settle: jest.fn(),
        cancel: jest.fn().mockRejectedValue(new Error('AlreadyFinalized')),
        getMarketState: jest
          .fn()
          .mockRejectedValueOnce(new Error('rpc hiccup'))
          .mockResolvedValueOnce({ status: 'Cancelled' }),
      };
      const oracle = { isAvailable: true, waitForUpdate: jest.fn() };
      const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());

      const m = sample({ status: 'pending' });
      repo.upsert(m);

      const triggerPromise = svc.triggerCancel(m.contractId);
      // The retry delay uses a real setTimeout — advance fake timers until
      // the pending reconcile read (queued as a microtask) resolves.
      await jest.advanceTimersByTimeAsync(1000);
      await triggerPromise;

      expect(stellar.getMarketState).toHaveBeenCalledTimes(2);
      expect(svc.get(m.contractId)?.status).toBe('cancelled');
      expect(svc.get(m.contractId)?.lastError).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('gives up after exhausting reconcile read retries and logs why, instead of throwing', async () => {
    jest.useFakeTimers();
    try {
      const repo = makeRepo();
      const stellar = {
        settle: jest.fn(),
        cancel: jest.fn().mockRejectedValue(new Error('AlreadyFinalized')),
        getMarketState: jest.fn().mockRejectedValue(new Error('rpc down')),
      };
      const oracle = { isAvailable: true, waitForUpdate: jest.fn() };
      const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());

      const m = sample({ status: 'pending' });
      repo.upsert(m);

      const triggerPromise = svc.triggerCancel(m.contractId);
      await jest.advanceTimersByTimeAsync(3000);
      await triggerPromise;

      expect(stellar.getMarketState).toHaveBeenCalledTimes(3);
      expect(svc.get(m.contractId)?.status).toBe('pending');
      expect(svc.get(m.contractId)?.lastError).toMatch(/AlreadyFinalized/);
    } finally {
      jest.useRealTimers();
    }
  });

  it("emits 'finalized' exactly once — only on the transition into a terminal state", async () => {
    const repo = makeRepo();
    const stellar = { settle: jest.fn().mockResolvedValue('TXFINALIZED'), cancel: jest.fn() };
    const oracle = {
      isAvailable: true,
      waitForUpdate: jest.fn().mockResolvedValue({ payload: Buffer.from('x'), priceCents: undefined }),
    };
    const events = new MarketEvents();
    const finalizedHandler = jest.fn();
    events.on('finalized', finalizedHandler);
    const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, events, makeActivity());

    const m = svc.watch(sample());
    await flushMicrotasks();

    // Should have transitioned to 'settled' and emitted exactly once.
    expect(svc.get(m.contractId)?.status).toBe('settled');
    expect(finalizedHandler).toHaveBeenCalledTimes(1);
    expect(finalizedHandler.mock.calls[0][0].contractId).toBe(m.contractId);

    // A second persist on an already-terminal market must NOT re-emit.
    await svc.triggerSettle(m.contractId);
    await flushMicrotasks();
    expect(finalizedHandler).toHaveBeenCalledTimes(1);
  });

  it('does not re-settle or re-cancel an already-finalized market', async () => {
    const repo = makeRepo();
    const stellar = { settle: jest.fn(), cancel: jest.fn() };
    const oracle = { isAvailable: true, waitForUpdate: jest.fn() };
    const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());

    const m = sample({ status: 'settled' });
    repo.upsert(m);

    await svc.triggerSettle(m.contractId);
    await svc.triggerCancel(m.contractId);

    expect(stellar.settle).not.toHaveBeenCalled();
    expect(stellar.cancel).not.toHaveBeenCalled();
  });

  it('an admin can manually retry settle after a pending failure', async () => {
    const repo = makeRepo();
    const stellar = { settle: jest.fn().mockResolvedValue('RETRYTX'), cancel: jest.fn() };
    const oracle = { isAvailable: true, waitForUpdate: jest.fn().mockResolvedValue({ payload: Buffer.from('x'), priceCents: undefined }) };
    const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());

    const m = sample({ status: 'pending', lastError: 'previous failure' });
    repo.upsert(m);

    await svc.triggerSettle(m.contractId);

    expect(svc.get(m.contractId)?.status).toBe('settled');
    expect(svc.get(m.contractId)?.settleTxHash).toBe('RETRYTX');
  });

  it('retries the Reflector-only settle path and recovers on the third attempt (#302)', async () => {
    jest.useFakeTimers();
    try {
      const repo = makeRepo();
      const stellar = {
        settle: jest.fn(),
        cancel: jest.fn(),
        settleViaReflector: jest
          .fn()
          .mockRejectedValueOnce(new Error('reflector stale'))
          .mockRejectedValueOnce(new Error('reflector stale'))
          .mockResolvedValueOnce('REFLECTORTX'),
        getMarketState: jest.fn().mockRejectedValue(new Error('rpc down')),
      };
      const oracle = { isAvailable: false, waitForUpdate: jest.fn() };
      const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());

      const m = sample({ gracePeriodSecs: 3600 });
      svc.watch(m);
      // Two 75s inter-attempt delays plus reconcileWithChain's own read-retry
      // overhead after each failure.
      await jest.advanceTimersByTimeAsync(300_000);

      expect(stellar.settleViaReflector).toHaveBeenCalledTimes(3);
      expect(stellar.settle).not.toHaveBeenCalled();
      expect(svc.get(m.contractId)?.status).toBe('settled');
      expect(svc.get(m.contractId)?.settleTxHash).toBe('REFLECTORTX');
      expect(stellar.cancel).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('persists pending + lastError when the Reflector-only settle exhausts its retries (#303)', async () => {
    jest.useFakeTimers();
    try {
      const repo = makeRepo();
      const stellar = {
        settle: jest.fn(),
        cancel: jest.fn().mockResolvedValue('CANCELTX'),
        settleViaReflector: jest.fn().mockRejectedValue(new Error('reflector stale')),
        getMarketState: jest.fn().mockRejectedValue(new Error('rpc down')),
      };
      const oracle = { isAvailable: false, waitForUpdate: jest.fn() };
      const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());

      const m = sample({ gracePeriodSecs: 3600 });
      svc.watch(m);
      await jest.advanceTimersByTimeAsync(300_000);

      expect(stellar.settleViaReflector).toHaveBeenCalledTimes(3);
      const stored = svc.get(m.contractId);
      expect(stored?.status).toBe('pending');
      expect(stored?.lastError).toMatch(/reflector stale/);
      expect(stellar.cancel).not.toHaveBeenCalled(); // fallback scheduled, not yet fired
    } finally {
      jest.useRealTimers();
    }
  });

  it('backs off cancel retries exponentially, then gives up and records a metric (#304)', async () => {
    jest.useFakeTimers();
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    try {
      const repo = makeRepo();
      const stellar = {
        settle: jest.fn(),
        cancel: jest.fn().mockRejectedValue(new Error('contract-level rejection')),
        getMarketState: jest.fn().mockResolvedValue({ status: 'Open' }),
      };
      const oracle = { isAvailable: true, waitForUpdate: jest.fn() };
      const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());

      const m = sample({ status: 'pending' });
      repo.upsert(m);

      await svc.triggerCancel(m.contractId);
      expect(stellar.cancel).toHaveBeenCalledTimes(1);

      // Collect the delays of the retry timers scheduled after each failure.
      const retryDelays = setTimeoutSpy.mock.calls
        .map((call) => Number(call[1] ?? 0))
        .filter((delay) => delay >= 60_000);
      expect(retryDelays.length).toBeGreaterThan(0);
      for (let i = 1; i < retryDelays.length; i++) {
        expect(retryDelays[i]).toBeGreaterThanOrEqual(retryDelays[i - 1]);
      }
      expect(Math.max(...retryDelays)).toBeLessThanOrEqual(60 * 60 * 1000);

      // Drive the clock far enough for every scheduled retry to fire.
      await jest.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);

      const stored = svc.get(m.contractId);
      expect(stored?.status).toBe('pending');
      expect(stored?.lastError).toMatch(/gave up after \d+ attempts: .*contract-level rejection/);
    } finally {
      setTimeoutSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('does not retry a permanent contract error on cancel (#304)', async () => {
    jest.useFakeTimers();
    try {
      const repo = makeRepo();
      const stellar = {
        settle: jest.fn(),
        cancel: jest.fn().mockRejectedValue(new Error('Error(Contract, #12)')),
        getMarketState: jest.fn().mockResolvedValue({ status: 'Open' }),
      };
      const oracle = { isAvailable: true, waitForUpdate: jest.fn() };
      const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());

      const m = sample({ status: 'pending' });
      repo.upsert(m);

      await svc.triggerCancel(m.contractId);
      await jest.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);

      expect(stellar.cancel).toHaveBeenCalledTimes(1);
      expect(svc.get(m.contractId)?.status).toBe('pending');
      expect(svc.get(m.contractId)?.lastError).toMatch(/Error\(Contract, #12\)/);
    } finally {
      jest.useRealTimers();
    }
  });

  it('triggerSettle/triggerCancel report the real outcome (#305)', async () => {
    const repo = makeRepo();
    const stellar = {
      settle: jest.fn().mockResolvedValue('TXHASH1'),
      cancel: jest.fn().mockRejectedValue(new Error('cancel rejected')),
      getMarketState: jest.fn().mockResolvedValue({ status: 'Open' }),
    };
    const oracle = {
      isAvailable: true,
      waitForUpdate: jest.fn().mockResolvedValue({ payload: Buffer.from('x'), priceCents: undefined }),
    };
    const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());

    const settleMarket = sample({ contractId: 'CSETTLE', status: 'pending' });
    repo.upsert(settleMarket);
    const settleOutcome = await svc.triggerSettle(settleMarket.contractId);
    expect(settleOutcome).toBe('settled');

    const cancelMarket = sample({ contractId: 'CCANCEL', status: 'pending' });
    repo.upsert(cancelMarket);
    const cancelOutcome = await svc.triggerCancel(cancelMarket.contractId);
    expect(cancelOutcome).toBe('failed');
    expect(svc.get(cancelMarket.contractId)?.lastError).toMatch(/cancel rejected/);
  });

  it('re-arms timers for markets still open on module init (process restart recovery)', () => {
    jest.useFakeTimers(); // a real ~1hr setTimeout here would otherwise leak past this test
    try {
      const repo = makeRepo();
      const stellar = { settle: jest.fn(), cancel: jest.fn() };
      const oracle = { isAvailable: true, waitForUpdate: jest.fn() };

      const future = sample({
        contractId: 'CFUTURE',
        expiry: Math.floor(Date.now() / 1000) + 3600,
        status: 'watching',
      });
      repo.upsert(future);

      const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());
      svc.onModuleInit();

      // Re-arming a future-expiry market should not immediately settle/cancel it.
      expect(stellar.settle).not.toHaveBeenCalled();
      expect(stellar.cancel).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  // Node replaces a setTimeout delay above 2^31 - 1 ms (~24.8 days) with 1ms
  // (refs #11). Each test below both checks the outcome and that no single
  // timer was asked for a longer delay, so it fails on the old single-timer
  // code whether or not the fake clock reproduces Node's clamping.
  const MAX_TIMER_DELAY_MS = 2_147_483_647;
  const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

  function longestDelay(spy: jest.SpyInstance): number {
    return Math.max(0, ...spy.mock.calls.map((call) => Number(call[1] ?? 0)));
  }

  it('settles a market expiring more than ~24.8 days out at expiry, not right away (#11)', async () => {
    jest.useFakeTimers();
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    try {
      const repo = makeRepo();
      const stellar = { settle: jest.fn().mockResolvedValue('TXHASH1'), cancel: jest.fn() };
      const oracle = {
        isAvailable: true,
        waitForUpdate: jest.fn().mockResolvedValue({ payload: Buffer.from('payload'), priceCents: undefined }),
      };
      const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());

      const m = svc.watch(sample({ expiry: Math.floor((Date.now() + THIRTY_DAYS_MS) / 1000) }));
      const untilExpiryMs = m.expiry * 1000 - Date.now();

      await jest.advanceTimersByTimeAsync(60_000);
      expect(stellar.settle).not.toHaveBeenCalled();

      // Past the first 2^31 - 1 ms hop, still a few days before expiry.
      await jest.advanceTimersByTimeAsync(untilExpiryMs - 60_000 - 1000);
      expect(stellar.settle).not.toHaveBeenCalled();
      expect(svc.get(m.contractId)?.status).toBe('watching');

      // Expiry plus the 8s ledger-lag buffer.
      await jest.advanceTimersByTimeAsync(10_000);
      expect(stellar.settle).toHaveBeenCalledTimes(1);
      expect(svc.get(m.contractId)?.status).toBe('settled');
      expect(longestDelay(setTimeoutSpy)).toBeLessThanOrEqual(MAX_TIMER_DELAY_MS);
    } finally {
      setTimeoutSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('holds the cancel fallback until the end of a grace period longer than ~24.8 days (#11)', async () => {
    jest.useFakeTimers();
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    try {
      const repo = makeRepo();
      const stellar = {
        settle: jest.fn(),
        cancel: jest.fn().mockResolvedValue('CANCELTX'),
        settleViaReflector: jest.fn().mockRejectedValue(new Error('reflector stale')),
        getMarketState: jest.fn().mockRejectedValue(new Error('rpc down')),
      };
      const oracle = { isAvailable: false, waitForUpdate: jest.fn() };
      const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());

      const m = svc.watch(sample({ gracePeriodSecs: THIRTY_DAYS_MS / 1000 }));

      await jest.advanceTimersByTimeAsync(60_000);
      expect(stellar.settleViaReflector).toHaveBeenCalledWith('CCONTRACT1');
      expect(stellar.cancel).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(THIRTY_DAYS_MS - 60_000 - 60_000);
      expect(stellar.cancel).not.toHaveBeenCalled();
      expect(svc.get(m.contractId)?.status).toBe('watching');

      await jest.advanceTimersByTimeAsync(60_000);
      expect(stellar.cancel).toHaveBeenCalledWith('CCONTRACT1');
      expect(svc.get(m.contractId)?.status).toBe('cancelled');
      expect(longestDelay(setTimeoutSpy)).toBeLessThanOrEqual(MAX_TIMER_DELAY_MS);
    } finally {
      setTimeoutSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('re-arming a long-dated market drops the pending hop, so it settles once (#11)', async () => {
    jest.useFakeTimers();
    try {
      const repo = makeRepo();
      const stellar = { settle: jest.fn().mockResolvedValue('TXHASH1'), cancel: jest.fn() };
      const oracle = {
        isAvailable: true,
        waitForUpdate: jest.fn().mockResolvedValue({ payload: Buffer.from('payload'), priceCents: undefined }),
      };
      const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());

      const m = svc.watch(sample({ expiry: Math.floor((Date.now() + THIRTY_DAYS_MS) / 1000) }));
      // Past the first hop, then re-arm as a process restart would.
      await jest.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS + 60_000);
      svc.onModuleInit();

      await jest.advanceTimersByTimeAsync(THIRTY_DAYS_MS);
      expect(stellar.settle).toHaveBeenCalledTimes(1);
      expect(svc.get(m.contractId)?.status).toBe('settled');
    } finally {
      jest.useRealTimers();
    }
  });

  it('arms N overdue markets present on boot BOOT_ARM_STAGGER_MS apart (#106)', async () => {
    jest.useFakeTimers();
    try {
      const BOOT_ARM_STAGGER_MS = 2_000;
      const repo = makeRepo();
      const stellar = { settle: jest.fn().mockResolvedValue('TXHASH1'), cancel: jest.fn() };
      const oracle = {
        isAvailable: true,
        waitForUpdate: jest.fn().mockResolvedValue({ payload: Buffer.from('payload'), priceCents: undefined }),
      };

      // Three markets that all expired well before boot, each with a long
      // grace period so none of them can be cancelled during the window
      // under test.
      const overdue = ['COVERDUE1', 'COVERDUE2', 'COVERDUE3'].map((contractId) =>
        sample({ contractId, gracePeriodSecs: 3600, status: 'watching' }),
      );
      overdue.forEach((m) => repo.upsert(m));

      const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, new MarketEvents(), makeActivity());
      svc.onModuleInit();

      // The first overdue market is armed immediately.
      await jest.advanceTimersByTimeAsync(0);
      expect(stellar.settle).toHaveBeenCalledTimes(1);
      expect(stellar.settle).toHaveBeenLastCalledWith('COVERDUE1', Buffer.from('payload'));

      // One millisecond short of the stagger interval: still only one armed.
      await jest.advanceTimersByTimeAsync(BOOT_ARM_STAGGER_MS - 1);
      expect(stellar.settle).toHaveBeenCalledTimes(1);

      // At the stagger interval the second market arms.
      await jest.advanceTimersByTimeAsync(1);
      expect(stellar.settle).toHaveBeenCalledTimes(2);
      expect(stellar.settle).toHaveBeenLastCalledWith('COVERDUE2', Buffer.from('payload'));

      // The third arms one more stagger interval later.
      await jest.advanceTimersByTimeAsync(BOOT_ARM_STAGGER_MS - 1);
      expect(stellar.settle).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(1);
      expect(stellar.settle).toHaveBeenCalledTimes(3);
      expect(stellar.settle).toHaveBeenLastCalledWith('COVERDUE3', Buffer.from('payload'));

      expect(svc.get('COVERDUE1')?.status).toBe('settled');
      expect(svc.get('COVERDUE2')?.status).toBe('settled');
      expect(svc.get('COVERDUE3')?.status).toBe('settled');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('MarketService — oracle cross-check', () => {
  const XLM_FEED = { feedId: 100, hermesFeedId: '0xfeed', symbol: 'XLM/USD' };

  function makeConfig(overrides: Record<string, unknown> = {}): ConfigService {
    const values: Record<string, unknown> = {
      feedCatalog: [XLM_FEED],
      pythHermesUrl: 'https://hermes.example',
      settleOracleToleranceBps: 150,
      ...overrides,
    };
    return { get: jest.fn((key: string) => values[key]) } as unknown as ConfigService;
  }

  function mockHermesFetch(priceCents: { price: string; expo: number } | 'error') {
    global.fetch = jest.fn(async () => {
      if (priceCents === 'error') return { ok: false, status: 503 } as Response;
      return {
        ok: true,
        json: async () => ({ parsed: [{ price: { price: priceCents.price, expo: priceCents.expo } }] }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('settles normally when the Lazer and Hermes prices agree within tolerance', async () => {
    const repo = makeRepo();
    const stellar = { settle: jest.fn().mockResolvedValue('TXHASH1'), cancel: jest.fn() };
    // 10000000/-8 -> 10 cents, same as Hermes below — should pass comfortably.
    const oracle = {
      isAvailable: true,
      waitForUpdate: jest.fn().mockResolvedValue({ payload: Buffer.from('x'), priceCents: 10n }),
    };
    mockHermesFetch({ price: '10000000', expo: -8 });
    const svc = new MarketService(repo, stellar as any, oracle as any, makeConfig(), new MarketEvents(), makeActivity());

    const m = svc.watch(sample());
    await flushMicrotasks();

    expect(stellar.settle).toHaveBeenCalled();
    expect(svc.get(m.contractId)?.status).toBe('settled');
  });

  it('falls back to cancel instead of settling on a gross Lazer/Hermes divergence', async () => {
    jest.useFakeTimers();
    try {
      const repo = makeRepo();
      const stellar = {
        settle: jest.fn(),
        cancel: jest.fn().mockResolvedValue('CANCELTX'),
        getMarketState: jest.fn().mockResolvedValue({ status: 'Open' }), // nothing was ever submitted
      };
      // Lazer says 10 cents, Hermes says 20 cents — 100% apart, way past a 150bps tolerance.
      const oracle = {
        isAvailable: true,
        waitForUpdate: jest.fn().mockResolvedValue({ payload: Buffer.from('x'), priceCents: 10n }),
      };
      mockHermesFetch({ price: '20000000', expo: -8 });
      const svc = new MarketService(repo, stellar as any, oracle as any, makeConfig(), new MarketEvents(), makeActivity());

      const m = sample({ gracePeriodSecs: 60 });
      svc.watch(m);
      // trySettle retries a failed attempt SETTLE_RETRY_ATTEMPTS times (75s
      // apart) before giving up — a persistent divergence fails identically
      // on every attempt (proven by waitForUpdate being called 3 times, not
      // just once), and by the time the retries are exhausted the grace
      // period has long since elapsed, so cancellation follows immediately.
      await jest.advanceTimersByTimeAsync(300_000);

      expect(stellar.settle).not.toHaveBeenCalled();
      expect(oracle.waitForUpdate).toHaveBeenCalledTimes(3); // SETTLE_RETRY_ATTEMPTS
      expect(stellar.cancel).toHaveBeenCalled();
      expect(svc.get(m.contractId)?.status).toBe('cancelled');
    } finally {
      jest.useRealTimers();
    }
  });

  it('skips the cross-check and settles anyway when the feed is not in the catalog', async () => {
    const repo = makeRepo();
    const stellar = { settle: jest.fn().mockResolvedValue('TXHASH1'), cancel: jest.fn() };
    const oracle = {
      isAvailable: true,
      waitForUpdate: jest.fn().mockResolvedValue({ payload: Buffer.from('x'), priceCents: 10n }),
    };
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;
    const svc = new MarketService(
      repo,
      stellar as any,
      oracle as any,
      makeConfig({ feedCatalog: [] }),
      new MarketEvents(),
      makeActivity(),
    );

    const m = svc.watch(sample());
    await flushMicrotasks();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(stellar.settle).toHaveBeenCalled();
    expect(svc.get(m.contractId)?.status).toBe('settled');
  });

  it('skips the cross-check and settles anyway when the Hermes lookup itself fails', async () => {
    const repo = makeRepo();
    const stellar = { settle: jest.fn().mockResolvedValue('TXHASH1'), cancel: jest.fn() };
    const oracle = {
      isAvailable: true,
      waitForUpdate: jest.fn().mockResolvedValue({ payload: Buffer.from('x'), priceCents: 10n }),
    };
    mockHermesFetch('error');
    const svc = new MarketService(repo, stellar as any, oracle as any, makeConfig(), new MarketEvents(), makeActivity());

    const m = svc.watch(sample());
    await flushMicrotasks();

    // A cross-check that can't run must never be the reason a healthy settlement stalls.
    expect(stellar.settle).toHaveBeenCalled();
    expect(svc.get(m.contractId)?.status).toBe('settled');
  });

  it('emits the "finalized" event exactly once when a market settles', async () => {
    const repo = makeRepo();
    const stellar = { settle: jest.fn().mockResolvedValue('TXHASH1'), cancel: jest.fn() };
    const oracle = {
      isAvailable: true,
      waitForUpdate: jest.fn().mockResolvedValue({ payload: Buffer.from('payload'), priceCents: undefined }),
    };
    const events = new MarketEvents();
    const finalizedHandler = jest.fn();
    events.on('finalized', finalizedHandler);
    const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, events, makeActivity());

    const m = svc.watch(sample());
    await flushMicrotasks();

    expect(svc.get(m.contractId)?.status).toBe('settled');
    expect(finalizedHandler).toHaveBeenCalledTimes(1);
    expect(finalizedHandler).toHaveBeenCalledWith(expect.objectContaining({ contractId: 'CCONTRACT1' }));
  });

  it('emits the "finalized" event exactly once when a market is cancelled', async () => {
    jest.useFakeTimers();
    try {
      const repo = makeRepo();
      const stellar = {
        settle: jest.fn(),
        cancel: jest.fn().mockResolvedValue('CANCELTX'),
        settleViaReflector: jest.fn().mockRejectedValue(new Error('not available')),
        getMarketState: jest.fn().mockRejectedValue(new Error('rpc down')),
      };
      const oracle = { isAvailable: false, waitForUpdate: jest.fn() };
      const events = new MarketEvents();
      const finalizedHandler = jest.fn();
      events.on('finalized', finalizedHandler);
      const svc = new MarketService(repo, stellar as any, oracle as any, {} as ConfigService, events, makeActivity());

      const m = sample({ gracePeriodSecs: 60 });
      svc.watch(m);
      await jest.advanceTimersByTimeAsync(3 * 750);
      await jest.advanceTimersByTimeAsync(60_000 + 1000);

      expect(svc.get(m.contractId)?.status).toBe('cancelled');
      expect(finalizedHandler).toHaveBeenCalledTimes(1);
      expect(finalizedHandler).toHaveBeenCalledWith(expect.objectContaining({ contractId: 'CCONTRACT1' }));
    } finally {
      jest.useRealTimers();
    }
  });

  it('skips the cross-check when Lazer sent no parsed price for this feed', async () => {
    const repo = makeRepo();
    const stellar = { settle: jest.fn().mockResolvedValue('TXHASH1'), cancel: jest.fn() };
    const oracle = {
      isAvailable: true,
      waitForUpdate: jest.fn().mockResolvedValue({ payload: Buffer.from('x'), priceCents: undefined }),
    };
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;
    const svc = new MarketService(repo, stellar as any, oracle as any, makeConfig(), new MarketEvents(), makeActivity());

    const m = svc.watch(sample());
    await flushMicrotasks();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(stellar.settle).toHaveBeenCalled();
    expect(svc.get(m.contractId)?.status).toBe('settled');
  });
});
