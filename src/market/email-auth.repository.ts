import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { MARKETS_DB_PATH } from './market.repository';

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

export type PendingKeyRow = Omit<EmailWalletRow, 'address'>;

/**
 * Same SQLite file `MarketRepository` uses (one DB for the whole process,
 * one thing to back up) — `better-sqlite3` supports multiple connections
 * to the same WAL-mode file safely, so a second `Database` handle here is
 * fine rather than needing to thread the market repo's own handle through.
 */
@Injectable()
export class EmailAuthRepository {
  private readonly db: Database.Database;

  constructor(@Inject(MARKETS_DB_PATH) dbPath: string, config: ConfigService) {
    const path = dbPath ?? config.get<string>('marketsDbFile') ?? './data/markets.db';
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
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
      CREATE TABLE IF NOT EXISTS email_wallet_pending_keys (
        email TEXT PRIMARY KEY,
        public_key_hex TEXT NOT NULL,
        encrypted_private_key TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS email_trade_requests (
        email TEXT NOT NULL,
        request_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (email, request_id)
      );
    `);
  }

  saveCode(email: string, codeHash: string, expiresAt: number): void {
    this.db
      .prepare(
        `INSERT INTO email_login_codes (email, code_hash, expires_at, attempts, created_at)
         VALUES (@email, @codeHash, @expiresAt, 0, @createdAt)
         ON CONFLICT(email) DO UPDATE SET
           code_hash = excluded.code_hash,
           expires_at = excluded.expires_at,
           attempts = 0,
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

  /** Undoes `saveCode` for a code that never reached the user, unless a newer one has replaced it. */
  deleteCodeIfHash(email: string, codeHash: string): void {
    this.db.prepare('DELETE FROM email_login_codes WHERE email = ? AND code_hash = ?').run(email, codeHash);
  }

  /** Records a trade request before it runs. False if it was already recorded, even before a restart. */
  claimTradeRequest(email: string, requestId: string): boolean {
    return (
      this.db
        .prepare('INSERT OR IGNORE INTO email_trade_requests (email, request_id, created_at) VALUES (?, ?, ?)')
        .run(email, requestId, Date.now()).changes === 1
    );
  }

  getWallet(email: string): EmailWalletRow | undefined {
    return this.db.prepare('SELECT * FROM email_wallets WHERE email = ?').get(email) as
      | EmailWalletRow
      | undefined;
  }

  /** Every custodial email wallet this backend has ever created — the admin dashboard's Wallets view combines this with `wallet_actions`' passkey addresses (see AdminActivityRepository), since passkey wallets have no local registry of their own. */
  getAllWallets(): EmailWalletRow[] {
    return this.db.prepare('SELECT * FROM email_wallets ORDER BY created_at DESC').all() as EmailWalletRow[];
  }

  /**
   * A key whose wallet isn't confirmed on-chain yet. Saved before the deploy
   * is sent: the deployed address is derived from this key, so losing it to
   * a crash in between would strand the wallet and anything funded into it.
   */
  getPendingKey(email: string): PendingKeyRow | undefined {
    return this.db.prepare('SELECT * FROM email_wallet_pending_keys WHERE email = ?').get(email) as
      | PendingKeyRow
      | undefined;
  }

  savePendingKey(email: string, publicKeyHex: string, encryptedPrivateKey: string): void {
    this.db
      .prepare(
        `INSERT INTO email_wallet_pending_keys (email, public_key_hex, encrypted_private_key, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(email, publicKeyHex, encryptedPrivateKey, Date.now());
  }

  /** Turns the pending key into the email's wallet, atomically. */
  completeWallet(email: string, address: string): void {
    this.db.transaction(() => {
      const res = this.db
        .prepare(
          `INSERT INTO email_wallets (email, address, public_key_hex, encrypted_private_key, created_at)
           SELECT email, ?, public_key_hex, encrypted_private_key, ? FROM email_wallet_pending_keys WHERE email = ?`,
        )
        .run(address, Date.now(), email);
      if (res.changes !== 1) throw new Error('no pending key to complete');
      this.db.prepare('DELETE FROM email_wallet_pending_keys WHERE email = ?').run(email);
    })();
  }
}
