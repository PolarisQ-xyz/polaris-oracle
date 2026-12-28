import { ConfigService } from '@nestjs/config';
import { VaultRepository } from './vault.repository';
import { VaultService } from './vault.service';
import { TransactionRejectedError } from './sending-server';
import type { MarketRepository } from './market.repository';
import type { WatchedMarket } from './market.types';

const V = 'CVAULT';
const SEED = 1_000_000_000n;
const OLD = Date.now() - 24 * 3600 * 1000;

const market = (contractId: string, over: Partial<WatchedMarket> = {}): WatchedMarket => ({
  contractId,
  strikePriceCents: '10',
  expiry: 1,
  gracePeriodSecs: 1,
  feedId: 100,
  status: 'settled',
  createdAt: OLD,
  updatedAt: OLD,
  ...over,
});

/** A tiny chain: per-market vault positions, a vault balance, and redeem/withdraw that move between them. */
function setup(
  markets: WatchedMarket[],
  chain: Record<string, { status: string; pos: [bigint, bigint] }>,
  opts: { balance?: bigint; vaultContract?: string | null } = {},
) {
  let balance = opts.balance ?? 0n;
  const stellar = {
    getMarketState: jest.fn(async (id: string) => ({ status: chain[id].status })),
    getPosition: jest.fn(async (id: string) => chain[id].pos),
    vaultBalance: jest.fn(async () => balance),
    vaultRedeemFromMarket: jest.fn(async (_v: string, id: string) => {
      const { status, pos } = chain[id];
      const amountStroops = status === 'ResolvedYes' ? pos[0] : status === 'ResolvedNo' ? pos[1] : (pos[0] + pos[1]) / 2n;
      chain[id].pos = [0n, 0n];
      balance += amountStroops;
      return { txHash: `TX_${id}`, amountStroops };
    }),
    vaultWithdraw: jest.fn(async (_v: string, amount: bigint, onSigned: (h: string) => void) => {
      onSigned('WTX');
      balance -= amount;
      return 'WTX';
    }),
    transactionOutcome: jest.fn(),
  };
  const config = {
    get: (k: string) => (k === 'vaultContract' ? (opts.vaultContract === null ? undefined : V) : undefined),
  } as unknown as ConfigService;
  const repo = new VaultRepository(':memory:', config);
  const svc = new VaultService(repo, { getAll: () => markets } as unknown as MarketRepository, stellar as any, config);
  return { svc, repo, stellar, chain, balance: () => balance };
}

