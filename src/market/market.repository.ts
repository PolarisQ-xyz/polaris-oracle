import { Inject, Injectable } from '@nestjs/common';
import Database from 'better-sqlite3';
import { randomUUID } from 'crypto';
import { DATABASE } from './database.provider';
import type { MarketRow } from './market-row.types';
import type { WatchedMarket } from './market.types';
import { runMigrations } from './schema-migrations';

export { MARKETS_DB_PATH } from './database.provider';

export interface PriceCheckpointRow {
  id: number;
  contractId: string;
  priceCents: string;
  recordedAt: number;
}

export type TradeEventType = 'buy' | 'sell' | 'split' | 'merge' | 'transfer';

export interface TradeEventRow {
  id: number;
  contractId: string;
  eventType: TradeEventType;
  trader: string | null;
  amount: string | null;
  priceCents: string | null;
  txHash: string | null;
  ledger: number | null;
  payload: string | null;
  recordedAt: number;
}

export type FeatureFlagName = 'hermes_fallback' | 'email_notifications';

export interface FeatureFlag {
  name: FeatureFlagName;
  enabled: boolean;
  updatedAt: number;
}

const DEFAULT_FEATURE_FLAGS: Record<FeatureFlagName, boolean> = {
  hermes_fallback: false,
  email_notifications: false,
};

