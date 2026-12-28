import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MarketRepository } from './market.repository';
import { TransactionRejectedError } from './sending-server';
import { StellarService } from './stellar.service';
import { VaultRepository, type VaultSeedRow } from './vault.repository';
import type { OnChainMarket, WatchedMarket } from './market.types';

const RETRY_BASE_MS = 5 * 60 * 1000;
const RETRY_MAX_MS = 6 * 60 * 60 * 1000;
/** RPC nodes behind one URL can lag each other by a few ledgers, so an empty position right after settlement isn't believed yet. */
const EMPTY_POSITION_TRUST_AFTER_MS = 10 * 60 * 1000;

const xlm = (stroops: bigint) => `${(Number(stroops) / 1e7).toFixed(2)} XLM`;

/**
 * Keeps the vault able to fund new markets. A factory market's seed
 * liquidity comes out of the vault and, at settlement, belongs to the vault
 * again as shares in that market. Someone has to call `redeem_from_market`
 * to turn those shares back into balance; this does, for every finalized
 * market, once each.
 *
 * It also owns the way out: a withdrawal is recorded before it is sent and
 * stays on record until a market has used it, so a failed deploy retries
 * with the money already withdrawn instead of withdrawing more.
 */
@Injectable()
export class VaultService {
  private readonly logger = new Logger(VaultService.name);
  /** Orders everything that moves vault money, so a balance check and the withdrawal it allows can't interleave with another. */
  private queue: Promise<unknown> = Promise.resolve();
  private sweeping: Promise<void> | undefined;

  constructor(
    private readonly repo: VaultRepository,
    private readonly markets: MarketRepository,
    private readonly stellar: StellarService,
    private readonly config: ConfigService,
  ) {}

  /** Redeems every finalized market not dealt with yet. Never throws; concurrent calls share one pass. */
  sweep(): Promise<void> {
    this.sweeping ??= this.doSweep().finally(() => (this.sweeping = undefined));
    return this.sweeping;
  }

  private async doSweep(): Promise<void> {
    const vaultId = this.config.get<string>('vaultContract');
    if (!vaultId) return;
    try {
      let recovered = 0n;
      // One queue slot per market, so a new market's withdrawal waits for
      // at most one redemption rather than the whole backlog.
      for (const m of this.dueMarkets(vaultId)) {
        recovered += await this.exclusive(() => this.redeemOne(vaultId, m));
      }
      if (recovered > 0n) this.logger.log(`vault sweep recovered ${xlm(recovered)}`);
    } catch (err) {
      this.logger.error(`vault sweep stopped early: ${(err as Error).message}`);
    }
  }

  getSeed(feedId: number): VaultSeedRow | undefined {
    return this.repo.getSeed(feedId);
  }

  setSeedMarket(feedId: number, marketContractId: string | null): void {
    this.repo.setSeedMarket(feedId, marketContractId);
  }

  /** The seed is now a market's liquidity (tracked by `MarketRepository`), so nothing is outstanding any more. */
  releaseSeed(feedId: number): void {
    this.repo.deleteSeed(feedId);
  }

  /**
   * Makes sure the deployer account holds `amount` of vault money for
   * `feedId`: reuses an earlier unused withdrawal if there is one, else
   * tops the vault up from finalized markets if needed and withdraws.
   * Throws, having sent no withdrawal, if the vault is still short.
   */
  acquireSeed(vaultId: string, feedId: number, amount: bigint): Promise<{ amountStroops: bigint; txHash: string }> {
    return this.exclusive(async () => {
      const existing = await this.resolveSeed(feedId);
      if (existing) {
        this.logger.log(`reusing the unused vault withdrawal ${existing.tx_hash} for feed ${feedId}`);
        return { amountStroops: BigInt(existing.amount_stroops), txHash: existing.tx_hash ?? '' };
      }

      await this.ensureFunded(vaultId, amount);

      this.repo.beginSeed(feedId, amount);
      try {
        const txHash = await this.stellar.vaultWithdraw(vaultId, amount, (hash) => this.repo.setSeedTx(feedId, hash));
        this.repo.markSeedHeld(feedId);
        return { amountStroops: amount, txHash };
      } catch (err) {
        // Without a hash nothing was ever sent, and a rejected transaction
        // moved nothing. Otherwise it may have landed anyway: keep the row
        // and let the next attempt ask the chain.
        if (err instanceof TransactionRejectedError || !this.repo.getSeed(feedId)?.tx_hash) this.repo.deleteSeed(feedId);
        throw err;
      }
    });
  }

  /** The feed's usable seed, after settling the fate of a withdrawal whose confirmation was never seen. */
  private async resolveSeed(feedId: number): Promise<VaultSeedRow | undefined> {
    const seed = this.repo.getSeed(feedId);
    if (!seed || seed.status === 'held') return seed;
    if (!seed.tx_hash) {
      this.repo.deleteSeed(feedId);
      return undefined;
    }
    const outcome = await this.stellar.transactionOutcome(seed.tx_hash, seed.created_at);
    if (outcome === 'pending') {
      throw new Error(`vault withdrawal ${seed.tx_hash} is not confirmed yet, not sending another`);
    }
    if (outcome === 'failed') {
      this.repo.deleteSeed(feedId);
      return undefined;
    }
    if (outcome === 'unknown') {
      // Assuming it landed can at worst fail the deploy; assuming it didn't
      // could drain the vault.
      this.logger.warn(`vault withdrawal ${seed.tx_hash} is too old to look up, assuming it landed`);
    }
    this.repo.markSeedHeld(feedId);
    return { ...seed, status: 'held' };
  }

