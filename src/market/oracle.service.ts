import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PythLazerClient, type JsonOrBinaryResponse } from '@pythnetwork/pyth-lazer-sdk';
import { hermesPriceToCents } from './pyth-price';

export interface SignedPriceUpdate {
  /** Raw `leEcdsa` bytes, ready to pass straight to the market contract's `settle`. */
  payload: Buffer;
  /**
   * The same update, already decoded to cents — from the `parsed` field
   * Lazer includes in the same message when the subscription requests it,
   * not a second round trip or a hand-rolled decode of `leEcdsa` itself.
   * `undefined` if parsed data was absent/malformed for this feed, which
   * callers must treat as "no cross-check possible," not an error — the
   * signed payload is still independently verified on-chain either way.
   */
  priceCents: bigint | undefined;
}

/**
 * Pyth Lazer WebSocket client. Wraps `@pythnetwork/pyth-lazer-sdk`'s
 * `PythLazerClient`, which already owns connection pooling and reconnection
 * — this class's job is just: track whether the feed is usable right now
 * (`isAvailable`), and resolve the first signed price update for a feed
 * once subscribed.
 *
 * `isAvailable` starts `false` until the pool actually connects.
 * `MarketService.trySettle` treats "oracle unavailable" as a first-class,
 * expected state, not an error — but no longer means an automatic refund:
 * it tries the contract's Reflector-only `settle_via_reflector` path
 * first (real, price-verified settlement with no Lazer token needed —
 * see that method's doc comment), only falling through to the
 * permissionless `cancel` liveness backstop if that itself fails (a
 * market old enough to predate `settle_via_reflector` existing on its
 * deployed wasm, or Reflector itself being unavailable/stale/divergent).
 */
const RETRY_INITIAL_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;

@Injectable()
export class OracleService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OracleService.name);
  private client: PythLazerClient | undefined;
  private nextSubscriptionId = 1;
  private available = false;
  private configured = false;
  private lastStateChangeAt: Date | undefined;
  private lastUpdateReceivedAt: Date | undefined;
  private destroyed = false;
  private retryTimer?: NodeJS.Timeout;
  private retryDelayMs = RETRY_INITIAL_MS;

  constructor(private readonly config: ConfigService) {}

  get isAvailable(): boolean {
    return this.available;
  }

  /** Returns the observable oracle status for the admin dashboard. */
  get status(): {
    configured: boolean;
    available: boolean;
    lastStateChangeAt: string | null;
    lastUpdateReceivedAt: string | null;
  } {
    return {
      configured: this.configured,
      available: this.available,
      lastStateChangeAt: this.lastStateChangeAt?.toISOString() ?? null,
      lastUpdateReceivedAt: this.lastUpdateReceivedAt?.toISOString() ?? null,
    };
  }

  private setAvailable(value: boolean): void {
    this.available = value;
    this.lastStateChangeAt = new Date();
  }

  async onModuleInit(): Promise<void> {
    const token = this.config.get<string>('pythLazerToken');
    this.configured = !!token;
    if (!token) {
      this.logger.warn('PYTH_LAZER_TOKEN not set — settlement will use settle_via_reflector (Reflector-only, no Lazer payload) instead');
      return;
    }
    await this.connect(token);
  }

  /**
   * Attempts the initial connect; on failure, schedules a retry with capped
   * exponential backoff (5s → 5min) instead of leaving `this.client`
   * permanently `undefined` for the life of the process (see #112).
   */
  private async connect(token: string): Promise<void> {
    if (this.destroyed) return;
    try {
      this.client = await PythLazerClient.create({
        token,
        webSocketPoolConfig: {
          urls: [this.config.get<string>('pythLazerWsUrl')!],
        },
      });
      this.client.addAllConnectionsDownListener(() => {
        this.logger.warn('all Pyth Lazer connections down');
        this.setAvailable(false);
      });
      this.client.addConnectionRestoredListener(() => {
        this.logger.log('Pyth Lazer connection restored');
        this.setAvailable(true);
      });
      this.setAvailable(true);
      this.retryDelayMs = RETRY_INITIAL_MS;
    } catch (err) {
      this.logger.error(`failed to connect to Pyth Lazer: ${(err as Error).message}`);
      this.setAvailable(false);
      this.scheduleRetry(token);
    }
  }

  private scheduleRetry(token: string): void {
    if (this.destroyed) return;
    this.retryTimer = setTimeout(() => {
      this.retryDelayMs = Math.min(this.retryDelayMs * 2, RETRY_MAX_MS);
      void this.connect(token);
    }, this.retryDelayMs);
    this.retryTimer.unref();
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.client?.shutdown();
  }

  /**
   * Resolves the first signed update received for `feedId` after
   * subscribing — both the raw `leEcdsa` payload (`settle`'s actual
   * argument) and, from the same message (`parsed: true` on the
   * subscription), the same price already decoded to cents for
   * `MarketService`'s settlement cross-check. Rejects if no update arrives
   * within `timeoutMs`.
   */
  waitForUpdate(feedId: number, timeoutMs = 30_000): Promise<SignedPriceUpdate> {
    if (!this.client || !this.available) {
      return Promise.reject(new Error('Pyth Lazer client is not available'));
    }
    const client = this.client;
    const subscriptionId = this.nextSubscriptionId++;

    return new Promise<SignedPriceUpdate>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`timed out waiting for a price update for feed ${feedId}`));
      }, timeoutMs);

      const listener = (event: JsonOrBinaryResponse) => {
        if (event.type !== 'binary') return;
        if (event.value.subscriptionId !== subscriptionId) return;
        if (!event.value.leEcdsa) return;
        cleanup();
        this.lastUpdateReceivedAt = new Date();
        const feed = event.value.parsed?.priceFeeds.find((f) => f.priceFeedId === feedId);
        const priceCents =
          feed?.price !== undefined && feed?.exponent !== undefined
            ? hermesPriceToCents(feed.price, feed.exponent)
            : undefined;
        resolve({ payload: event.value.leEcdsa, priceCents });
      };

      const cleanup = () => {
        clearTimeout(timer);
        client.unsubscribe(subscriptionId);
      };

      client.addMessageListener(listener);
      client.subscribe({
        type: 'subscribe',
        subscriptionId,
        priceFeedIds: [feedId],
        properties: ['price', 'exponent', 'feedUpdateTimestamp'],
        formats: ['leEcdsa'],
        deliveryFormat: 'binary',
        parsed: true,
        channel: 'fixed_rate@200ms',
      });
    });
  }
}
