import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { StellarService } from './stellar.service';
import { OracleService } from './oracle.service';
import { MarketRepository } from './market.repository';
import { MarketEvents } from './market-events';
import { AdminActivityRepository } from './admin-activity.repository';
import { MetricsService } from './metrics.service';
import { fetchHermesPriceCents } from './pyth-price';
import type { WatchedMarket } from './market.types';
import type { FeedCatalogEntry } from './market-factory.service';

const RECONCILE_READ_RETRY_DELAY_MS = 750;
/**
 * `settle()` failing once used to go straight to `scheduleCancelFallback`
 * with no retry at all — fine when every failure mode was essentially
 * permanent (bad payload, wrong feed), but the on-chain Reflector
 * cross-check (see `polaris-contracts/README.md`) adds one that plausibly
 * isn't: a single missed 5-minute Reflector update cycle landing badly is
 * likely self-healing within a couple of minutes, and treating it
 * identically to a genuine permanent divergence means refunding a market
 * that would have resolved fine shortly after. A few retries, spaced out,
 * costs little (a real market's grace period is comfortably longer than
 * this whole retry budget) and gives a transient blip room to clear before
 * falling through to the cancel fallback.
 */
const SETTLE_RETRY_ATTEMPTS = 3;
const SETTLE_RETRY_DELAY_MS = 75_000;
/**
 * Confirmed live, twice, this session: a timer scheduled to fire exactly at
 * `expiry`/`grace_period_secs` (computed from this process's wall clock)
 * can beat the chain to it — the contract checks `now >= ...` against the
 * *last-closed ledger's* timestamp, which can lag real wall-clock time by
 * roughly one ledger-close interval (Stellar targets ~5s). A settle/cancel
 * fired right at that boundary gets a spurious `ExpiryNotReached`/
 * `GracePeriodNotElapsed` even though the deadline has "already" passed
 * locally — it self-heals on the next real-world second, but shows up as a
 * market stuck reporting `pending` with a confusing error until something
 * retries it. This buffer only affects *scheduled* fires right at the
 * boundary, not the "already clearly overdue" immediate-fire branches in
 * `arm()`, which don't need it.
 */
const LEDGER_LAG_BUFFER_MS = 8_000;
/**
 * Node stores a timer's delay as a 32-bit signed integer: any delay above
 * 2^31 - 1 ms (~24.8 days) is replaced with 1ms, with only a
 * TimeoutOverflowWarning on stderr. A market expiring further out than that
 * would get its settle (or cancel) attempt almost immediately instead of at
 * expiry, so `scheduleAt` waits in hops no longer than this.
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Mirrors the bounds enforced by `contracts/market::initialize` so an admin
 * can dry-run a market-creation payload without deploying a contract or
 * paying a transaction fee. Keep these in sync with the contract's
 * `initialize` checks.
 */
export const MARKET_VALIDATION_BOUNDS = {
  minFeeBps: 0,
  maxFeeBps: 1_000,
  minLiquidity: 1n,
  maxLiquidity: 1_000_000_000_000n,
  minGracePeriodSecs: 0,
  maxGracePeriodSecs: 30 * 24 * 60 * 60,
} as const;

export interface MarketValidationInput {
  feedId?: number;
  expiry?: number;
  feeBps?: number;
  liquidity?: string | number | bigint;
  gracePeriodSecs?: number;
}

export interface MarketValidationResult {
  ok: boolean;
  errors: string[];
}

/**
 * Owns the in-memory timer state that drives settlement automation. The
 * contract itself is the source of truth for whether a market is actually
 * resolved — this is best-effort automation on top of it, not a second
 * source of truth. See the module doc below for the invariant that matters.
 *
 * Every failure path in `trySettle` falls through to a scheduled `cancel`
 * (never a silent stop) — the contract's permissionless `cancel` is the
 * backstop; this service just triggers it automatically so a bettor never
 * has to notice the oracle was down and call it themselves.
 */
@Injectable()
export class MarketService implements OnModuleInit {
  private readonly logger = new Logger(MarketService.name);
  private readonly settleTimers = new Map<string, NodeJS.Timeout>();
  private readonly cancelTimers = new Map<string, NodeJS.Timeout>();
  /**
   * Tracks markets currently inside `trySettle`'s retry loop. `trySettle`
   * has no per-market guard of its own: the scheduled retry path (sleeping
   * up to `SETTLE_RETRY_DELAY_MS` between attempts) and an admin's manual
   * `triggerSettle` can both call it for the same market at the same
   * time — e.g. an admin forces a retry during the 75s sleep of an
   * already-running automatic retry loop — and both loops then submit
   * `settle` concurrently for the same contract. Checked at the start of
   * both entry points (`arm`'s scheduled fire and `triggerSettle`).
   */
  private readonly settleInFlight = new Set<string>();

