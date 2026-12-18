import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MarketRepository } from './market.repository';
import { MarketService } from './market.service';
import { MarketEvents } from './market-events';
import { StellarService } from './stellar.service';
import { AdminActivityRepository } from './admin-activity.repository';
import { fetchHermesPriceCents } from './pyth-price';
import type { WatchedMarket } from './market.types';

export interface FeedCatalogEntry {
  feedId: number;
  hermesFeedId: string;
  symbol: string;
  /** Reflector asset for this feed's strike fallback and on-chain cross-check. */
  reflectorAsset?: string;
}

export interface MarketFactoryRunResult {
  created: { symbol: string; contractId: string; strikePriceCents: string }[];
  skipped: string[];
  failed: { symbol: string; error: string }[];
}

/**
 * "No human clicks a button" market creation, wired to the capital-
 * efficiency vault (see `polaris-contracts/README.md`) so a fresh market's
 * seed liquidity comes from shared custody rather than a manual admin
 * transfer per market. Same structural pattern as `MarketService`
 * (`Injectable`, `Logger`, a timer armed in `onModuleInit`) rather than a
 * new scheduling dependency.
 *
 * Trust model is unchanged from the existing `POST /markets/create`: this
 * service acts as the oracle's own admin-authorized identity, the same key
 * that already deploys and settles markets today — not a new permission
 * surface.
 */
