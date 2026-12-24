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
  // 4: canonicalize pre-#119 email_wallets rows. Rows whose canonical form is
  // free are rewritten in place; rows whose canonical key is already taken are
  // recorded in email_aliases(alias, canonical) and flagged in
  // email_alias_conflicts so an operator can resolve them (never dropped).
  `
  CREATE TABLE IF NOT EXISTS email_aliases (
    alias TEXT PRIMARY KEY,
    canonical TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS email_alias_conflicts (
    alias TEXT PRIMARY KEY,
    canonical TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TEMP TABLE IF NOT EXISTS _email_wallet_canon AS
  SELECT email AS original,
         CASE
           WHEN instr(email, '@') > 0 THEN
             replace(
               substr(email, 1, instr(email, '@') - 1),
               '+',
               ''
             )
           ELSE email
         END AS local_part,
         CASE
           WHEN instr(email, '@') > 0 THEN substr(email, instr(email, '@') + 1)
           ELSE ''
         END AS domain
  FROM email_wallets;

  DELETE FROM _email_wallet_canon;

  INSERT INTO _email_wallet_canon (original, local_part, domain)
  SELECT email,
         CASE
           WHEN instr(email, '@') > 0 THEN
             CASE
               WHEN instr(substr(email, 1, instr(email, '@') - 1), '+') > 0 THEN
                 substr(substr(email, 1, instr(email, '@') - 1), 1, instr(substr(email, 1, instr(email, '@') - 1), '+') - 1)
               ELSE substr(email, 1, instr(email, '@') - 1)
             END
           ELSE email
         END,
         CASE
           WHEN instr(email, '@') > 0 THEN lower(substr(email, instr(email, '@') + 1))
           ELSE ''
         END
  FROM email_wallets;

  CREATE TEMP TABLE IF NOT EXISTS _email_wallet_canonical AS
  SELECT original,
         CASE
           WHEN domain = 'gmail.com' OR domain = 'googlemail.com' THEN
             replace(lower(local_part), '.', '') || '@' || domain
           ELSE
             lower(local_part) || '@' || domain
         END AS canonical
  FROM _email_wallet_canon;

  DELETE FROM _email_wallet_canonical;

  INSERT INTO _email_wallet_canonical (original, canonical)
  SELECT original,
         CASE
           WHEN domain = 'gmail.com' OR domain = 'googlemail.com' THEN
             replace(lower(local_part), '.', '') || '@' || domain
           ELSE
             lower(local_part) || '@' || domain
         END
  FROM _email_wallet_canon;

  -- Rewrite rows whose canonical key is free.
  UPDATE email_wallets
  SET email = (
    SELECT c.canonical FROM _email_wallet_canonical c
    WHERE c.original = email_wallets.email
  )
  WHERE email IN (
    SELECT c.original FROM _email_wallet_canonical c
    WHERE c.canonical <> c.original
      AND NOT EXISTS (
        SELECT 1 FROM email_wallets w2 WHERE w2.email = c.canonical
      )
  );

  -- Record aliases for rows whose canonical key is already taken.
  INSERT OR IGNORE INTO email_aliases (alias, canonical)
  SELECT c.original, c.canonical
  FROM _email_wallet_canonical c
  WHERE c.canonical <> c.original
    AND EXISTS (
      SELECT 1 FROM email_wallets w2 WHERE w2.email = c.canonical
    );

  INSERT OR IGNORE INTO email_alias_conflicts (alias, canonical, reason)
  SELECT c.original, c.canonical, 'canonical key already exists in email_wallets'
  FROM _email_wallet_canonical c
  WHERE c.canonical <> c.original
    AND EXISTS (
      SELECT 1 FROM email_wallets w2 WHERE w2.email = c.canonical
    );

  DROP TABLE IF EXISTS _email_wallet_canon;
  DROP TABLE IF EXISTS _email_wallet_canonical;
  `,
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