  constructor(
    private readonly repo: MarketRepository,
    private readonly stellar: StellarService,
    private readonly oracle: OracleService,
    private readonly config: ConfigService,
    private readonly events: MarketEvents,
    private readonly activity: AdminActivityRepository,
    private readonly metrics: MetricsService,
  ) {
    metrics.register('polaris_settle_success', 'Markets successfully settled');
    metrics.register('polaris_settle_failure', 'Settle attempts that failed and fell to cancel');
    metrics.register('polaris_cancel_success', 'Markets successfully cancelled');
    metrics.register('polaris_cancel_failure', 'Cancel attempts that failed');
    metrics.register('polaris_settle_retry', 'Transient settle retries before success or fallback');
    metrics.register('polaris_cancel_fallback_scheduled', 'Times a cancel fallback was scheduled after settle failure');
  }

  onModuleInit(): void {
    let staggerIndex = 0;
    for (const m of this.repo.getAll()) {
      if (m.status === 'watching' || m.status === 'pending') {
        const delay = staggerIndex * BOOT_ARM_STAGGER_MS;
        staggerIndex++;
        if (delay === 0) {
          this.arm(m);
        } else {
          setTimeout(() => this.arm(m), delay);
        }
      }
    }
  }

  list(feedId?: number): WatchedMarket[] {
    return feedId === undefined ? this.repo.getAll() : this.repo.getByFeedId(feedId);
  }

  listPaginated(opts: { status?: string[]; limit?: number; before?: string }): WatchedMarket[] {
    return this.repo.list(opts);
  }

  get(contractId: string): WatchedMarket | undefined {
    return this.repo.getById(contractId);
  }

  /**
   * Dry-run validation for market creation. Runs every check
   * `contracts/market::initialize` would enforce without deploying a
   * contract, submitting a transaction, or persisting any state.
   */
  validateMarketCreation(input: MarketValidationInput): MarketValidationResult {
    const errors: string[] = [];
    const nowSecs = Math.floor(Date.now() / 1000);

    if (input.feedId === undefined || input.feedId === null || !Number.isInteger(input.feedId) || input.feedId < 0) {
      errors.push('feedId must be a non-negative integer');
    }

    if (input.expiry === undefined || input.expiry === null || !Number.isFinite(input.expiry)) {
      errors.push('expiry is required');
    } else if (input.expiry <= nowSecs) {
      errors.push(`expiry must be in the future (got ${input.expiry}, now ${nowSecs})`);
    }

    if (input.feeBps === undefined || input.feeBps === null || !Number.isInteger(input.feeBps)) {
      errors.push('feeBps is required and must be an integer');
    } else if (input.feeBps < MARKET_VALIDATION_BOUNDS.minFeeBps || input.feeBps > MARKET_VALIDATION_BOUNDS.maxFeeBps) {
      errors.push(
        `feeBps must be between ${MARKET_VALIDATION_BOUNDS.minFeeBps} and ${MARKET_VALIDATION_BOUNDS.maxFeeBps} (got ${input.feeBps})`,
      );
    }

    if (input.liquidity === undefined || input.liquidity === null) {
      errors.push('liquidity is required');
    } else {
      let liquidity: bigint;
      try {
        liquidity = BigInt(input.liquidity);
      } catch {
        errors.push(`liquidity must be an integer amount (got ${String(input.liquidity)})`);
        liquidity = -1n;
      }
      if (liquidity >= 0n) {
        if (liquidity < MARKET_VALIDATION_BOUNDS.minLiquidity) {
          errors.push(`liquidity must be at least ${MARKET_VALIDATION_BOUNDS.minLiquidity} (got ${liquidity})`);
        } else if (liquidity > MARKET_VALIDATION_BOUNDS.maxLiquidity) {
          errors.push(`liquidity must be at most ${MARKET_VALIDATION_BOUNDS.maxLiquidity} (got ${liquidity})`);
        }
      }
    }

    if (input.gracePeriodSecs !== undefined && input.gracePeriodSecs !== null) {
      if (!Number.isInteger(input.gracePeriodSecs)) {
        errors.push('gracePeriodSecs must be an integer');
      } else if (
        input.gracePeriodSecs < MARKET_VALIDATION_BOUNDS.minGracePeriodSecs ||
        input.gracePeriodSecs > MARKET_VALIDATION_BOUNDS.maxGracePeriodSecs
      ) {
        errors.push(
          `gracePeriodSecs must be between ${MARKET_VALIDATION_BOUNDS.minGracePeriodSecs} and ${MARKET_VALIDATION_BOUNDS.maxGracePeriodSecs} (got ${input.gracePeriodSecs})`,
        );
      }
    }

    return { ok: errors.length === 0, errors };
  }

