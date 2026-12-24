import Database from 'better-sqlite3';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Rotate the custodial email wallet encryption key.
 *
 * Re-encrypts every `email_wallets.encrypted_private_key` row from the old key
 * (identified by kid, or the legacy unprefixed single key) to the new active
 * key, inside a single SQLite transaction. Each row is verified by decrypting
 * the freshly written ciphertext again before the transaction commits.
 *
 * Usage:
 *   tsx scripts/rotate-email-wallet-key.ts --from <kid|legacy> --to <kid> [--dry-run] [--db <path>]
 *
 * Environment:
 *   EMAIL_WALLET_ENC_KEYS   comma-separated `kid=hex` pairs (32-byte hex keys)
 *   EMAIL_WALLET_ENC_KEY    legacy single key (hex), used for unprefixed blobs
 *   EMAIL_WALLET_DB_PATH    path to the SQLite database (default: ./data/app.db)
 */

const IV_LEN = 12;
const TAG_LEN = 16;
const VERSION = 'v1';

interface ParsedArgs {
  from: string;
  to: string;
  dryRun: boolean;
  dbPath: string;
}

function parseArgs(argv: string[]): ParsedArgs {
  let from = '';
  let to = '';
  let dryRun = false;
  let dbPath = process.env.EMAIL_WALLET_DB_PATH || './data/app.db';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--from') {
      from = argv[++i] ?? '';
    } else if (arg === '--to') {
      to = argv[++i] ?? '';
    } else if (arg === '--db') {
      dbPath = argv[++i] ?? dbPath;
    } else if (arg.startsWith('--from=')) {
      from = arg.slice('--from='.length);
    } else if (arg.startsWith('--to=')) {
      to = arg.slice('--to='.length);
    } else if (arg.startsWith('--db=')) {
      dbPath = arg.slice('--db='.length);
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!from) throw new Error('Missing required --from <kid|legacy>');
  if (!to) throw new Error('Missing required --to <kid>');
  if (from === to) throw new Error('--from and --to must differ');

  return { from, to, dryRun, dbPath };
}

function printUsage(): void {
  console.log(
    [
      'Usage: rotate-email-wallet-key.ts --from <kid|legacy> --to <kid> [--dry-run] [--db <path>]',
      '',
      '  --from <kid|legacy>  Key id currently protecting the rows (use "legacy" for unprefixed blobs)',
      '  --to <kid>           Key id to re-encrypt rows under (must exist in EMAIL_WALLET_ENC_KEYS)',
      '  --dry-run            Report what would change without writing',
      '  --db <path>          SQLite database path (default: EMAIL_WALLET_DB_PATH or ./data/app.db)',
    ].join('\n'),
  );
}

function parseKeyHex(hex: string, label: string): Buffer {
  const trimmed = hex.trim();
  if (!/^[0-9a-fA-F]+$/.test(trimmed)) {
    throw new Error(`Key ${label} is not valid hex`);
  }
  const buf = Buffer.from(trimmed, 'hex');
  if (buf.length !== 32) {
    throw new Error(`Key ${label} must be 32 bytes (64 hex chars), got ${buf.length} bytes`);
  }
  return buf;
}

function loadKeys(): { keys: Map<string, Buffer>; legacyKey: Buffer | null } {
  const keys = new Map<string, Buffer>();
  const raw = process.env.EMAIL_WALLET_ENC_KEYS || '';
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) {
      throw new Error(`Invalid EMAIL_WALLET_ENC_KEYS entry (expected kid=hex): ${trimmed}`);
    }
    const kid = trimmed.slice(0, eq).trim();
    const hex = trimmed.slice(eq + 1);
    if (!kid) throw new Error('Empty key id in EMAIL_WALLET_ENC_KEYS');
    if (keys.has(kid)) throw new Error(`Duplicate key id in EMAIL_WALLET_ENC_KEYS: ${kid}`);
    keys.set(kid, parseKeyHex(hex, kid));
  }

  const legacyRaw = process.env.EMAIL_WALLET_ENC_KEY || '';
  const legacyKey = legacyRaw ? parseKeyHex(legacyRaw, 'EMAIL_WALLET_ENC_KEY') : null;

  return { keys, legacyKey };
}

function encryptAtRest(plaintext: string, key: Buffer, kid: string): string {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const blob = Buffer.concat([iv, tag, ciphertext]).toString('base64');
  return `${VERSION}:${kid}:${blob}`;
}

