import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import Database from 'better-sqlite3';
import { DATABASE } from './database.provider';
import { canonicalizeEmail } from './email-auth.service';

const EXPIRED_CODE_SWEEP_MS = 60 * 60 * 1000;

interface EmailCodeRow {
  email: string;
  code_hash: string;
  expires_at: number;
  attempts: number;
  created_at: number;
}

export interface EmailWalletRow {
  email: string;
  address: string;
  public_key_hex: string;
  encrypted_private_key: string;
  created_at: number;
  session_version: number;
}

/**
 * Same SQLite file `MarketRepository` uses (one DB for the whole process,
 * one thing to back up) — `better-sqlite3` supports multiple connections
 * to the same WAL-mode file safely, so a second `Database` handle here is
 * fine rather than needing to thread the market repo's own handle through.
 */
@Injectable()
export class EmailAuthRepository implements OnModuleInit, OnModuleDestroy {
  private sweepTimer?: NodeJS.Timeout;

  constructor(@Inject(DATABASE) private readonly db: Database.Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS email_login_codes (
        email TEXT NOT NULL,
        purpose TEXT NOT NULL DEFAULT 'login',
        code_hash TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (email, purpose)
      );
      CREATE TABLE IF NOT EXISTS email_wallets (
        email TEXT PRIMARY KEY,
        address TEXT NOT NULL UNIQUE,
        public_key_hex TEXT NOT NULL,
        encrypted_private_key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        session_version INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS email_key_exports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_key_exports_email ON email_key_exports(email);
      CREATE TABLE IF NOT EXISTS email_aliases (
        alias TEXT PRIMARY KEY,
        canonical TEXT NOT NULL
      );
    `);
    this.migrateLoginCodesToPurposeKey();
  }

  /**
   * Maps an email to the single canonical key used for every `email_wallets`
   * and `email_key_exports` access. Aliases recorded by the migration (for
   * rows created before canonicalization was introduced) are resolved first,
   * then the result is canonicalized so callers never have to remember to do
   * it themselves.
   */
  resolveEmail(email: string): string {
    const trimmed = email.trim().toLowerCase();
    const alias = this.db
      .prepare('SELECT canonical FROM email_aliases WHERE alias = ?')
      .get(trimmed) as { canonical: string } | undefined;
    return canonicalizeEmail(alias ? alias.canonical : trimmed);
  }

  /**
   * Older databases created `email_login_codes` with `email` as the sole
   * primary key and no `purpose` column. Rebuild the table so codes are keyed
   * by (email, purpose); existing rows become 'login' codes.
   */
  private migrateLoginCodesToPurposeKey(): void {
    const cols = this.db.prepare('PRAGMA table_info(email_login_codes)').all() as { name: string; pk: number }[];
    const hasPurpose = cols.some((c) => c.name === 'purpose');
    const emailOnlyPk = cols.filter((c) => c.pk > 0).length === 1 && cols.some((c) => c.name === 'email' && c.pk > 0);
    if (hasPurpose && !emailOnlyPk) return;
    this.db.exec(`
      ALTER TABLE email_login_codes RENAME TO email_login_codes_old;
      CREATE TABLE email_login_codes (
        email TEXT NOT NULL,
        purpose TEXT NOT NULL DEFAULT 'login',
        code_hash TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (email, purpose)
      );
      INSERT INTO email_login_codes (email, purpose, code_hash, expires_at, attempts, created_at)
        SELECT email, 'login', code_hash, expires_at, attempts, created_at FROM email_login_codes_old;
      DROP TABLE email_login_codes_old;
    `);
  }

  onModuleInit(): void {
    this.sweepTimer = setInterval(() => this.purgeExpiredCodes(), EXPIRED_CODE_SWEEP_MS);
    this.sweepTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  /**
   * Deletes expired, never-verified login codes. Rows that are still serving
   * as a lockout (attempts > 0) are kept even after expiry so the guess
   * counter cannot be reset by waiting out the code's TTL.
   */
  purgeExpiredCodes(now = Date.now()): number {
    const result = this.db
      .prepare('DELETE FROM email_login_codes WHERE expires_at < ? AND attempts = 0')
      .run(now);
    return result.changes;
  }

  /** Alias kept for callers/tests that refer to the sweep by its older name. */
  deleteExpiredCodes(now = Date.now()): number {
    return this.purgeExpiredCodes(now);
  }

  /**
   * Note: `attempts` is preserved on a resend while the previous row is still
   * live, so an attacker cannot refresh their guess budget just by requesting a
   * new code (#118). Once the previous row has expired, the counter resets to 0
   * so a lockout is time-bounded rather than permanent (#290).
   */
  saveCode(email: string, codeHash: string, expiresAt: number, purpose = 'login'): void {
    this.db
      .prepare(
        `INSERT INTO email_login_codes (email, purpose, code_hash, expires_at, attempts, created_at)
         VALUES (@email, @purpose, @codeHash, @expiresAt, 0, @createdAt)
         ON CONFLICT(email, purpose) DO UPDATE SET
           code_hash = excluded.code_hash,
           expires_at = excluded.expires_at,
           attempts = CASE
             WHEN email_login_codes.expires_at < excluded.created_at THEN 0
             ELSE email_login_codes.attempts
           END,
           created_at = excluded.created_at`,
      )
      .run({ email, purpose, codeHash, expiresAt, createdAt: Date.now() });
  }

  getCode(email: string, purpose = 'login'): EmailCodeRow | undefined {
    return this.db.prepare('SELECT * FROM email_login_codes WHERE email = ? AND purpose = ?').get(email, purpose) as
      | EmailCodeRow
      | undefined;
  }

  incrementAttempts(email: string, purpose = 'login'): void {
    this.db
      .prepare('UPDATE email_login_codes SET attempts = attempts + 1 WHERE email = ? AND purpose = ?')
      .run(email, purpose);
  }

  deleteCode(email: string, purpose = 'login'): void {
    this.db.prepare('DELETE FROM email_login_codes WHERE email = ? AND purpose = ?').run(email, purpose);
  }

  /**
   * Deletes the code row and reports whether one was actually removed. Used to
   * consume an OTP only after the wallet exists and the session is issued, so a
   * concurrent double-use loses the race and sees `false`.
   */
  consumeCode(email: string): boolean {
    const result = this.db.prepare('DELETE FROM email_login_codes WHERE email = ?').run(email);
    return result.changes > 0;
  }

  getWallet(email: string): EmailWalletRow | undefined {
    return this.db.prepare('SELECT * FROM email_wallets WHERE email = ?').get(this.resolveEmail(email)) as
      | EmailWalletRow
      | undefined;
  }

  /** Every custodial email wallet this backend has ever created — the admin dashboard's Wallets view combines this with `wallet_actions`' passkey addresses (see AdminActivityRepository), since passkey wallets have no local registry of their own. */
  getAllWallets(): EmailWalletRow[] {
    return this.db.prepare('SELECT * FROM email_wallets ORDER BY created_at DESC').all() as EmailWalletRow[];
  }

  saveWallet(email: string, address: string, publicKeyHex: string, encryptedPrivateKey: string): void {
    this.db
      .prepare(
        `INSERT INTO email_wallets (email, address, public_key_hex, encrypted_private_key, created_at)
         VALUES (@email, @address, @publicKeyHex, @encryptedPrivateKey, @createdAt)`,
      )
      .run({
        email: this.resolveEmail(email),
        address,
        publicKeyHex,
        encryptedPrivateKey,
        createdAt: Date.now(),
      });
  }

  /**
   * Increments the wallet's session version, invalidating every JWT issued
   * before the bump. Returns the new version, or the current version when no
   * wallet row exists for `email`.
   */
  bumpSessionVersion(email: string): number {
    const resolved = this.resolveEmail(email);
    const result = this.db
      .prepare('UPDATE email_wallets SET session_version = session_version + 1 WHERE email = ?')
      .run(resolved);
    if (result.changes === 0) {
      return 0;
    }
    const row = this.db
      .prepare('SELECT session_version FROM email_wallets WHERE email = ?')
      .get(resolved) as { session_version: number } | undefined;
    return row?.session_version ?? 0;
  }

  /** Records an audit entry for each key export. */
  recordKeyExport(email: string): void {
    this.db
      .prepare('INSERT INTO email_key_exports (email, created_at) VALUES (?, ?)')
      .run(this.resolveEmail(email), Date.now());
  }

  /** Returns the number of key exports for `email` in the last hour — callers enforce a rate limit. */
  countRecentKeyExports(email: string, windowMs = 60 * 60 * 1000): number {
    const since = Date.now() - windowMs;
    return (
      this.db
        .prepare('SELECT COUNT(*) as n FROM email_key_exports WHERE email = ? AND created_at >= ?')
        .get(this.resolveEmail(email), since) as { n: number }
    ).n;
  }

  /** Returns the audit rows for `email`'s key exports, newest first — used by tests and admin views to verify export history. */
  getKeyExports(email: string): Array<{ id: number; email: string; created_at: number }> {
    return this.db
      .prepare('SELECT id, email, created_at FROM email_key_exports WHERE email = ? ORDER BY created_at DESC, id DESC')
      .all(email) as Array<{ id: number; email: string; created_at: number }>;
  }
}