  watch(m: Omit<WatchedMarket, 'status' | 'createdAt' | 'updatedAt'>): WatchedMarket {
    // Re-watching an already-tracked market must be a no-op, not a reset:
    // overwriting status back to 'watching' would erase a terminal market's
    // settleTxHash/last_error and re-arm() would immediately fire a doomed
    // tryCancel/trySettle against a market that's already resolved. Only a
    // genuinely new contractId gets inserted fresh.
    const existing = this.repo.getById(m.contractId);
    if (existing) {
      if (!this.isTerminal(existing.status)) {
        this.arm(existing);
      }
      return existing;
    }
    const now = Date.now();
    const watched: WatchedMarket = { ...m, status: 'watching', createdAt: now, updatedAt: now };
    this.repo.upsert(watched);
    this.arm(watched);
    return watched;
  }

  /** Admin manual retry — used when auto-settlement failed and an operator wants to force another attempt. */
  async triggerSettle(contractId: string): Promise<void> {
    const m = this.repo.getById(contractId);
    if (!m) throw new Error(`unknown market ${contractId}`);
    await this.trySettle(m);
  }

  async triggerCancel(contractId: string): Promise<void> {
    const m = this.repo.getById(contractId);
    if (!m) throw new Error(`unknown market ${contractId}`);
    await this.tryCancel(m);
  }

  /**
   * Schedule or immediately fire settlement/cancellation timers for .
   * Pre-expiry → schedule  at expiry+lag; in grace period → fire  now;
   * past grace period → fire  now. Clears any existing timers first.
   */
  private arm(m: WatchedMarket): void {
    const now = Date.now();
    const expiryMs = m.expiry * 1000;
    const graceEndMs = expiryMs + m.gracePeriodSecs * 1000;

    this.clearTimers(m.contractId);

    if (now < expiryMs) {
      this.scheduleAt(this.settleTimers, m.contractId, expiryMs + LEDGER_LAG_BUFFER_MS, () => void this.trySettle(m));
    } else if (now < graceEndMs) {
      void this.trySettle(m);
    } else {
      void this.tryCancel(m);
    }
  }

  private clearTimers(contractId: string): void {
    const settle = this.settleTimers.get(contractId);
    if (settle) {
      clearTimeout(settle);
      this.settleTimers.delete(contractId);
    }
    const cancel = this.cancelTimers.get(contractId);
    if (cancel) {
      clearTimeout(cancel);
      this.cancelTimers.delete(contractId);
    }
  }

  private scheduleAt(
    timers: Map<string, NodeJS.Timeout>,
    contractId: string,
    targetMs: number,
    fn: () => void,
  ): void {
    const delay = Math.max(0, targetMs - Date.now());
    if (delay > MAX_TIMER_DELAY_MS) {
      const t = setTimeout(() => this.scheduleAt(timers, contractId, targetMs, fn), MAX_TIMER_DELAY_MS);
      timers.set(contractId, t);
      return;
    }
    const t = setTimeout(fn, delay);
    timers.set(contractId, t);
  }

  private isTerminal(status: WatchedMarket['status']): boolean {
    return status === 'settled' || status === 'cancelled' || status === 'failed';
  }

  private async trySettle(m: WatchedMarket): Promise<void> {
    if (this.settleInFlight.has(m.contractId)) return;
    this.settleInFlight.add(m.contractId);
    try {
      for (let attempt = 1; attempt <= SETTLE_RETRY_ATTEMPTS; attempt++) {
        try {
          await this.stellar.settleMarket(m.contractId);
          this.metrics.increment('polaris_settle_success');
          return;
        } catch (err) {
          this.logger.warn(`settle attempt ${attempt} failed for ${m.contractId}: ${String(err)}`);
          if (attempt < SETTLE_RETRY_ATTEMPTS) {
            this.metrics.increment('polaris_settle_retry');
            await new Promise((r) => setTimeout(r, SETTLE_RETRY_DELAY_MS));
          }
        }
      }
      this.metrics.increment('polaris_settle_failure');
      this.metrics.increment('polaris_cancel_fallback_scheduled');
      await this.tryCancel(m);
    } finally {
      this.settleInFlight.delete(m.contractId);
    }
  }

  private async tryCancel(m: WatchedMarket): Promise<void> {
    try {
      await this.stellar.cancelMarket(m.contractId);
      this.metrics.increment('polaris_cancel_success');
    } catch (err) {
      this.metrics.increment('polaris_cancel_failure');
      this.logger.error(`cancel failed for ${m.contractId}: ${String(err)}`);
    }
  }
}