@Injectable()
export class MarketFactoryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MarketFactoryService.name);
  private timer: NodeJS.Timeout | undefined;
  // Guards against the periodic sweep and the 'finalized' event both seeing
  // "no open market" for the same feed around the same moment and both
  // starting a create — checked+added synchronously with hasOpenMarket in
  // rollFeed, so there's no await between the check and the reservation.
  private readonly rolling = new Set<number>();
  private paused = false;

  constructor(
    private readonly repo: MarketRepository,
    private readonly markets: MarketService,
    private readonly stellar: StellarService,
    private readonly config: ConfigService,
    private readonly events: MarketEvents,
    private readonly activity: AdminActivityRepository,
  ) {}

  // ---- factory pause/resume (issue #179) -----------------------------------
  // In-memory flag backed by SQLite so the paused state survives restarts.
  // The flag is loaded eagerly in onModuleInit before the timer starts, so
  // a restart after a pause keeps the factory stopped without operator
  // intervention.
  private paused = false;

  /** Pause the factory; persists across restarts. Returns the new state. */
  pause(): { paused: true } {
    this.paused = true;
    this.activity.setFlag('factory_paused', '1');
    this.logger.warn('Market factory PAUSED by admin');
    return { paused: true };
  }

  /** Resume the factory. Returns the new state. */
  resume(): { paused: false } {
    this.paused = false;
    this.activity.setFlag('factory_paused', '0');
    this.logger.log('Market factory RESUMED by admin');
    return { paused: false };
  }

  /** Current pause state (for the admin overview). */
  isPaused(): boolean {
    return this.paused;
  }

  onModuleInit(): void {
    // Restore persisted pause state before arming the timer (issue #179).
    this.paused = this.activity.getFlag('factory_paused') === '1';
    if (this.paused) this.logger.warn('Market factory starting in PAUSED state (persisted from prior run)');

    // Relies on MarketService.onModuleInit() never emitting 'finalized'
    // *synchronously* during Nest's provider-init tick — true today, since
    // its fire-and-forget trySettle/tryCancel calls are gated on real I/O
    // (oracle wait, RPC), so they can't resolve before this listener is
    // registered a few lines below in the same synchronous tick.
    this.events.on('finalized', (m: WatchedMarket) => {
      try {
        void this.redeemFromMarket(m);
        const entry = this.catalogEntry(m.feedId);
        if (entry) void this.rollFeed(entry);
      } catch (err) {
        // EventEmitter doesn't catch listener exceptions itself — an
        // unhandled one here would become an unhandled rejection, not a
        // logged, contained failure like everywhere else in this class.
        this.logger.error(`'finalized' handler failed for ${m.contractId}: ${(err as Error).message}`);
      }
    });

    const intervalSecs = this.config.get<number>('marketFactoryIntervalSecs')!;
    this.timer = setInterval(() => void this.run(), intervalSecs * 1000);
    this.timer.unref?.();

    // Boot-time reconciliation pass, distinct from the interval above and
    // from the 'finalized' event: covers the narrow gap neither handles —
    // a crash strictly between a market's terminal persist() completing and
    // its successor being created, where the event that would have
    // triggered it already fired and was lost. (A market that was still
    // open pre-crash and resolves *during* this boot is covered once
    // MarketService re-arms it and the event fires, not by this.)
    void this.run();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * One pass over the catalog. Every entry is independent — a failure on
   * one (bad Hermes lookup, an underfunded vault, a deploy hiccup) is
   * logged and skipped rather than aborting the rest, same "isolate the
   * blast radius per unit of work" shape as `MarketService`'s per-market
   * timers.
   */
  async run(): Promise<MarketFactoryRunResult> {
    await this.checkHotWalletBalances();
    await this.retryFailedRedemptions();
    const catalog = this.config.get<FeedCatalogEntry[]>('feedCatalog') ?? [];
    const result: MarketFactoryRunResult = { created: [], skipped: [], failed: [] };

    for (const entry of catalog) {
      const outcome = await this.rollFeed(entry);
      if (outcome.status === 'skipped') result.skipped.push(entry.symbol);
      else if (outcome.status === 'failed') result.failed.push({ symbol: entry.symbol, error: outcome.error });
      else result.created.push({ symbol: entry.symbol, contractId: outcome.contractId, strikePriceCents: outcome.strikePriceCents });
    }
    return result;
  }

  /**
   * Retries failed `redeem_from_market` vault flows (issue #312). A failed
   * redemption leaves a market's capital outside the vault until an admin
   * intervenes; this scans `getFailedVaultRedemptions()` on every factory
   * run and retries each market that has no later successful redemption,
   * bounded to `MAX_REDEEM_RETRIES` attempts per market. A permanent
   * contract error (e.g. already redeemed) marks the row resolved so it is
   * never retried again.
   */
  private async retryFailedRedemptions(): Promise<void> {
    const failed = this.repo.getFailedVaultRedemptions();
    if (!failed.length) return;

    const succeeded = new Set(this.repo.getSuccessfulVaultRedemptions());
    const attempts = new Map<string, number>();

    for (const row of failed) {
      if (succeeded.has(row.marketContractId)) continue;
      const count = attempts.get(row.marketContractId) ?? 0;
      if (count >= MAX_REDEEM_RETRIES) continue;
      attempts.set(row.marketContractId, count + 1);

      try {
        await this.stellar.redeemFromMarket(row.marketContractId);
        this.repo.insertVaultFlow({
          marketContractId: row.marketContractId,
          flowType: 'redeem_from_market',
          status: 'success',
          amountStroops: row.amountStroops,
        });
        this.logger.log(`retried redeem_from_market for ${row.marketContractId} succeeded`);
      } catch (err) {
        const message = (err as Error).message ?? String(err);
        if (isPermanentRedeemError(message)) {
          this.repo.markVaultFlowResolved(row.id);
          this.logger.warn(`redeem_from_market for ${row.marketContractId} permanently failed (${message}); marked resolved`);
        } else {
          this.logger.warn(`retry redeem_from_market for ${row.marketContractId} failed (attempt ${count + 1}/${MAX_REDEEM_RETRIES}): ${message}`);
        }
      }
    }
  }

  /**
   * Creates a successor for one catalog entry if (and only if) it doesn't
   * already have an open/pending market and nothing else is already rolling
   * it — the single entry point both the periodic sweep and the
   * 'finalized' event call, so there's exactly one place that can start a
   * creation, not two independently-maintained ones.
   */
  pause(): void {
    this.paused = true;
    this.logger.warn('market factory paused');
  }

  resume(): void {
    this.paused = false;
    this.logger.log('market factory resumed');
  }

  isPaused(): boolean {
    return this.paused;
  }

  private async rollFeed(
    entry: FeedCatalogEntry,
  ): Promise<
    | { status: 'skipped' }
    | { status: 'failed'; error: string }
    | { status: 'created'; contractId: string; strikePriceCents: string }
  > {
    // Return 'skipped' while paused so the caller's result list reflects the
    // factory is intentionally not creating markets (issue #179).
    if (this.paused || this.hasOpenMarket(entry.feedId) || this.rolling.has(entry.feedId)) {
      return { status: 'skipped' };
    }
    this.rolling.add(entry.feedId);
    try {
      const orphan = this.orphans.get(entry.feedId);
      if (orphan) {
        this.markets.watch(orphan);
        this.orphans.delete(entry.feedId);
        this.logger.warn(`re-tracked orphaned market ${orphan.contractId} for ${entry.symbol}`);
        return { status: 'created', contractId: orphan.contractId, strikePriceCents: orphan.strikePriceCents };
      }
      const { contractId, strikePriceCents } = await this.createMarketFor

/* … truncated 72 chars — edit only what you need near the top … */
