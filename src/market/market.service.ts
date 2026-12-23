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
 * Cancel retries used to re-schedule at a fixed interval forever, with no
 * attempt counter, backoff, or ceiling — a permanently failing cancel (old
 * wasm, contract-level rejection, out-of-funds fee payer) would retry for
 * the life of the process, costing a simulation (and possibly a fee) each
 * time and looking identical to a market about to recover. Retries now back
 * off exponentially from `CANCEL_RETRY_DELAY_MS` up to `CANCEL_RETRY_MAX_DELAY_MS`,
 * and stop after `CANCEL_RETRY_MAX_ATTEMPTS` with a metric and a clear
 * `lastError` so an operator knows to step in.
 */
const CANCEL_RETRY_DELAY_MS = 60_000;
const CANCEL_RETRY_MAX_DELAY_MS = 60 * 60 * 1000;
const CANCEL_RETRY_MAX_ATTEMPTS = 6;
/** Matches Soroban contract errors surfaced as `Error(Contract, #N)` — retrying these can never succeed. */
const PERMANENT_CONTRACT_ERROR_RE = /Error\(Contract,\s*#\d+\)/;

export type SettleOutcome = 'settled' | 'failed' | 'skipped';
export type CancelOutcome = 'cancelled' | 'failed' | 'skipped';
export type MarketActionOutcome = SettleOutcome | CancelOutcome;
export interface MarketActionResult {
  outcome: MarketActionOutcome;
  lastError?: string;
}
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
  /** Per-market cancel retry attempt counts, cleared on success or terminal state. */
  private readonly cancelAttempts = new Map<string, number>();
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
    metrics.register('polaris_cancel_gave_up', 'Markets whose cancel retries were abandoned after the maximum attempts');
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
   * market's cached `status` against a fresh `get_market()` read and alerts
   * (via the existing logger/metrics alert path) only when they have silently
   * diverged. Does not touch the reactive reconciliation paths.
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
      for (const m of this.repo.getAll()) {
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
          this.logger.debug(`Drift check failed for market ${m.contractId}: ${(err as Error).message}`);
        }
      }
    } finally {
      this.driftCheckInFlight = false;
    }
  }

  private mapOnChainStatus(onChain: { status?: string }): string | undefined {
    switch (onChain.status) {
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
  async triggerSettle(contractId: string): Promise<MarketActionResult> {
    const m = this.repo.getById(contractId);
    if (!m) throw new Error(`unknown market ${contractId}`);
    return this.trySettle(m);
  }

  async triggerCancel(contractId: string): Promise<MarketActionResult> {
    const m = this.repo.getById(contractId);
    if (!m) throw new Error(`unknown market ${contractId}`);
    return this.tryCancel(m);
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

  /**
   * Runs `fn` at wall-clock time `fireAtMs`. A delay longer than
   * MAX_TIMER_DELAY_MS is split into hops: each hop that ends early schedules
   * the next one, and stores its handle in `timers` under `contractId`, so
   * `clearTimers` cancels the whole chain at any point.
   */
  private scheduleAt(timers: Map<string, NodeJS.Timeout>, contractId: string, fireAtMs: number, fn: () => void): void {
    const delay = Math.max(0, fireAtMs - Date.now());
    const hop = Math.min(delay, MAX_TIMER_DELAY_MS);
    const timer = setTimeout(() => {
      if (hop < delay) this.scheduleAt(timers, contractId, fireAtMs, fn);
      else fn();
    }, hop);
    timers.set(contractId, timer);
  }

  /** True when the market has reached a final state ( or ) and no further automation should run. */
  private isTerminal(status: WatchedMarket['status']): boolean {
    return status === 'settled' || status === 'cancelled';
  }

  /**
   * Attempt to settle `m` via Lazer (or Reflector if no Lazer token is configured).
   * Retries up to `settleRetryAttempts` times before falling through to `scheduleCancelFallback`.
   * No-op if the market is already in a terminal state.
   */
  private async trySettle(m: WatchedMarket): Promise<SettleOutcome> {
    if (this.isTerminal(m.status)) return 'skipped';

    if (this.settleInFlight.has(m.contractId)) {
      this.logger.warn(`settle already in flight for ${m.contractId}, skipping concurrent call`);
      return 'skipped';
    }
    this.settleInFlight.add(m.contractId);
    try {
      return await this.trySettleInner(m);
    } finally {
      this.settleInFlight.delete(m.contractId);
    }
  }

  private async trySettleInner(m: WatchedMarket): Promise<SettleOutcome> {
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
      //
      // This path gets the same retry budget as the Lazer path: a single
      // missed Reflector update cycle at expiry is transient and should not
      // turn into a full refund for a market that would have settled fine a
      // minute later.
      return this.runSettleWithRetries(m, 'Reflector', async () => {
        const txHash = await this.stellar.settleViaReflector(m.contractId);
        this.persist(m, { status: 'settled', settleTxHash: txHash, lastError: undefined });
        this.logger.log(`settled ${m.contractId} via Reflector (no Lazer token configured) in tx ${txHash}`);
        this.metrics.inc('polaris_settle_success');
      });
    }

    const settleTimeoutMs = this.config.get<number>('settleTimeoutMs')!;
    return this.runSettleWithRetries(m, 'Lazer', async () => {
      const { payload, priceCents: lazerPriceCents } = await this.oracle.waitForUpdate(m.feedId, settleTimeoutMs);
      await this.crossCheckAgainstHermes(m, lazerPriceCents);
      const txHash = await this.stellar.settle(m.contractId, payload);
      this.persist(m, { status: 'settled', settleTxHash: txHash, lastError: undefined });
      this.logger.log(`settled ${m.contractId} in tx ${txHash}`);
      this.metrics.inc('polaris_settle_success');
    });
  }

  /**
   * Shared retry loop for both settlement routes: runs `attemptFn` up to
   * `settleRetryAttempts` times with `settleRetryDelayMs` between attempts,
   * reconciling with the chain after every failure. On final failure it
   * persists `pending` with `lastError` and schedules the cancel fallback.
   */
  private async runSettleWithRetries(
    m: WatchedMarket,
    label: string,
    attemptFn: () => Promise<void>,
  ): Promise<SettleOutcome> {
    const settleRetryAttempts = this.config.get<number>('settleRetryAttempts')!;
    const settleRetryDelayMs = this.config.get<number>('settleRetryDelayMs')!;
    for (let attempt = 1; attempt <= settleRetryAttempts; attempt++) {
      try {
        await attemptFn();
        return 'settled';
      } catch (err) {
        const message = (err as Error).message;
        if (await this.reconcileWithChain(m)) return 'settled';
        if (attempt < settleRetryAttempts) {
          this.logger.warn(
            `${label} settle attempt ${attempt}/${settleRetryAttempts} failed for ${m.contractId}, retrying in ${settleRetryDelayMs / 1000}s: ${message}`,
          );
          this.metrics.inc('polaris_settle_retry');
          await new Promise((resolve) => setTimeout(resolve, settleRetryDelayMs));
          continue;
        }
        this.logger.error(`${label} settle failed for ${m.contractId} after ${settleRetryAttempts} attempts: ${message}`);
        this.metrics.inc('polaris_settle_failure');
        this.persist(m, { status: 'pending', lastError: message });
        this.scheduleCancelFallback(m);
        return 'failed';
      }
    }
    return 'failed';
  }

  /**
   * Call the permissionless on-chain `cancel` for `m`. On success persists `cancelled`;
   * on failure logs and persists `pending` so an admin can retry via `/markets/:id/cancel`.
   */
  private async tryCancel(m: WatchedMarket): Promise<CancelOutcome> {
    const current = this.repo.getById(m.contractId) ?? m;
    if (this.isTerminal(current.status)) return 'skipped';

    try {
      const txHash = await this.stellar.cancel(m.contractId);
      this.cancelAttempts.delete(m.contractId);
      this.persist(m, { status: 'cancelled', settleTxHash: txHash, lastError: undefined });
      this.logger.log(`cancelled ${m.contractId} in tx ${txHash}`);
      this.metrics.inc('polaris_cancel_success');
      return 'cancelled';
    } catch (err) {
      const message = (err as Error).message;
      if (await this.reconcileWithChain(m)) {
        this.cancelAttempts.delete(m.contractId);
        return 'cancelled';
      }
      // Cancel is permissionless and idempotent-safe on-chain (a second
      // call after it's already Cancelled/Resolved just errors) — that case
      // is exactly what reconcileWithChain catches above. Anything else,
      // log and leave status as-is; an admin can retry via /markets/:id/cancel.
      this.logger.error(`cancel failed for ${m.contractId}: ${message}`);
      this.metrics.inc('polaris_cancel_failure');
      if (this.isPermanentCancelError(message)) {
        this.cancelAttempts.delete(m.contractId);
        this.logger.error(`cancel for ${m.contractId} failed with a permanent contract error, not retrying: ${message}`);
        this.metrics.inc('polaris_cancel_gave_up');
        this.persist(m, { status: 'pending', lastError: `gave up after 1 attempts: ${message}` });
        return 'failed';
      }
      const attempts = (this.cancelAttempts.get(m.contractId) ?? 0) + 1;
      this.cancelAttempts.set(m.contractId, attempts);
      if (attempts >= CANCEL_RETRY_MAX_ATTEMPTS) {
        this.cancelAttempts.delete(m.contractId);
        this.logger.error(`cancel for ${m.contractId} gave up after ${attempts} attempts: ${message}`);
        this.metrics.inc('polaris_cancel_gave_up');
        this.persist(m, { status: 'pending', lastError: `gave up after ${attempts} attempts: ${message}` });
        return 'failed';
      }
      this.persist(m, { status: 'pending', lastError: message });
      this.scheduleCancelRetry(m, attempts);
      return 'failed';
    }
  }

  private isPermanentCancelError(message: string): boolean {
    return PERMANENT_CONTRACT_ERROR_RE.test(message);
  }

  private scheduleCancelRetry(m: WatchedMarket, attempts: number): void {
    const existing = this.cancelTimers.get(m.contractId);
    if (existing) clearTimeout(existing);
    const delay = Math.min(CANCEL_RETRY_DELAY_MS * 2 ** (attempts - 1), CANCEL_RETRY_MAX_DELAY_MS);
    this.logger.warn(
      `scheduling cancel retry ${attempts + 1}/${CANCEL_RETRY_MAX_ATTEMPTS} for ${m.contractId} in ${Math.round(delay / 1000)}s`,
    );
    const timer = setTimeout(() => void this.tryCancel(m), delay);
    this.cancelTimers.set(m.contractId, timer);
  }

  /**
   * Defense-in-depth on top of the on-chain signature verification, not a
   * replacement for it: before trusting the Lazer-signed price enough to
   * submit it, cross-check it against Hermes' independently-fetched
   * current price for the same feed (see `settleOracleToleranceBps`'s doc
   * comment in `configuration.ts` for what this does and doesn't catch).
   *
   * Throwing here is deliberately just an ordinary settle failure as far
   * as the caller's existing catch block is concerned — nothing was
   * submitted yet, so `reconcileWithChain`'s fresh on-chain read correctly
   * finds the market still `Open` and falls through to
   * `persist(pending) + scheduleCancelFallback`, the same backstop path
   * every other settle failure already takes. No special-casing needed.
   *
   * Never blocks settlement on its own unavailability: a feed missing from
   * the catalog, no parsed Lazer price, or a failed/timed-out Hermes fetch
   * all just skip the check and let settlement proceed on the signature
   * alone — this must never become a new way for a healthy settlement to
   * silently stall.
   */
  private async crossCheckAgainstHermes(m: WatchedMarket, lazerPriceCents: bigint | undefined): Promise<void> {
    if (lazerPriceCents === undefined) {
      this.recordCheck(m.contractId, { outcome: 'skipped', reason: 'no parsed Lazer price' });
      return;
    }
    const catalog = this.config.get<FeedCatalogEntry[]>('feedCatalog') ?? [];
    const entry = catalog.find((e) => e.feedId === m.feedId);
    if (!entry) {
      this.recordCheck(m.contractId, { outcome: 'skipped', reason: 'feed not in catalog' });
      return;
    }

    let hermesPriceCents: bigint;
    try {
      hermesPriceCents = await fetchHermesPriceCents(this.config.get<string>('pythHermesUrl')!, entry.hermesFeedId);
    } catch (err) {
      const message = (err as Error).message;
      this.logger.warn(`oracle cross-check skipped for ${m.contractId} (Hermes lookup failed): ${message}`);
      this.recordCheck(m.contractId, { outcome: 'skipped', reason: `Hermes lookup failed: ${message}` });
      return;
    }

    const diff = lazerPriceCents > hermesPriceCents ? lazerPriceCents - hermesPriceCents : hermesPriceCents - lazerPriceCents;
    // A real Hermes price of exactly 0 cents is invalid data, not a valid
    // comparison point — treat it as maximal divergence rather than divide
    // by zero.
    const bps = hermesPriceCents === 0n ? 10_000n : (diff * 10_000n) / hermesPriceCents;
    const toleranceBps = BigInt(this.config.get<number>('settleOracleToleranceBps')!);
    const divergenceBps = Number(bps);

    if (bps > toleranceBps) {
      this.recordCheck(m.contractId, {
        outcome: 'failed',
        lazerPriceCents,
        hermesPriceCents,
        divergenceBps,
        reason: `diverge ${bps}bps > tolerance ${toleranceBps}bps`,
      });
      throw new Error(
        `oracle cross-check failed: Lazer ${lazerPriceCents}c vs Hermes ${hermesPriceCents}c diverge ${bps}bps > tolerance ${toleranceBps}bps`,
      );
    }
    this.recordCheck(m.contractId, { outcome: 'ok', lazerPriceCents, hermesPriceCents, divergenceBps });
    this.logger.log(
      `oracle cross-check ok for ${m.contractId}: Lazer ${lazerPriceCents}c vs Hermes ${hermesPriceCents}c (${bps}bps)`,
    );
  }

  /** Best-effort admin-dashboard logging for the cross-check above — see AdminActivityRepository's doc comment: a read-side cache, never allowed to affect the actual settle path. */
  private recordCheck(
    marketContractId: string,
    check: {
      outcome: 'ok' | 'skipped' | 'failed';
      lazerPriceCents?: bigint;
      hermesPriceCents?: bigint;
      divergenceBps?: number;
      reason?: string;
    },
  ): void {
    try {
      this.activity.recordSettlementCheck({
        marketContractId,
        lazerPriceCents: check.lazerPriceCents,
        hermesPriceCents: check.hermesPriceCents,
        divergenceBps: check.divergenceBps,
        outcome: check.outcome,
        reason: check.reason,
      });
    } catch (err) {
      this.logger.warn(`failed to record admin-activity settlement_check for ${marketContractId}: ${(err as Error).message}`);
    }
  }

  /**
   * A `settle`/`cancel` call can fail locally (crash, network blip) *after*
   * the on-chain transaction already succeeded — the call that later
   * re-attempts it then fails too, but with a misleading "AlreadyFinalized"
   * error, and without this check that failure would get persisted as
   * `status: 'pending'` forever. This is purely a tracking-DB correctness
   * fix, not a funds-safety one: the contract itself was never at risk
   * either way, only what this service *reports* about it. Before
   * recording a failure as real, check whether the market is actually
   * already finalized on-chain and, if so, sync local status to match
   * instead. Returns true if it reconciled (caller should stop, not persist
   * a failure).
   *
   * The read itself gets a few retries: confirmed live against testnet that
   * a single transient RPC hiccup on this read alone was enough to make a
   * *correctly finalized* market get stuck reporting `pending` with a stale
   * error forever — `tryCancel`/`trySettle` never auto-retry, so this read
   * silently failing was the only thing standing between "already handled"
   * and "permanently looks broken." A few retries costs at most ~1.5s on the
   * rare path where the first read fails; it doesn't touch the fast path.
   */
  private async reconcileWithChain(m: WatchedMarket): Promise<boolean> {
    let state;
    let lastReadError: unknown;
    const reconcileReadAttempts = this.config.get<number>('reconcileReadAttempts')!;
    for (let attempt = 1; attempt <= reconcileReadAttempts; attempt++) {
      try {
        state = await this.stellar.getMarketState(m.contractId);
        break;
      } catch (err) {
        lastReadError = err;
        if (attempt < reconcileReadAttempts) {
          await new Promise((resolve) => setTimeout(resolve, RECONCILE_READ_RETRY_DELAY_MS));
        }
      }
    }
    if (!state) {
      this.logger.warn(
        `reconcileWithChain: couldn't read ${m.contractId}'s on-chain state after ${reconcileReadAttempts} attempts (${(lastReadError as Error)?.message}) — can't tell if it's already finalized`,
      );
      return false; // can't tell — fall through to the normal failure path
    }
    if (state.status === 'ResolvedYes' || state.status === 'ResolvedNo') {
      this.persist(m, { status: 'settled', lastError: undefined });
      this.logger.warn(`${m.contractId} was already settled on-chain — reconciled local status`);
      return true;
    }
    if (state.status === 'Cancelled') {
      this.persist(m, { status: 'cancelled', lastError: undefined });
      this.logger.warn(`${m.contractId} was already cancelled on-chain — reconciled local status`);
      return true;
    }
    return false;
  }

  /** Apply `patch` to `m` in both the repo and the in-memory reference, and emit `finalized` on the first transition into a terminal state. */
  private persist(m: WatchedMarket, patch: Partial<WatchedMarket>): void {
    const wasTerminal = this.isTerminal(m.status);
    const updated: WatchedMarket = { ...m, ...patch, updatedAt: Date.now() };
    this.repo.upsert(updated);
    Object.assign(m, updated);
    // Only on the actual transition into a terminal state — not on every
    // persist() touching an already-terminal market — so MarketFactoryService
    // (listening for this to roll a successor) doesn't attempt one twice.
    if (!wasTerminal && this.isTerminal(updated.status)) {
      this.events.emit('finalized', updated);
    }
  }

  /** Cancel and remove any pending settle/cancel `setTimeout` handles for `contractId`. */
  private clearTimers(contractId: string): void {
    const s = this.settleTimers.get(contractId);
    if (s) clearTimeout(s);
    const c = this.cancelTimers.get(contractId);
    if (c) clearTimeout(c);
  }
}
