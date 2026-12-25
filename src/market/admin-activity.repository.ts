import { Inject, Injectable } from '@nestjs/common';
import Database from 'better-sqlite3';
import { DATABASE } from './database.provider';

export type WalletActionFunction = 'buy' | 'sell' | 'split' | 'merge' | 'redeem' | 'transfer' | 'terminate';
export type WalletActionSource = 'passkey' | 'email' | 'admin';
export type SettlementCheckOutcome = 'ok' | 'skipped' | 'failed';

export interface WalletActionRow {
  id: number;
  contract_id: string;
  wallet_address: string;
  function: WalletActionFunction;
  collateral_amount: string | null;
  fee_bps: number | null;
  tx_hash: string;
  source: WalletActionSource;
  created_at: number;
}

export interface VaultFlowRow {
  id: number;
  vault_contract_id: string;
  amount_stroops: string;
  market_contract_id: string;
  tx_hash: string | null;
  direction: 'out' | 'in';
  status: 'ok' | 'failed';
  error: string | null;
  created_at: number;
}

export interface SettlementCheckRow {
  id: number;
  market_contract_id: string;
  lazer_price_cents: string | null;
  hermes_price_cents: string | null;
  divergence_bps: number | null;
  redstone_price_cents: string | null;
  redstone_divergence_bps: number | null;
  outcome: SettlementCheckOutcome;
  reason: string | null;
  created_at: number;
}

export interface SettlementAttemptRow {
  id: number;
  market_contract_id: string;
  path: string;
  attempt: number;
  outcome: string;
  error: string | null;
  tx_hash: string | null;
  created_at: number;
}

export interface AdminActionRow {
  id: number;
  action: string;
  target_contract_id: string | null;
  params_json: string | null;
  result: string | null;
  ip: string | null;
  created_at: number;
}

/**
 * A read-side cache for the admin dashboard, not a second source of truth
 * — `MarketRepository`, the vault, and the contracts themselves stay
 * authoritative. Forward-looking only: rows are written at the moment an
 * action is confirmed, so nothing before this shipped appears here, and a
 * crash between on-chain confirmation and the write below drops one row
 * with no reconciliation — unlike `reconcileWithChain`'s job elsewhere in
 * this codebase, that's an acceptable loss here since nothing authoritative
 * is at stake, just one dashboard row.
 *
 * Same SQLite file as `MarketRepository`/`EmailAuthRepository` — see
 * `EmailAuthRepository`'s doc comment for why a second `better-sqlite3`
 * connection to the same WAL-mode file is fine.
 */