  private async ensureFunded(vaultId: string, amount: bigint): Promise<void> {
    let balance = await this.stellar.vaultBalance(vaultId);
    if (balance >= amount) return;

    const due = this.dueMarkets(vaultId);
    let recovered = 0n;
    for (const m of due) {
      recovered += await this.redeemOne(vaultId, m);
      if (balance + recovered >= amount) break;
    }
    // Even if nothing was reported recovered: a redemption can land without
    // its confirmation reaching us.
    if (due.length > 0) balance = await this.stellar.vaultBalance(vaultId);
    if (balance < amount) {
      throw new Error(
        `vault ${vaultId} holds ${xlm(balance)} but a new market needs ${xlm(amount)}, and no finalized market has enough left to redeem. Deposit XLM into the vault.`,
      );
    }
  }

  private dueMarkets(vaultId: string): WatchedMarket[] {
    const now = Date.now();
    return this.markets.getAll().filter((m) => {
      if (m.status !== 'settled' && m.status !== 'cancelled') return false;
      const done = this.repo.getRedemption(vaultId, m.contractId);
      return !done || (done.outcome === 'retry' && (done.next_attempt_at ?? 0) <= now);
    });
  }

  /** Returns the stroops recovered. Never throws: a failure is recorded for a later retry so the next market still gets its turn. */
  private async redeemOne(vaultId: string, m: WatchedMarket): Promise<bigint> {
    const marketId = m.contractId;
    /** A redemption that was sent and may have landed. */
    let sent: { txHash: string; amountStroops: bigint } | undefined;
    try {
      // Another pass may have finished this one while we were queued.
      const done = this.repo.getRedemption(vaultId, marketId);
      if (done && done.outcome !== 'retry') return 0n;

      if (done?.tx_hash) {
        const earlier = { txHash: done.tx_hash, amountStroops: BigInt(done.amount_stroops ?? 0) };
        sent = earlier;
        const outcome = await this.stellar.transactionOutcome(done.tx_hash, done.updated_at);
        if (outcome === 'pending') throw new Error(`redeem ${done.tx_hash} is not confirmed yet`);
        sent = undefined;
        if (outcome === 'success') {
          this.repo.saveRedemption({ vaultId, marketId, outcome: 'redeemed', ...earlier });
          this.logger.log(`vault redeemed ${xlm(earlier.amountStroops)} from ${marketId} in tx ${earlier.txHash}, confirmed late`);
          return 0n; // already part of any balance read since
        }
      }

      const state = await this.stellar.getMarketState(marketId);
      if (state.status === 'Open') throw new Error('market still reads as open on-chain');
      const [yes, no] = await this.stellar.getPosition(marketId, vaultId);
      const payout = redeemable(state.status, yes, no);

      if (payout === 0n) {
        if (yes === 0n && no === 0n && Date.now() - m.updatedAt < EMPTY_POSITION_TRUST_AFTER_MS) {
          throw new Error('no vault position visible yet');
        }
        this.repo.saveRedemption({ vaultId, marketId, outcome: 'nothing_to_redeem' });
        return 0n;
      }

      const { txHash, amountStroops } = await this.stellar.vaultRedeemFromMarket(vaultId, marketId, (hash) => {
        sent = { txHash: hash, amountStroops: payout };
      });
      this.repo.saveRedemption({ vaultId, marketId, outcome: 'redeemed', amountStroops, txHash });
      this.logger.log(`vault redeemed ${xlm(amountStroops)} from ${marketId} in tx ${txHash}`);
      return amountStroops;
    } catch (err) {
      if (err instanceof TransactionRejectedError) sent = undefined;
      const message = (err as Error).message.split('\n')[0].slice(0, 300);
      const attempts = this.repo.getRedemption(vaultId, marketId)?.attempts ?? 0;
      const delay = Math.min(RETRY_BASE_MS * 2 ** Math.min(attempts, 20), RETRY_MAX_MS);
      this.repo.saveRedemption({
        vaultId,
        marketId,
        outcome: 'retry',
        ...sent,
        nextAttemptAt: Date.now() + delay,
        lastError: message,
      });
      this.logger.warn(`vault redeem from ${marketId} failed, retrying in ${Math.round(delay / 60_000)}min: ${message}`);
      return 0n;
    }
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }
}

/** What `redeem` would pay for this position; mirrors `contracts/market`. */
function redeemable(status: OnChainMarket['status'], yes: bigint, no: bigint): bigint {
  if (status === 'ResolvedYes') return yes;
  if (status === 'ResolvedNo') return no;
  return (yes + no) / 2n;
}
