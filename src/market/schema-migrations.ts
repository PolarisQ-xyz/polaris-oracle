import type Database from 'better-sqlite3';

/**
 * Ordered schema steps, tracked with `PRAGMA user_version`. Step N brings the
 * schema from version N-1 to N. Never edit or reorder a shipped step — append.
 * Step 1 is the baseline: the tables themselves are still created by each
 * repository's `CREATE TABLE IF NOT EXISTS`, so it only stamps existing DBs.
 */
export const MIGRATIONS: readonly string[] = [
  '', // 1: baseline (current schema)
  // 2: admin audit trail + settlement attempt log
  `
  CREATE TABLE IF NOT EXISTS admin_actions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    target_contract_id TEXT,
    params_json TEXT,
    result TEXT,
    ip TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_admin_actions_created_at ON admin_actions(created_at);

  CREATE TABLE IF NOT EXISTS settlement_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    market_contract_id TEXT NOT NULL,
    path TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    outcome TEXT NOT NULL,
    error TEXT,
    tx_hash TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_settlement_attempts_created_at ON settlement_attempts(created_at);
  `,
  // 3: per-wallet session version, used to revoke all existing sessions
  `ALTER TABLE email_wallets ADD COLUMN session_version INTEGER NOT NULL DEFAULT 0;`,
];

/**
 * Applies pending migrations to `db`. Each step and its version bump run in
 * one transaction, so a failing step rolls back and the error propagates
 * (aborting boot) with no partial application.
 */
export function runMigrations(db: Database.Database, migrations: readonly string[] = MIGRATIONS): number {
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let v = current; v < migrations.length; v++) {
    const sql = migrations[v];
    db.transaction(() => {
      if (sql.trim()) db.exec(sql);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
  return Math.max(current, migrations.length);
}