@Injectable()
export class MarketRepository {
  constructor(@Inject(DATABASE) private readonly db: Database.Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS markets (
        contract_id TEXT PRIMARY KEY,
        strike_price_cents TEXT NOT NULL,
        expiry INTEGER NOT NULL,
        grace_period_secs INTEGER NOT NULL,
        feed_id INTEGER NOT NULL,
        status TEXT NOT NULL,
        last_error TEXT,
        settle_tx_hash TEXT,
        series_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_markets_feed_id ON markets (feed_id, created_at);
      CREATE TABLE IF NOT EXISTS factory_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        feed_id INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        contract_id TEXT,
        error TEXT,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS factory_runs_feed_id ON factory_runs (feed_id, at DESC);
      CREATE TABLE IF NOT EXISTS price_checkpoints (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contract_id TEXT NOT NULL,
        price_cents TEXT NOT NULL,
        recorded_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS price_checkpoints_contract_id ON price_checkpoints (contract_id, recorded_at DESC);
      CREATE TABLE IF NOT EXISTS trade_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contract_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        trader TEXT,
        amount TEXT,
        price_cents TEXT,
        tx_hash TEXT,
        ledger INTEGER,
        payload TEXT,
        recorded_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS trade_events_contract_id ON trade_events (contract_id, recorded_at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS feature_flags (
        name TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    runMigrations(this.db);
    const columns = this.db.prepare(`PRAGMA table_info(markets)`).all() as { name: string }[];
    if (!columns.some((c) => c.name === 'series_id')) {
      this.db.exec(`ALTER TABLE markets ADD COLUMN series_id TEXT`);
    }
  }

  upsert(m: WatchedMarket): void {
    const existing = this.db
      .prepare(`SELECT series_id FROM markets WHERE contract_id = ?`)
      .get(m.contractId) as { series_id: string | null } | undefined;
    const seriesId = m.seriesId ?? existing?.series_id ?? randomUUID();
    this.db
      .prepare(
        `INSERT INTO markets (contract_id, strike_price_cents, expiry, grace_period_secs, feed_id, status, last_error, settle_tx_hash, series_id, created_at, updated_at)
         VALUES (@contractId, @strikePriceCents, @expiry, @gracePeriodSecs, @feedId, @status, @lastError, @settleTxHash, @seriesId, @createdAt, @updatedAt)
         ON CONFLICT(contract_id) DO UPDATE SET
           strike_price_cents = excluded.strike_price_cents,
           expiry = excluded.expiry,
           grace_period_secs = excluded.grace_period_secs,
           feed_id = excluded.feed_id,
           status = excluded.status,
           last_error = excluded.last_error,
           settle_tx_hash = excluded.settle_tx_hash,
           series_id = COALESCE(markets.series_id, excluded.series_id),
           updated_at = excluded.updated_at`,
      )
      .run({
        ...m,
        lastError: m.lastError ?? null,
        settleTxHash: m.settleTxHash ?? null,
        seriesId,
      });
  }

  /**
   * Rebuild tracked-market rows from on-chain state after data loss.
   *
   * Only re-derivable fields (strike price, expiry, grace period, feed id,
   * status) are written. Internal bookkeeping such as `last_error` and
   * `settle_tx_hash` is intentionally left untouched on existing rows and
   * left null on newly inserted rows.
   */
  resyncFromChain(
    entries: {
      contractId: string;
      strikePriceCents: string;
      expiry: number;
      gracePeriodSecs: number;
      feedId: number;
      status: string;
    }[],
  ): { inserted: number; updated: number } {
    const now = Date.now();
    const stmt = this.db.prepare(
      `INSERT INTO markets (contract_id, strike_price_cents, expiry, grace_period_secs, feed_id, status, last_error, settle_tx_hash, series_id, created_at, updated_at)
       VALUES (@contractId, @strikePriceCents, @expiry, @gracePeriodSecs, @feedId, @status, NULL, NULL, @seriesId, @now, @now)
       ON CONFLICT(contract_id) DO UPDATE SET
         strike_price_cents = excluded.strike_price_cents,
         expiry = excluded.expiry,
         grace_period_secs = excluded.grace_period_secs,
         feed_id = excluded.feed_id,
         status = excluded.status,
         updated_at = excluded.updated_at`,
    );
    const existsStmt = this.db.prepare(`SELECT 1 FROM markets WHERE contract_id = ?`);

    let inserted = 0;
    let updated = 0;
    const run = this.db.transaction((rows: typeof entries) => {
      for (const entry of rows) {
        const existed = existsStmt.get(entry.contractId) !== undefined;
        stmt.run({ ...entry, now, seriesId: randomUUID() });
        if (existed) {
          updated += 1;
        } else {
          inserted += 1;
        }
      }
    });
    run(entries);
    return { inserted, updated };
  }

  getAll(): WatchedMarket[] {
    const rows = this.db.prepare(`SELECT * FROM markets ORDER BY created_at DESC`).all() as MarketRow[];
    return rows.map(rowToMarket);
  }

  list(opts: { status?: string[]; limit?: number; before?: string }): WatchedMarket[] {
    const { status, limit = 50, before } = opts;
    const cap = Math.min(limit, 500);
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (status && status.length > 0) {
      conditions.push(`status IN (${status.map(() => '?').join(',')})`);
      params.push(...status);
    }
    if (before) {
      conditions.push(`created_at < ?`);
      params.push(before);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM markets ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, cap) as any[];
    return rows.map(rowToMarket);
  }

  getById(contractId: string): WatchedMarket | undefined {
    const row = this.db
      .prepare(`SELECT * FROM markets WHERE contract_id = ?`)
      .get(contractId) as MarketRow | undefined;
    return row ? rowToMarket(row) : undefined;
  }

  getByFeedId(feedId: number): WatchedMarket[] {
    const rows = this.db
      .prepare(`SELECT * FROM markets WHERE feed_id = ? ORDER BY created_at DESC`)
      .all(feedId) as MarketRow[];
    return rows.map(rowToMarket);
  }

  recordPriceCheckpoint(checkpoint: { contractId: string; priceCents: string; recordedAt?: number }): void {
    this.db
      .prepare(
        `INSERT INTO price_checkpoints (contract_id, price_cents, recorded_at)
         VALUES (@contractId, @priceCents, @recordedAt)`,
      )
      .run({
        contractId: checkpoint.contractId,
        priceCents: checkpoint.priceCents,
        recordedAt: checkpoint.recordedAt ?? Date.now(),
      });
  }

  getPriceCheckpoints(contractId: string, limit = 500): PriceCheckpointRow[] {
    const cap = Math.min(limit, 5000);
    const rows = this.db
      .prepare(
        `SELECT id, contract_id, price_cents, recorded_at
         FROM price_checkpoints
         WHERE contract_id = ?
         ORDER BY recorded_at ASC
         LIMIT ?`,
      )
      .all(contractId, cap) as any[];
    return rows.map((row) => ({
      id: row.id,
      contractId: row.contract_id,
      priceCents: row.price_cents,
      recordedAt: row.recorded_at,
    }));
  }

  recordTradeEvent(event: {
    contractId: string;
    eventType: TradeEventType;
    trader?: string;
    amount?: string;
    priceCents?: string;
    txHash?: string;
    ledger?: number;
    payload?: string;
    recordedAt?: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO trade_events (contract_id, event_type, trader, amount, price_cents, tx_hash, ledger, payload, recorded_at)
         VALUES (@contractId, @eventType, @trader, @amount, @priceCents, @txHash, @ledger, @payload, @recordedAt)`,
      )
      .run({
        contractId: event.contractId,
        eventType: event.eventType,
        trader: event.trader ?? null,
        amount: event.amount ?? null,
        priceCents: event.priceCents ?? null,
        txHash: event.txHash ?? null,
        ledger: event.ledger ?? null,
        payload: event.payload ?? null,
        recordedAt: event.recordedAt ?? Date.now(),
      });
  }

  getTradeEvents(
    contractId: string,
    opts: { limit?: number; before?: number } = {},
  ): TradeEventRow[] {
    const { limit = 50, before } = opts;
    const cap = Math.min(limit, 500);
    const conditions = ['contract_id = ?'];
    const params: unknown[] = [contractId];
    if (before !== undefined) {
      conditions.push('id < ?');
      params.push(before);
    }
    const rows = this.db
      .prepare(
        `SELECT id, contract_id, event_type, trader, amount, price_cents, tx_hash, ledger, payload, recorded_at
         FROM trade_events
         WHERE ${conditions.join(' AND ')}
         ORDER BY recorded_at DESC, id DESC
         LIMIT ?`,
      )
      .all(...params, cap) as any[];
    return rows.map((row) => ({
      id: row.id,
      contractId: row.contract_id,
      eventType: row.event_type,
      trader: row.trader,
      amount: row.amount,
      priceCents: row.price_cents,
      txHash: row.tx_hash,
      ledger: row.ledger,
      payload: row.payload,
      recordedAt: row.recorded_at,
    }));
  }

  recordFactoryRun(run: {
    feedId: number;
    outcome: 'created' | 'skipped' | 'failed';
    contractId?: string;
    error?: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO factory_runs (feed_id, outcome, contract_id, error, at)
         VALUES (@feedId, @outcome, @contractId, @error, @at)`,
      )
      .run({
        feedId: run.feedId,
        outcome: run.outcome,
        contractId: run.contractId ?? null,
        error: run.error ?? null,
        at: Date.now(),
      });
  }

  getRecentFactoryRuns(limit = 100): {
    id: number;
    feedId: number;
    outcome: string;
    contractId: string | null;
    error: string | null;
    at: number;
  }[] {
    return this.db
      .prepare(`SELECT * FROM factory_runs ORDER BY at DESC LIMIT ?`)
      .all(limit) as any[];
  }

  getLastSuccessPerFeed(): { feedId: number; contractId: string; at: number }[] {
    return this.db
      .prepare(
        `SELECT feed_id AS feedId, contract_id AS contractId, MAX(at) AS at
         FROM factory_runs WHERE outcome = 'created' GROUP BY feed_id`,
      )
      .all() as any[];
  }

  isFeatureEnabled(name: FeatureFlagName): boolean {
    const row = this.db
      .prepare(`SELECT enabled FROM feature_flags WHERE name = ?`)
      .get(name) as { enabled: number } | undefined;
    if (!row) {
      return DEFAULT_FEATURE_FLAGS[name] ?? false;
    }
    return row.enabled === 1;
  }

  setFeatureFlag(name: FeatureFlagName, enabled: boolean): FeatureFlag {
    const updatedAt = Date.now();
    this.db
      .prepare(
        `INSERT INTO feature_flags (name, enabled, updated_at)
         VALUES (@name, @enabled, @updatedAt)
         ON CONFLICT(name) DO UPDATE SET
           enabled = excluded.enabled,
           updated_at = excluded.updated_at`,
      )
      .run({ name, enabled: enabled ? 1 : 0, updatedAt });
    return { name, enabled, updatedAt };
  }

  listFeatureFlags(): FeatureFlag[] {
    const rows = this.db
      .prepare(`SELECT name, enabled, updated_at FROM feature_flags`)
      .all() as { name: FeatureFlagName; enabled: number; updated_at: number }[];
    const stored = new Map(rows.map((r) => [r.name, r]));
    return (Object.keys(DEFAULT_FEATURE_FLAGS) as FeatureFlagName[]).map((name) => {
      const row = stored.get(name);
      return {
        name,
        enabled: row ? row.enabled === 1 : DEFAULT_FEATURE_FLAGS[name],
        updatedAt: row ? row.updated_at : 0,
      };
    });
  }

  onModuleDestroy(): void {
    this.db.close();
  }
}

function rowToMarket(row: MarketRow): WatchedMarket {
  return {
    contractId: row.contract_id,
    strikePriceCents: row.strike_price_cents,
    expiry: row.expiry,
    gracePeriodSecs: row.grace_period_secs,
    feedId: row.feed_id,
    status: row.status,
    lastError: row.last_error ?? undefined,
    settleTxHash: row.settle_tx_hash ?? undefined,
    seriesId: row.series_id ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