function decryptAtRest(blob: string, keys: Map<string, Buffer>, legacyKey: Buffer | null): string {
  const parts = blob.split(':');
  let key: Buffer | undefined;
  let payload: string;

  if (parts.length === 3 && parts[0] === VERSION) {
    const kid = parts[1];
    payload = parts[2];
    key = keys.get(kid);
    if (!key) throw new Error(`Unknown key id: ${kid}`);
  } else if (parts.length === 1) {
    payload = blob;
    if (!legacyKey) throw new Error('Legacy blob encountered but EMAIL_WALLET_ENC_KEY is not set');
    key = legacyKey;
  } else {
    throw new Error('Unrecognized ciphertext format');
  }

  const raw = Buffer.from(payload, 'base64');
  if (raw.length < IV_LEN + TAG_LEN) throw new Error('Ciphertext too short');
  const iv = raw.subarray(0, IV_LEN);
  const tag = raw.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const ciphertext = raw.subarray(IV_LEN + TAG_LEN);

  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function blobKid(blob: string): string {
  const parts = blob.split(':');
  if (parts.length === 3 && parts[0] === VERSION) return parts[1];
  if (parts.length === 1) return 'legacy';
  return 'unknown';
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const { keys, legacyKey } = loadKeys();

  const newKey = keys.get(args.to);
  if (!newKey) {
    throw new Error(`Target key id "${args.to}" not found in EMAIL_WALLET_ENC_KEYS`);
  }
  if (args.from !== 'legacy' && !keys.has(args.from)) {
    throw new Error(`Source key id "${args.from}" not found in EMAIL_WALLET_ENC_KEYS`);
  }
  if (args.from === 'legacy' && !legacyKey) {
    throw new Error('--from legacy requires EMAIL_WALLET_ENC_KEY to be set');
  }

  const dbPath = resolve(args.dbPath);
  if (!existsSync(dbPath)) {
    throw new Error(`Database not found: ${dbPath}`);
  }

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');

  try {
    const rows = db
      .prepare('SELECT id, encrypted_private_key FROM email_wallets')
      .all() as Array<{ id: number | string; encrypted_private_key: string | null }>;

    let scanned = 0;
    let toRotate = 0;
    let skipped = 0;

    const plan: Array<{ id: number | string; plaintext: string }> = [];

    for (const row of rows) {
      scanned++;
      const blob = row.encrypted_private_key;
      if (!blob) {
        skipped++;
        continue;
      }
      const kid = blobKid(blob);
      if (kid !== args.from) {
        skipped++;
        continue;
      }
      const plaintext = decryptAtRest(blob, keys, legacyKey);
      plan.push({ id: row.id, plaintext });
      toRotate++;
    }

    console.log(
      `[rotate] scanned=${scanned} toRotate=${toRotate} skipped=${skipped} from=${args.from} to=${args.to}`,
    );

    if (args.dryRun) {
      console.log('[rotate] dry-run: no changes written');
      return;
    }

    if (toRotate === 0) {
      console.log('[rotate] nothing to rotate');
      return;
    }

    const update = db.prepare(
      'UPDATE email_wallets SET encrypted_private_key = ? WHERE id = ?',
    );

    const run = db.transaction(() => {
      for (const item of plan) {
        const newBlob = encryptAtRest(item.plaintext, newKey, args.to);
        // Verify before writing: the new blob must decrypt back to the same plaintext.
        const verified = decryptAtRest(newBlob, keys, legacyKey);
        if (verified !== item.plaintext) {
          throw new Error(`Verification failed for row ${item.id}`);
        }
        update.run(newBlob, item.id);
        // Verify what was actually persisted.
        const stored = db
          .prepare('SELECT encrypted_private_key FROM email_wallets WHERE id = ?')
          .get(item.id) as { encrypted_private_key: string } | undefined;
        if (!stored || stored.encrypted_private_key !== newBlob) {
          throw new Error(`Persisted ciphertext mismatch for row ${item.id}`);
        }
        const roundTrip = decryptAtRest(stored.encrypted_private_key, keys, legacyKey);
        if (roundTrip !== item.plaintext) {
          throw new Error(`Post-write verification failed for row ${item.id}`);
        }
      }
    });

    run();
    console.log(`[rotate] rotated ${toRotate} row(s) successfully`);
  } finally {
    db.close();
  }
}

try {
  main();
} catch (err) {
  console.error(`[rotate] error: ${(err as Error).message}`);
  process.exit(1);
}