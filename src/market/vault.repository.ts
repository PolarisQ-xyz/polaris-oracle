import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { MARKETS_DB_PATH } from './market.repository';

/** `retry` rows are tried again after `next_attempt_at`; every other outcome is final. */
export type RedemptionOutcome = 'redeemed' | 'nothing_to_redeem' | 'retry';

export interface VaultRedemptionRow {
  vault_contract_id: string;
  market_contract_id: string;
  outcome: RedemptionOutcome;
  amount_stroops: string | null;
  tx_hash: string | null;
  attempts: number;
  next_attempt_at: number | null;
  last_error: string | null;
  updated_at: number;
}

/**
 * Money withdrawn from the vault for a market that doesn't exist yet.
 * `withdrawing`: the withdrawal may or may not have landed (`tx_hash` says
 * which transaction to ask about). `held`: the deployer account has it.
 */
export interface VaultSeedRow {
  feed_id: number;
  status: 'withdrawing' | 'held';
  amount_stroops: string;
  tx_hash: string | null;
  /** Set once a market contract has been deployed for this seed, before `initialize` spends it. */
  market_contract_id: string | null;
  created_at: number;
}

/**
 * What this process has taken out of and put back into the vault. Unlike
 * `AdminActivityRepository`, `vault_seeds` is authoritative: it is the only
 * record that a withdrawal is waiting to be used. Same SQLite file as
 * `MarketRepository`; see `EmailAuthRepository` for why a second connection
 * is fine.
 */
@Injectable()
export class VaultRepository implements OnModuleDestroy {
  private readonly db: Database.Database;

  constructor(@Inject(MARKETS_DB_PATH) dbPath: string, config: ConfigService) {
    const path = dbPath ?? config.get<string>('marketsDbFile') ?? './data/markets.db';
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS vault_redemptions (
        vault_contract_id TEXT NOT NULL,
        market_contract_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        amount_stroops TEXT,
        tx_hash TEXT,
        attempts INTEGER NOT NULL DEFAULT 1,
        next_attempt_at INTEGER,
        last_error TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (vault_contract_id, market_contract_id)
      );
      CREATE TABLE IF NOT EXISTS vault_seeds (
        feed_id INTEGER PRIMARY KEY,
        status TEXT NOT NULL,
        amount_stroops TEXT NOT NULL,
        tx_hash TEXT,
        market_contract_id TEXT,
        created_at INTEGER NOT NULL
      );
    `);
  }

  getRedemption(vaultId: string, marketId: string): VaultRedemptionRow | undefined {
    return this.db
      .prepare(`SELECT * FROM vault_redemptions WHERE vault_contract_id = ? AND market_contract_id = ?`)
      .get(vaultId, marketId) as VaultRedemptionRow | undefined;
  }

  saveRedemption(r: {
    vaultId: string;
    marketId: string;
    outcome: RedemptionOutcome;
    amountStroops?: bigint;
    txHash?: string;
    nextAttemptAt?: number;
    lastError?: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO vault_redemptions (vault_contract_id, market_contract_id, outcome, amount_stroops, tx_hash, next_attempt_at, last_error, updated_at)
         VALUES (@vaultId, @marketId, @outcome, @amountStroops, @txHash, @nextAttemptAt, @lastError, @updatedAt)
         ON CONFLICT(vault_contract_id, market_contract_id) DO UPDATE SET
           outcome = excluded.outcome,
           amount_stroops = excluded.amount_stroops,
           tx_hash = excluded.tx_hash,
           attempts = attempts + 1,
           next_attempt_at = excluded.next_attempt_at,
           last_error = excluded.last_error,
           updated_at = excluded.updated_at`,
      )
      .run({
        vaultId: r.vaultId,
        marketId: r.marketId,
        outcome: r.outcome,
        amountStroops: r.amountStroops?.toString() ?? null,
        txHash: r.txHash ?? null,
        nextAttemptAt: r.nextAttemptAt ?? null,
        lastError: r.lastError ?? null,
        updatedAt: Date.now(),
      });
  }

  listRedemptions(vaultId: string): VaultRedemptionRow[] {
    return this.db
      .prepare(`SELECT * FROM vault_redemptions WHERE vault_contract_id = ? ORDER BY updated_at DESC`)
      .all(vaultId) as VaultRedemptionRow[];
  }

  getSeed(feedId: number): VaultSeedRow | undefined {
    return this.db.prepare(`SELECT * FROM vault_seeds WHERE feed_id = ?`).get(feedId) as VaultSeedRow | undefined;
  }

  listSeeds(): VaultSeedRow[] {
    return this.db.prepare(`SELECT * FROM vault_seeds ORDER BY created_at DESC`).all() as VaultSeedRow[];
  }

  /** Plain INSERT: a second withdrawal while one is outstanding for the feed must fail, not overwrite it. */
  beginSeed(feedId: number, amountStroops: bigint): void {
    this.db
      .prepare(`INSERT INTO vault_seeds (feed_id, status, amount_stroops, created_at) VALUES (?, 'withdrawing', ?, ?)`)
      .run(feedId, amountStroops.toString(), Date.now());
  }

  /** Also restarts `created_at`: from here on it means "signed at", which decides when the transaction can no longer land. */
  setSeedTx(feedId: number, txHash: string): void {
    this.db
      .prepare(`UPDATE vault_seeds SET tx_hash = ?, created_at = ? WHERE feed_id = ?`)
      .run(txHash, Date.now(), feedId);
  }

  markSeedHeld(feedId: number): void {
    this.db.prepare(`UPDATE vault_seeds SET status = 'held' WHERE feed_id = ?`).run(feedId);
  }

  setSeedMarket(feedId: number, marketContractId: string | null): void {
    this.db.prepare(`UPDATE vault_seeds SET market_contract_id = ? WHERE feed_id = ?`).run(marketContractId, feedId);
  }

  deleteSeed(feedId: number): void {
    this.db.prepare(`DELETE FROM vault_seeds WHERE feed_id = ?`).run(feedId);
  }

  onModuleDestroy(): void {
    this.db.close();
  }
}
