import { SourceAccountBusyError, withSourceAccount } from './source-account-lock';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('withSourceAccount', () => {
  it('never overlaps two transactions from the same account, and keeps order', async () => {
    const log: string[] = [];
    const job = (n: number) => async () => {
      log.push(`start${n}`);
      await wait(5);
      log.push(`end${n}`);
      return n;
    };
    const out = await Promise.all([1, 2, 3].map((n) => withSourceAccount('GA', job(n))));
    expect(out).toEqual([1, 2, 3]);
    expect(log).toEqual(['start1', 'end1', 'start2', 'end2', 'start3', 'end3']);
  });

  it('does not make different accounts wait for each other', async () => {
    let finish!: () => void;
    const blocked = withSourceAccount('GA', () => new Promise<void>((r) => (finish = r)));
    await expect(withSourceAccount('GB', async () => 'ok')).resolves.toBe('ok');
    finish();
    await blocked;
  });

  it('a failure releases the lock and reaches only its own caller', async () => {
    const failed = withSourceAccount('GA', async () => {
      throw new Error('boom');
    });
    const next = withSourceAccount('GA', async () => 'fine');
    await expect(failed).rejects.toThrow('boom');
    await expect(next).resolves.toBe('fine');
  });

  it('gives up waiting after maxWaitMs without running fn or letting others jump the holder', async () => {
    let finish!: () => void;
    const holder = withSourceAccount('GA', () => new Promise<void>((r) => (finish = r)));
    const fn = jest.fn();
    await expect(withSourceAccount('GA', fn, { maxWaitMs: 5 })).rejects.toBeInstanceOf(SourceAccountBusyError);
    const third = jest.fn().mockResolvedValue('third');
    const thirdDone = withSourceAccount('GA', third);
    await wait(5);
    expect(fn).not.toHaveBeenCalled();
    expect(third).not.toHaveBeenCalled();
    finish();
    await holder;
    await expect(thirdDone).resolves.toBe('third');
  });

  it('a hung transaction stops blocking the queue after maxHoldMs', async () => {
    void withSourceAccount('GHUNG', () => new Promise(() => undefined), { maxHoldMs: 10 });
    await expect(withSourceAccount('GHUNG', async () => 'moved on')).resolves.toBe('moved on');
  });
});
