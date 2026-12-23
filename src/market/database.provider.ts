import { Inject, Injectable, OnModuleDestroy, type Provider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Nest can't inject a bare `string` (or number/boolean) as a provider token
 * — DI tokens need identity, and primitives don't have any of their own, so
 * two `string`-typed bindings would collide. A dedicated Symbol gives the
 * DB path its own identity; tests bind it to `':memory:'`.
 */
export const MARKETS_DB_PATH = Symbol('MARKETS_DB_PATH');

/** DI token for the one shared better-sqlite3 handle every repository uses. */
export const DATABASE = Symbol('DATABASE');

/**
 * Rate-limit tiers for partner/integrator API keys. `default` mirrors the
 * anonymous per-IP limits so callers without a key see unchanged behavior.
 */
export type ApiKeyTier = 'default' | 'partner';

export interface ApiKeyRecord {
  id: string;
  keyHash: string;
  tier: ApiKeyTier;
  createdAt: string;
}

/**
 * The single place a SQLite connection is opened: resolves the path,
 * creates the directory, and applies the pragmas. better-sqlite3 is
 * synchronous, so one connection serves every repository.
 */
export function openDatabase(path: string): Database.Database {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      key_hash TEXT NOT NULL UNIQUE,
      tier TEXT NOT NULL DEFAULT 'default',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  return db;
}

/**
 * Ensures the supporting index for the hot `WHERE feed_id = ? ORDER BY
 * created_at DESC` query exists. Idempotent; safe to run on every boot.
 */
export function ensureMarketIndexes(db: Database.Database): void {
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_markets_feed_id ON markets(feed_id, created_at)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_wallet_actions_function ON wallet_actions(function)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_odds_snapshots_captured_at ON odds_snapshots(captured_at)',
  );
}

/** Closes the shared handle once at shutdown (repositories no longer own it). */
@Injectable()
export class DatabaseCloser implements OnModuleDestroy {
  constructor(@Inject(DATABASE) private readonly db: Database.Database) {}

  onModuleDestroy(): void {
    if (this.db.open) this.db.close();
  }
}

export const databaseProviders: Provider[] = [
  {
    provide: DATABASE,
    useFactory: (dbPath: string | undefined, config: ConfigService) => {
      const db = openDatabase(
        dbPath ?? config.get<string>('marketsDbFile') ?? './data/markets.db',
      );
      ensureMarketIndexes(db);
      return db;
    },
    inject: [MARKETS_DB_PATH, ConfigService],
  },
  DatabaseCloser,
];
