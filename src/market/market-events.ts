import { Injectable } from '@nestjs/common';
import { EventEmitter } from 'node:events';

/**
 * Decouples `MarketService` from `MarketFactoryService` so neither has to
 * construct-inject the other. `MarketFactoryService` already depends on
 * `MarketService` (to call `.watch()` on a newly-created market) — having
 * `MarketService` depend back on `MarketFactoryService` to trigger an
 * auto-rolled successor would be circular DI, and `market.service.spec.ts`
 * constructs `MarketService` directly (no DI container) in several places,
 * which a `forwardRef()` would force a new constructor arg into everywhere.
 * A plain injectable event bus — Node's built-in `EventEmitter`, no new
 * dependency — sidesteps both problems: `MarketService` only ever emits,
 * `MarketFactoryService` only ever listens.
 *
 * Also carries the per-market trade-event history index (issue #60):
 * `recordTrade()` appends an individual trade event (buy/sell/split/merge/
 * transfer) and `getTrades()` returns a paginated slice of that history.
 */
@Injectable()
export class MarketEvents extends EventEmitter {
  private readonly trades = new Map<string, TradeEvent[]>();

  recordTrade(marketId: string, event: TradeEvent): TradeEvent {
    const list = this.trades.get(marketId) ?? [];
    const recorded: TradeEvent = {
      ...event,
      id: list.length + 1,
      timestamp: event.timestamp ?? new Date().toISOString(),
    };
    list.push(recorded);
    this.trades.set(marketId, list);
    this.emit('trade', { marketId, event: recorded });
    return recorded;
  }

  getTrades(
    marketId: string,
    page = 1,
    limit = 20,
  ): { data: TradeEvent[]; total: number; page: number; limit: number } {
    const list = this.trades.get(marketId) ?? [];
    const safePage = Math.max(1, Math.floor(page) || 1);
    const safeLimit = Math.min(100, Math.max(1, Math.floor(limit) || 20));
    const start = (safePage - 1) * safeLimit;
    return {
      data: list.slice(start, start + safeLimit),
      total: list.length,
      page: safePage,
      limit: safeLimit,
    };
  }
}

export type TradeEventType = 'buy' | 'sell' | 'split' | 'merge' | 'transfer';

export interface TradeEvent {
  id?: number;
  type: TradeEventType;
  marketId: string;
  account?: string;
  amount?: string;
  price?: string;
  txHash?: string;
  ledger?: number;
  timestamp?: string;
}
