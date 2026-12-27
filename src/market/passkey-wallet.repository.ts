import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { MARKETS_DB_PATH } from './market.repository';

export interface PasskeyWalletRow {
  credential_id: string;
  public_key_hex: string;
  address: string;
  created_at: number;
}

/**
 * Which wallet a passkey belongs to. After registration a browser only
 * ever reveals the credential id, not the public key the address is derived
 * from, so without this a user who clears site data (or picks up a second
 * device their passkey synced to) can sign but can't find their wallet.
 *
 * A lookup aid, not proof of ownership: entries come from an
 * unauthenticated endpoint, so clients must verify a fresh assertion
 * against `public_key_hex` before trusting `address`.
 */
@Injectable()
export class PasskeyWalletRepository implements OnModuleDestroy {
  private readonly db: Database.Database;

  constructor(@Inject(MARKETS_DB_PATH) dbPath: string, config: ConfigService) {
    const path = dbPath ?? config.get<string>('marketsDbFile') ?? './data/markets.db';
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS passkey_wallets (
        credential_id TEXT PRIMARY KEY,
        public_key_hex TEXT NOT NULL,
        address TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  get(credentialId: string): PasskeyWalletRow | undefined {
    return this.db.prepare(`SELECT * FROM passkey_wallets WHERE credential_id = ?`).get(credentialId) as
      | PasskeyWalletRow
      | undefined;
  }

  /** First write wins: returns false, changing nothing, if the credential is already bound to a different key. */
  save(credentialId: string, publicKeyHex: string, address: string): boolean {
    const res = this.db
      .prepare(
        `INSERT INTO passkey_wallets (credential_id, public_key_hex, address, created_at)
         VALUES (@credentialId, @publicKeyHex, @address, @createdAt)
         ON CONFLICT(credential_id) DO UPDATE SET address = excluded.address
           WHERE public_key_hex = excluded.public_key_hex`,
      )
      .run({ credentialId, publicKeyHex, address, createdAt: Date.now() });
    return res.changes > 0;
  }

  onModuleDestroy(): void {
    this.db.close();
  }
}
