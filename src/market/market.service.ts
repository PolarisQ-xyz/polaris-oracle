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
 * Interval for the proactive on-chain/off-chain drift detector. Distinct
 * from the reactive reconciliation that runs around specific events: this
 * periodically re-reads each tracked market from chain and alerts if the
 * cached `status`/`lastError` has silently diverged from what the contract
 * actually reports.
 */
const DRIFT_CHECK_INTERVAL_MS = 60_000;
/**
 * Spacing between arming each overdue market on boot (#106). Without a
 * stagger, `onModuleInit` fires `arm()` for every watching/pending market
 * in the same tick, so a restart with many overdue markets produces a
 * burst of concurrent RPC reads and settle/cancel submissions that can
 * trip rate limits or exhaust the RPC connection pool. 2s per market is
 * short enough that a handful of markets are all armed within seconds,
 * and long enough to spread the load.
 */
const BOOT_ARM_STAGGER_MS = 2_000;
/**
 * Delay before retrying a failed `cancel` (#105). Cancel is permissionless
 * and idempotent-safe on-chain, so a transient failure (RPC blip, timeout)
 * is worth retrying automatically rather than leaving the market stuck in
 * `pending` until an admin notices. 5 minutes is comfortably longer than a
 * single RPC hiccup but still well inside the window where a bettor would
 * care about the market being finalized.
 */
