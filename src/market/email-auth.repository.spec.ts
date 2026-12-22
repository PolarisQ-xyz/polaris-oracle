import { openDatabase } from './database.provider';
import { EmailAuthRepository } from './email-auth.repository';

describe('EmailAuthRepository', () => {
  it('deleteExpiredCodes removes expired rows and keeps unexpired ones', () => {
    const repo = new EmailAuthRepository(openDatabase(':memory:'));
    repo.saveCode('old@example.com', 'h1', 1_000);
    repo.saveCode('new@example.com', 'h2', 10_000);

    expect(repo.deleteExpiredCodes(5_000)).toBe(1);
    expect(repo.getCode('old@example.com')).toBeUndefined();
    expect(repo.getCode('new@example.com')).toBeDefined();
  });

  it('clears its sweep timer on destroy', () => {
    const clearSpy = jest.spyOn(global, 'clearInterval');
    const repo = new EmailAuthRepository(openDatabase(':memory:'));
    repo.onModuleInit();
    repo.onModuleDestroy();
    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
  });

  describe('email canonicalization', () => {
    it('resolves a pre-canonicalization wallet row via its canonical email', () => {
      const db = openDatabase(':memory:');
      const repo = new EmailAuthRepository(db);

      // Seed a wallet row keyed by the raw, pre-canonicalization email.
      db.prepare(
        'INSERT INTO email_wallets (email, address, encrypted_private_key, created_at) VALUES (?, ?, ?, ?)',
      ).run('jane.doe@gmail.com', '0xabc', 'enc', Date.now());

      const wallet = repo.getWallet('janedoe@gmail.com');
      expect(wallet).toBeDefined();
      expect(wallet?.email).toBe('jane.doe@gmail.com');
      expect(wallet?.address).toBe('0xabc');
    });

    it('resolves a pre-canonicalization wallet row via an alias entry', () => {
      const db = openDatabase(':memory:');
      const repo = new EmailAuthRepository(db);

      db.prepare(
        'INSERT INTO email_wallets (email, address, encrypted_private_key, created_at) VALUES (?, ?, ?, ?)',
      ).run('jane.doe@gmail.com', '0xabc', 'enc', Date.now());
      db.prepare('INSERT INTO email_aliases (alias, canonical) VALUES (?, ?)').run(
        'jane.doe@gmail.com',
        'janedoe@gmail.com',
      );

      const wallet = repo.getWallet('janedoe@gmail.com');
      expect(wallet).toBeDefined();
      expect(wallet?.email).toBe('jane.doe@gmail.com');
      expect(wallet?.address).toBe('0xabc');
    });

    it('saveWallet stores the wallet under the canonical email', () => {
      const repo = new EmailAuthRepository(openDatabase(':memory:'));

      repo.saveWallet('Jane.Doe+promo@Gmail.com', '0xdef', 'enc');

      const wallet = repo.getWallet('janedoe@gmail.com');
      expect(wallet).toBeDefined();
      expect(wallet?.email).toBe('janedoe@gmail.com');
      expect(wallet?.address).toBe('0xdef');
    });

    it('recordKeyExport and countRecentKeyExports are keyed by the canonical email', () => {
      const repo = new EmailAuthRepository(openDatabase(':memory:'));

      repo.recordKeyExport('Jane.Doe+promo@Gmail.com');
      repo.recordKeyExport('janedoe@gmail.com');

      expect(repo.countRecentKeyExports('janedoe@gmail.com')).toBe(2);
      expect(repo.countRecentKeyExports('Jane.Doe+promo@Gmail.com')).toBe(2);
    });
  });
});