describe('VaultService.sweep', () => {
  it('redeems each finalized market once and never asks the chain about it again', async () => {
    const { svc, repo, stellar } = setup(
      [market('YES'), market('NO'), market('VOID', { status: 'cancelled' }), market('LIVE', { status: 'watching' })],
      {
        YES: { status: 'ResolvedYes', pos: [30n, 5n] },
        NO: { status: 'ResolvedNo', pos: [30n, 5n] },
        VOID: { status: 'Cancelled', pos: [30n, 10n] },
      },
    );
    await svc.sweep();
    expect(stellar.vaultRedeemFromMarket).toHaveBeenCalledTimes(3);
    expect(repo.getRedemption(V, 'YES')).toMatchObject({ outcome: 'redeemed', amount_stroops: '30', tx_hash: 'TX_YES' });
    expect(repo.getRedemption(V, 'NO')?.amount_stroops).toBe('5');
    expect(repo.getRedemption(V, 'VOID')?.amount_stroops).toBe('20');
    stellar.getMarketState.mockClear();
    await svc.sweep();
    expect(stellar.getMarketState).not.toHaveBeenCalled();
    expect(stellar.vaultRedeemFromMarket).toHaveBeenCalledTimes(3);
  });

  it('skips an empty position and one holding only losing shares, for good', async () => {
    const { svc, repo, stellar } = setup([market('EMPTY'), market('LOST')], {
      EMPTY: { status: 'ResolvedYes', pos: [0n, 0n] },
      LOST: { status: 'ResolvedNo', pos: [50n, 0n] },
    });
    await svc.sweep();
    expect(stellar.vaultRedeemFromMarket).not.toHaveBeenCalled();
    expect(repo.getRedemption(V, 'EMPTY')?.outcome).toBe('nothing_to_redeem');
    expect(repo.getRedemption(V, 'LOST')?.outcome).toBe('nothing_to_redeem');
  });

  it('does not write off a just-settled market on one empty read (a lagging RPC node)', async () => {
    const { svc, repo } = setup([market('FRESH', { updatedAt: Date.now() })], {
      FRESH: { status: 'ResolvedYes', pos: [0n, 0n] },
    });
    await svc.sweep();
    expect(repo.getRedemption(V, 'FRESH')?.outcome).toBe('retry');
  });

  it('does not redeem a market the chain still reports open', async () => {
    const { svc, repo, stellar } = setup([market('LAG')], { LAG: { status: 'Open', pos: [9n, 9n] } });
    await svc.sweep();
    expect(stellar.vaultRedeemFromMarket).not.toHaveBeenCalled();
    expect(repo.getRedemption(V, 'LAG')?.outcome).toBe('retry');
  });

  it('one failing market does not stop the rest, and is retried with growing delays', async () => {
    const { svc, repo, stellar } = setup([market('BAD'), market('GOOD')], {
      BAD: { status: 'ResolvedYes', pos: [7n, 7n] },
      GOOD: { status: 'ResolvedYes', pos: [7n, 7n] },
    });
    const real = stellar.vaultRedeemFromMarket.getMockImplementation()!;
    let down = true;
    stellar.vaultRedeemFromMarket.mockImplementation(async (v, id) => {
      if (id === 'BAD' && down) throw new Error('timeout\nlong host dump');
      return real(v, id);
    });
    const now = jest.spyOn(Date, 'now');
    const t0 = 2_000_000_000_000;
    try {
      now.mockReturnValue(t0);
      await svc.sweep();
      expect(repo.getRedemption(V, 'GOOD')?.outcome).toBe('redeemed');
      expect(repo.getRedemption(V, 'BAD')).toMatchObject({ outcome: 'retry', last_error: 'timeout', next_attempt_at: t0 + 300_000 });

      await svc.sweep(); // not due yet
      expect(repo.getRedemption(V, 'BAD')?.attempts).toBe(1);

      now.mockReturnValue(t0 + 300_000);
      await svc.sweep();
      expect(repo.getRedemption(V, 'BAD')).toMatchObject({ attempts: 2, next_attempt_at: t0 + 900_000 });

      down = false;
      now.mockReturnValue(t0 + 900_000);
      await svc.sweep();
      expect(repo.getRedemption(V, 'BAD')?.outcome).toBe('redeemed');
    } finally {
      now.mockRestore();
    }
  });

  it('concurrent sweeps share one pass and never redeem in parallel', async () => {
    const { svc, stellar } = setup([market('A'), market('B')], {
      A: { status: 'ResolvedYes', pos: [1n, 1n] },
      B: { status: 'ResolvedYes', pos: [1n, 1n] },
    });
    const real = stellar.vaultRedeemFromMarket.getMockImplementation()!;
    let active = 0;
    let peak = 0;
    stellar.vaultRedeemFromMarket.mockImplementation(async (v, id) => {
      peak = Math.max(peak, ++active);
      await new Promise((r) => setTimeout(r, 2));
      active--;
      return real(v, id);
    });
    await Promise.all([svc.sweep(), svc.sweep(), svc.sweep()]);
    expect(stellar.vaultRedeemFromMarket).toHaveBeenCalledTimes(2);
    expect(peak).toBe(1);
  });

  it('does nothing without a configured vault', async () => {
    const { svc, stellar } = setup([market('A')], {}, { vaultContract: null });
    await svc.sweep();
    expect(stellar.getMarketState).not.toHaveBeenCalled();
  });
});

describe('a redemption that lands without its confirmation', () => {
  function lostConfirmation() {
    const ctx = setup([market('A')], { A: { status: 'ResolvedYes', pos: [SEED, 0n] } });
    const real = ctx.stellar.vaultRedeemFromMarket.getMockImplementation()! as (...a: unknown[]) => Promise<unknown>;
    ctx.stellar.vaultRedeemFromMarket.mockImplementation((async (v: string, id: string, onSigned: (h: string) => void) => {
      onSigned('RTX');
      await real(v, id);
      throw new Error('poll failed');
    }) as never);
    return ctx;
  }
  const later = (ms: number) => jest.spyOn(Date, 'now').mockReturnValue(Date.now() + ms);
  afterEach(() => jest.restoreAllMocks());

  it('still funds the market waiting for it', async () => {
    const { svc } = lostConfirmation();
    await expect(svc.acquireSeed(V, 100, SEED)).resolves.toMatchObject({ amountStroops: SEED });
  });

  it('is counted as recovered on the next pass', async () => {
    const { svc, repo, stellar } = lostConfirmation();
    await svc.sweep();
    expect(repo.getRedemption(V, 'A')).toMatchObject({ outcome: 'retry', tx_hash: 'RTX' });
    stellar.transactionOutcome.mockResolvedValue('success');
    later(300_000);
    await svc.sweep();
    expect(repo.getRedemption(V, 'A')).toMatchObject({ outcome: 'redeemed', tx_hash: 'RTX', amount_stroops: SEED.toString() });
    expect(stellar.vaultRedeemFromMarket).toHaveBeenCalledTimes(1);
  });

  it('is not repeated while it could still land', async () => {
    const { svc, repo, stellar } = lostConfirmation();
    await svc.sweep();
    stellar.transactionOutcome.mockResolvedValue('pending');
    later(300_000);
    await svc.sweep();
    expect(repo.getRedemption(V, 'A')).toMatchObject({ outcome: 'retry', tx_hash: 'RTX' });
    expect(stellar.vaultRedeemFromMarket).toHaveBeenCalledTimes(1);
  });
});