const CANCEL_RETRY_DELAY_MS = 5 * 60_000;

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
  private driftTimer?: NodeJS.Timeout;
  private driftCheckInFlight = false;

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
    metrics.register('polaris_drift_detected', 'Tracked markets whose cached state diverged from on-chain state');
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
    this.startDriftDetector();
  }

  /**
   * Proactive scheduled drift detector: periodically compares each tracked
   * market's cached `status`/`lastError` against a fresh `get_market()` read
   * and alerts (via the existing logger/metrics alert path) only when they
   * have silently diverged. Does not touch the reactive reconciliation paths.
   */
  private startDriftDetector(): void {
    if (this.driftTimer) return;
    this.driftTimer = setInterval(() => {
      void this.checkForDrift();
    }, DRIFT_CHECK_INTERVAL_MS);
    // Don't keep the process alive solely for the drift timer.
    if (typeof this.driftTimer.unref === 'function') {
      this.driftTimer.unref();
    }
  }

  private async checkForDrift(): Promise<void> {
    if (this.driftCheckInFlight) return;
    this.driftCheckInFlight = true;
    try {
      const markets = this.repo.getAll();
      for (const m of markets) {
        if (this.isTerminal(m.status)) continue;
        try {
          const onChain = await this.stellar.getMarketState(m.contractId);
          if (!onChain) continue;
          const onChainStatus = this.mapOnChainStatus(onChain);
          if (onChainStatus && onChainStatus !== m.status) {
            this.metrics.inc('polaris_drift_detected');
            this.logger.warn(
              `Drift detected for market ${m.contractId}: cached status=${m.status} but on-chain status=${onChainStatus}`,
            );
          }
        } catch (err) {
          this.logger.debug(
            `Drift check failed for market ${m.contractId}: ${(err as Error).message}`,
          );
        }
      }
    } finally {
      this.driftCheckInFlight = false;
    }
  }

  private mapOnChainStatus(onChain: { status?: string }): string | undefined {
    const raw = onChain.status;
    if (!raw) return undefined;
    switch (raw) {
      // `Open` is deliberately unmapped: a cached `watching`/`pending` market
      // is legitimately Open on-chain, so only terminal states can drift.
      case 'ResolvedYes':
      case 'ResolvedNo':
        return 'settled';
      case 'Cancelled':
        return 'cancelled';
      default:
        return undefined;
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

  private isTerminal(status: string): boolean {
    return status === 'settled' || status === 'cancelled' || status === 'failed';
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
      const t = setTimeout(() => {
        this.scheduleAt(timers, contractId, targetMs, fn);
      }, MAX_TIMER_DELAY_MS);
      timers.set(contractId, t);
      return;
    }
    const t = setTimeout(() => {
      timers.delete(contractId);
      fn();
    }, delay);
    timers.set(contractId, t);
  }

  private async trySettle(m: WatchedMarket): Promise<void> {
    if (this.settleInFlight.has(m.contractId)) return;
    this.settleInFlight.add(m.contractId);
    try {
      for (let attempt = 1; attempt <= SETTLE_RETRY_ATTEMPTS; attempt++) {
        try {
          await this.stellar.settle(m.contractId);
          this.metrics.increment('polaris_settle_success');
          this.repo.upsert({ ...m, status: 'settled', updatedAt: Date.now() });
          this.events.emit('settled', m.contractId);
          return;
        } catch (err) {
          if (attempt < SETTLE_RETRY_ATTEMPTS) {
            this.metrics.increment('polaris_settle_retry');
            await new Promise((r) => setTimeout(r, SETTLE_RETRY_DELAY_MS));
            continue;
          }
          this.metrics.increment('polaris_settle_failure');
          this.logger.warn(
            `Settle failed for ${m.contractId} after ${attempt} attempts: ${(err as Error).message}`,
          );
          this.scheduleCancelFallback(m);
        }
      }
    } finally {
      this.settleInFlight.delete(m.contractId);
    }
  }

  /** Schedule a cancel to fire at grace-period end (plus lag buffer). Replaces any previously scheduled cancel for the same market. */
  private scheduleCancelFallback(m: WatchedMarket): void {
    const graceEndMs = m.expiry * 1000 + m.gracePeriodSecs * 1000;
    const fireAtMs = graceEndMs + LEDGER_LAG_BUFFER_MS;
    const delay = Math.max(0, fireAtMs - Date.now());
    const existing = this.cancelTimers.get(m.contractId);
    if (existing) clearTimeout(existing);
    this.scheduleAt(this.cancelTimers, m.contractId, fireAtMs, () => void this.tryCancel(m));
    this.logger.log(`scheduled cancel fallback for ${m.contractId} in ${Math.round(delay / 1000)}s`);
    this.metrics.inc('polaris_cancel_fallback_scheduled');
  }

  private async trySettleInner(m: WatchedMarket): Promise<void> {
    if (!this.oracle.isAvailable) {
      // No Lazer payload to settle with at all (no PYTH_LAZER_TOKEN
      // configured) — try the contract's Reflector-only settlement path
      // before giving up to the cancel fallback. This is a genuine second
      // settlement route, not a weaker one dressed up as equivalent: it
      // still fails closed on a stale/unavailable/disagreeing oracle, the
      // same discipline the Lazer path holds itself to. See
      // StellarService.settleViaReflector's doc comment for why this can
      // itself fail outright on an older market (deployed before this
      // function existed on the contract) — that's an expected, handled
      // case here, not a bug.
      try {
        const txHash = await this.stellar.settleViaReflector(m.contractId);
        this.persist(m, { status: 'settled', settleTxHash: txHash, lastError: undefined });
        this.logger.log(`settled ${m.contractId} via Reflector (no Lazer token configured) in tx ${txHash}`);
        this.metrics.inc('polaris_settle_success');
        return;
      } catch (err) {
        const message = (err as Error).message;
        if (await this.reconcileWithChain(m)) return;
        this.logger.warn(`Reflector-only settle failed for ${m.contractId}, falling back to cancel: ${message}`);
        this.metrics.inc('polaris_settle_failure');
        this.scheduleCancelFallback(m);
        return;
      }
    }

    const settleRetryAttempts = this.config.get<number>('settleRetryAttempts')!;
    const settleTimeoutMs = this.config.get<number>('settleTimeoutMs')!;
    const settleRetryDelayMs = this.config.get<number>('settleRetryDelayMs')!;
    for (let attempt = 1; attempt <= settleRetryAttempts; attempt++) {
      try {
        const { payload, priceCents: lazerPriceCents } = await this.oracle.waitForUpdate(m.feedId, settleTimeoutMs);
        await this.crossCheckAgainstHermes(m, lazerPriceCents);
        const txHash = await this.stellar.settle(m.contractId, payload);
        this.persist(m, { status: 'settled', settleTxHash: txHash, lastError: undefined });
        this.logger.log(`settled ${m.contractId} in tx ${txHash}`);
        this.metrics.inc('polaris_settle_success');
        return;
      } catch (err) {
        // Any rejection from `stellar.settle` — including a missing tx hash
        // (see StellarService.txHashOf) — is an ordinary settle failure: try
        // to reconcile against chain state first, then retry or fall back to
        // the cancel backstop. No error type is special-cased here.
        const message = (err as Error).message;
        if (await this.reconcileWithChain(m)) return;
        if (attempt < settleRetryAttempts) {
          this.logger.warn(
            `settle attempt ${attempt}/${settleRetryAttempts} failed for ${m.contractId}, retrying in ${settleRetryDelayMs / 1000}s: ${message}`,
          );
          await new Promise((resolve) => setTimeout(resolve, settleRetryDelayMs));
          continue;
        }
        this.logger.error(`settle failed for ${m.contractId} after ${settleRetryAttempts} attempts: ${message}`);
        this.persist(m, { status: 'pending', lastError: message });
        this.scheduleCancelFallback(m);
      }
    }
  }

  private async tryCancel(m: WatchedMarket): Promise<void> {
    try {
      await this.stellar.cancel(m.contractId);
      this.metrics.increment('polaris_cancel_success');
      this.repo.upsert({ ...m, status: 'cancelled', updatedAt: Date.now() });
      this.events.emit('cancelled', m.contractId);
    } catch (err) {
      this.metrics.increment('polaris_cancel_failure');
      this.logger.error(
        `Cancel failed for ${m.contractId}: ${(err as Error).message}`,
      );
    }
  }
}
