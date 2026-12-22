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
        email TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS email_wallets (
        email TEXT PRIMARY KEY,
        address TEXT NOT NULL UNIQUE,
        public_key_hex TEXT NOT NULL,
        encrypted_private_key TEXT NOT NULL,
        created_at INTEGER NOT NULL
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

  /** Note: `attempts` is deliberately left out of the ON CONFLICT update — a resend must not reset the guess counter, or an attacker could refresh their attempt budget just by requesting a new code. */
  saveCode(email: string, codeHash: string, expiresAt: number): void {
    this.db
      .prepare(
        `INSERT INTO email_login_codes (email, code_hash, expires_at, attempts, created_at)
         VALUES (@email, @codeHash, @expiresAt, 0, @createdAt)
         ON CONFLICT(email) DO UPDATE SET
           code_hash = excluded.code_hash,
           expires_at = excluded.expires_at,
           created_at = excluded.created_at`,
      )
      .run({ email, codeHash, expiresAt, createdAt: Date.now() });
  }

  getCode(email: string): EmailCodeRow | undefined {
    return this.db.prepare('SELECT * FROM email_login_codes WHERE email = ?').get(email) as
      | EmailCodeRow
      | undefined;
  }

  incrementAttempts(email: string): void {
    this.db.prepare('UPDATE email_login_codes SET attempts = attempts + 1 WHERE email = ?').run(email);
  }

  deleteCode(email: string): void {
    this.db.prepare('DELETE FROM email_login_codes WHERE email = ?').run(email);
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
}