describe('VaultService.acquireSeed', () => {
  it('a withdrawal the network refused is forgotten at once, so the next run can withdraw', async () => {
    const { svc, repo, stellar } = setup([], {}, { balance: SEED });
    stellar.vaultWithdraw.mockImplementationOnce(async (_v, _a, onSigned) => {
      onSigned('BAD');
      throw new TransactionRejectedError('txBadSeq');
    });
    await expect(svc.acquireSeed(V, 100, SEED)).rejects.toThrow('txBadSeq');
    expect(repo.getSeed(100)).toBeUndefined();
    await expect(svc.acquireSeed(V, 100, SEED)).resolves.toMatchObject({ txHash: 'WTX' });
    expect(stellar.transactionOutcome).not.toHaveBeenCalled();
  });

  it('refills a dry vault from finalized markets, only as far as needed, then withdraws', async () => {
    const chain = Object.fromEntries(
      ['A', 'B', 'C'].map((id) => [id, { status: 'ResolvedYes', pos: [600_000_000n, 0n] as [bigint, bigint] }]),
    );
    const { svc, stellar, balance } = setup([market('A'), market('B'), market('C')], chain, { balance: 19_999_999n });
    await expect(svc.acquireSeed(V, 100, SEED)).resolves.toEqual({ amountStroops: SEED, txHash: 'WTX' });
    expect(stellar.vaultRedeemFromMarket).toHaveBeenCalledTimes(2);
    expect(balance()).toBe(219_999_999n);
  });

  it('says plainly that the vault is short, and withdraws nothing', async () => {
    const { svc, repo, stellar } = setup([], {}, { balance: 19_999_999n });
    await expect(svc.acquireSeed(V, 100, SEED)).rejects.toThrow(/holds 2\.00 XLM but a new market needs 100\.00 XLM/);
    expect(stellar.vaultWithdraw).not.toHaveBeenCalled();
    expect(repo.listSeeds()).toEqual([]);
  });

  it('two feeds asking at once cannot both spend the same balance', async () => {
    const { svc, stellar } = setup([], {}, { balance: SEED });
    const results = await Promise.allSettled([svc.acquireSeed(V, 100, SEED), svc.acquireSeed(V, 200, SEED)]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(stellar.vaultWithdraw).toHaveBeenCalledTimes(1);
  });

  it('forgets a withdrawal that failed before it was ever sent', async () => {
    const { svc, repo, stellar } = setup([], {}, { balance: SEED });
    stellar.vaultWithdraw.mockRejectedValueOnce(new Error('simulation failed'));
    await expect(svc.acquireSeed(V, 100, SEED)).rejects.toThrow('simulation failed');
    expect(repo.getSeed(100)).toBeUndefined();
    await expect(svc.acquireSeed(V, 100, SEED)).resolves.toMatchObject({ txHash: 'WTX' });
  });

  describe('when the withdrawal was sent but its confirmation was lost', () => {
    const lost = async () => {
      const ctx = setup([], {}, { balance: 5n * SEED });
      ctx.stellar.vaultWithdraw.mockImplementationOnce(async (_v, _a, onSigned) => {
        onSigned('LOSTTX');
        throw new Error('timed out');
      });
      await expect(ctx.svc.acquireSeed(V, 100, SEED)).rejects.toThrow('timed out');
      return ctx;
    };

    it.each(['success', 'unknown'])('uses that money if the outcome is %s', async (outcome) => {
      const { svc, stellar } = await lost();
      stellar.transactionOutcome.mockResolvedValue(outcome);
      await expect(svc.acquireSeed(V, 100, SEED)).resolves.toEqual({ amountStroops: SEED, txHash: 'LOSTTX' });
      expect(stellar.vaultWithdraw).toHaveBeenCalledTimes(1);
    });

    it('waits while it could still land', async () => {
      const { svc, stellar } = await lost();
      stellar.transactionOutcome.mockResolvedValue('pending');
      await expect(svc.acquireSeed(V, 100, SEED)).rejects.toThrow(/not confirmed yet/);
      expect(stellar.vaultWithdraw).toHaveBeenCalledTimes(1);
    });

    it('withdraws again only once it is known to have failed', async () => {
      const { svc, stellar } = await lost();
      stellar.transactionOutcome.mockResolvedValue('failed');
      await expect(svc.acquireSeed(V, 100, SEED)).resolves.toMatchObject({ txHash: 'WTX' });
      expect(stellar.vaultWithdraw).toHaveBeenCalledTimes(2);
    });
  });
});
