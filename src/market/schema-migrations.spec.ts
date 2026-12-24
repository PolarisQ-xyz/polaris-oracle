import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATIONS, runMigrations } from './schema-migrations';

describe('runMigrations', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'migr-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const steps = ['', 'ALTER TABLE t ADD COLUMN extra TEXT'];

  it('fresh and pre-migration on-disk DBs end at the same version and schema', () => {
    const fresh = new Database(join(dir, 'a.db'));
    fresh.exec('CREATE TABLE t (id INTEGER)');
    const old = new Database(join(dir, 'b.db'));
    old.exec('CREATE TABLE t (id INTEGER)'); // user_version 0, as before migrations existed
    expect(runMigrations(fresh, steps)).toBe(2);
    expect(runMigrations(old, steps)).toBe(2);
    expect(runMigrations(old, steps)).toBe(2); // idempotent
    for (const db of [fresh, old]) {
      expect(db.pragma('user_version', { simple: true })).toBe(2);
      expect((db.pragma('table_info(t)') as { name: string }[]).map((c) => c.name)).toEqual(['id', 'extra']);
    }
  });

  it('a failing step throws and leaves no partial application', () => {
    const db = new Database(join(dir, 'c.db'));
    db.exec('CREATE TABLE t (id INTEGER)');
    expect(() => runMigrations(db, ['', 'ALTER TABLE t ADD COLUMN a TEXT; SELECT * FROM nope'])).toThrow();
    expect(db.pragma('user_version', { simple: true })).toBe(1);
    expect((db.pragma('table_info(t)') as { name: string }[]).map((c) => c.name)).toEqual(['id']);
  });

  it('rewrites pre-canonicalization email_wallets rows and aliases conflicts', () => {
    const db = new Database(join(dir, 'd.db'));
    db.exec(`
      CREATE TABLE email_wallets (email TEXT PRIMARY KEY, address TEXT NOT NULL);
      CREATE TABLE email_aliases (alias TEXT PRIMARY KEY, canonical TEXT NOT NULL);
    `);
    const insert = db.prepare('INSERT INTO email_wallets (email, address) VALUES (?, ?)');
    insert.run('bob.smith@gmail.com', '0xbob');
    insert.run('jane.doe@gmail.com', '0xjaneOld');
    insert.run('janedoe@gmail.com', '0xjaneNew');

    const emailSteps = ['', 'CREATE TABLE email_aliases (alias TEXT PRIMARY KEY, canonical TEXT NOT NULL)'];
    const report = runMigrations(db, emailSteps);

    const rows = db.prepare('SELECT email, address FROM email_wallets ORDER BY email').all() as {
      email: string;
      address: string;
    }[];
    expect(rows).toEqual([
      { email: 'bobsmith@gmail.com', address: '0xbob' },
      { email: 'janedoe@gmail.com', address: '0xjaneNew' },
    ]);

    const aliases = db.prepare('SELECT alias, canonical FROM email_aliases').all() as {
      alias: string;
      canonical: string;
    }[];
    expect(aliases).toEqual([{ alias: 'jane.doe@gmail.com', canonical: 'janedoe@gmail.com' }]);

    // The conflicting row is reported rather than silently dropped.
    expect(report.conflicts).toEqual([
      { alias: 'jane.doe@gmail.com', canonical: 'janedoe@gmail.com', existing: '0xjaneNew', orphaned: '0xjaneOld' },
    ]);
  });

  it('real migrations add session_version to email_wallets with default 0', () => {
    const db = new Database(join(dir, 'd.db'));
    db.exec('CREATE TABLE email_wallets (email TEXT PRIMARY KEY)');
    db.exec("INSERT INTO email_wallets (email) VALUES ('user@example.com')");

    const version = runMigrations(db, MIGRATIONS);
    expect(version).toBe(MIGRATIONS.length);
    const cols = db.pragma('table_info(email_wallets)') as { name: string; dflt_value: string | null; notnull: number }[];
    const sessionVersion = cols.find((c) => c.name === 'session_version');
    expect(sessionVersion).toBeDefined();
    expect(sessionVersion?.notnull).toBe(1);
    expect(String(sessionVersion?.dflt_value)).toBe('0');
    expect(db.prepare('SELECT session_version FROM email_wallets WHERE email = ?').get('user@example.com')).toEqual({
      session_version: 0,
    });

    // Running the real migrations again is a no-op.
    expect(runMigrations(db, MIGRATIONS)).toBe(MIGRATIONS.length);
    expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
  });
});