@Injectable()
export class AdminActivityRepository {
  constructor(@Inject(DATABASE) private readonly db: Database.Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS wallet_actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contract_id TEXT NOT NULL,
        wallet_address TEXT NOT NULL,
        function TEXT NOT NULL,
        collateral_amount TEXT,
        fee_bps INTEGER,
        tx_hash TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_wallet_actions_created_at ON wallet_actions(created_at);
      CREATE INDEX IF NOT EXISTS idx_wallet_actions_wallet_address ON wallet_actions(wallet_address);
      CREATE INDEX IF NOT EXISTS idx_wallet_actions_function ON wallet_actions(function);

      CREATE TABLE IF NOT EXISTS vault_flows (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        vault_contract_id TEXT NOT NULL,
        amount_stroops TEXT NOT NULL,
        market_contract_id TEXT NOT NULL,
        tx_hash TEXT,
        direction TEXT NOT NULL DEFAULT 'out',
        status TEXT NOT NULL DEFAULT 'ok',
        error TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_vault_flows_created_at ON vault_flows(created_at);

      CREATE TABLE IF NOT EXISTS settlement_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        market_contract_id TEXT NOT NULL,
        lazer_price_cents TEXT,
        hermes_price_cents TEXT,
        divergence_bps INTEGER,
        redstone_price_cents TEXT,
        redstone_divergence_bps INTEGER,
        outcome TEXT NOT NULL,
        reason TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_settlement_checks_created_at ON settlement_checks(created_at);
      CREATE TABLE IF NOT EXISTS kv_flags (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  recordWalletAction(action: {
    contractId: string;
    walletAddress: string;
    functionName: WalletActionFunction;
    collateralAmount: string | undefined;
    feeBps: number | undefined;
    txHash: string;
    source: WalletActionSource;
  }): void {
    this.db
      .prepare(
        `INSERT INTO wallet_actions (contract_id, wallet_address, function, collateral_amount, fee_bps, tx_hash, source, created_at)
         VALUES (@contractId, @walletAddress, @functionName, @collateralAmount, @feeBps, @txHash, @source, @createdAt)`,
      )
      .run({
        ...action,
        collateralAmount: action.collateralAmount ?? null,
        feeBps: action.feeBps ?? null,
        createdAt: Date.now(),
      });
  }

  recordVaultFlow(flow: {
    vaultContractId: string;
    amountStroops: string;
    marketContractId: string;
    txHash: string | undefined;
    direction?: 'out' | 'in';
    status?: 'ok' | 'failed';
    error?: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO vault_flows (vault_contract_id, amount_stroops, market_contract_id, tx_hash, direction, status, error, created_at)
         VALUES (@vaultContractId, @amountStroops, @marketContractId, @txHash, @direction, @status, @error, @createdAt)`,
      )
      .run({
        ...flow,
        txHash: flow.txHash ?? null,
        direction: flow.direction ?? 'out',
        status: flow.status ?? 'ok',
        error: flow.error ?? null,
        createdAt: Date.now(),
      });
  }

  /**
   * Failed vault redemptions (direction 'in') — surfaced on `/admin/treasury` so an operator can retry them.
   * Excludes failures that were later resolved by a successful retry for the same market, and returns only the
   * most recent failure per unresolved market.
   */
  getFailedVaultRedemptions(): VaultFlowRow[] {
    return this.db
      .prepare(
        `SELECT f.* FROM vault_flows f
         WHERE f.direction = 'in' AND f.status = 'failed'
           AND NOT EXISTS (
             SELECT 1 FROM vault_flows ok
             WHERE ok.market_contract_id = f.market_contract_id
               AND ok.direction = 'in'
               AND ok.status = 'ok'
               AND ok.created_at > f.created_at
           )
           AND NOT EXISTS (
             SELECT 1 FROM vault_flows newer
             WHERE newer.market_contract_id = f.market_contract_id
               AND newer.direction = 'in'
               AND newer.status = 'failed'
               AND (newer.created_at > f.created_at OR (newer.created_at = f.created_at AND newer.id > f.id))
           )
         ORDER BY f.created_at DESC`,
      )
      .all() as VaultFlowRow[];
  }

  recordSettlementCheck(check: {
    marketContractId: string;
    lazerPriceCents: bigint | undefined;
    hermesPriceCents: bigint | undefined;
    divergenceBps: number | undefined;
    redstonePriceCents?: bigint | undefined;
    redstoneDivergenceBps?: number | undefined;
    outcome: SettlementCheckOutcome;
    reason: string | undefined;
  }): void {
    this.db
      .prepare(
        `INSERT INTO settlement_checks (market_contract_id, lazer_price_cents, hermes_price_cents, divergence_bps, redstone_price_cents, redstone_divergence_bps, outcome, reason, created_at)
         VALUES (@marketContractId, @lazerPriceCents, @hermesPriceCents, @divergenceBps, @redstonePriceCents, @redstoneDivergenceBps, @outcome, @reason, @createdAt)`,
      )
      .run({
        marketContractId: check.marketContractId,
        lazerPriceCents: check.lazerPriceCents?.toString() ?? null,
        hermesPriceCents: check.hermesPriceCents?.toString() ?? null,
        divergenceBps: check.divergenceBps ?? null,
        redstonePriceCents: check.redstonePriceCents?.toString() ?? null,
        redstoneDivergenceBps: check.redstoneDivergenceBps ?? null,
        outcome: check.outcome,
        reason: check.reason ?? null,
        createdAt: Date.now(),
      });
  }

  /** Only `buy`/`sell` actually pay a fee (see `apply_fee` in the market contract) — callers must filter, this isn't done implicitly by the table. */
  getWalletActionsByFunction(functions: WalletActionFunction[]): WalletActionRow[] {
    const placeholders = functions.map(() => '?').join(',');
    return this.db
      .prepare(`SELECT * FROM wallet_actions WHERE function IN (${placeholders}) ORDER BY created_at DESC`)
      .all(...functions) as WalletActionRow[];
  }

  getRecentWalletActions(limit: number): WalletActionRow[] {
    return this.db.prepare(`SELECT * FROM wallet_actions ORDER BY created_at DESC LIMIT ?`).all(limit) as WalletActionRow[];
  }

  getRecentVaultFlows(limit: number): VaultFlowRow[] {
    return this.db.prepare(`SELECT * FROM vault_flows ORDER BY created_at DESC LIMIT ?`).all(limit) as VaultFlowRow[];
  }

  getRecentSettlementChecks(limit: number): SettlementCheckRow[] {
    return this.db
      .prepare(`SELECT * FROM settlement_checks ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as SettlementCheckRow[];
  }

  recordSettlementAttempt(attempt: {
    marketContractId: string;
    path: string;
    attempt: number;
    outcome: string;
    error?: string;
    txHash?: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO settlement_attempts (market_contract_id, path, attempt, outcome, error, tx_hash, created_at)
         VALUES (@marketContractId, @path, @attempt, @outcome, @error, @txHash, @createdAt)`,
      )
      .run({
        ...attempt,
        error: attempt.error ?? null,
        txHash: attempt.txHash ?? null,
        createdAt: Date.now(),
      });
  }

  getRecentSettlementAttempts(limit: number): SettlementAttemptRow[] {
    return this.db
      .prepare(`SELECT * FROM settlement_attempts ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as SettlementAttemptRow[];
  }

  recordAdminAction(action: {
    action: string;
    targetContractId?: string;
    paramsJson?: string;
    result?: string;
    ip?: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO admin_actions (action, target_contract_id, params_json, result, ip, created_at)
         VALUES (@action, @targetContractId, @paramsJson, @result, @ip, @createdAt)`,
      )
      .run({
        action: action.action,
        targetContractId: action.targetContractId ?? null,
        paramsJson: action.paramsJson ?? null,
        result: action.result ?? null,
        ip: action.ip ?? null,
        createdAt: Date.now(),
      });
  }

  getRecentAdminActions(limit: number): AdminActionRow[] {
    return this.db.prepare(`SELECT * FROM admin_actions ORDER BY created_at DESC LIMIT ?`).all(limit) as AdminActionRow[];
  }

  getFlag(key: string): string | null {
    const row = this.db.prepare(`SELECT value FROM kv_flags WHERE key = ?`).get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setFlag(key: string, value: string): void {
    this.db
      .prepare(`INSERT INTO kv_flags (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(key, value);
  }
}
