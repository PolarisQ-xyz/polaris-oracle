import { AsyncLock, getAccountLock } from './account-lock';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Flush pending microtasks so queued `.then` callbacks run.
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('AsyncLock', () => {
  it('serialises callers in FIFO order', async () => {
    const lock = new AsyncLock();
    const order: string[] = [];
    const first = deferred<void>();
    const second = deferred<void>();

    const p1 = lock.run(async () => {
      order.push('start-1');
      await first.promise;
      order.push('end-1');
      return 1;
    });
    const p2 = lock.run(async () => {
      order.push('start-2');
      await second.promise;
      order.push('end-2');
      return 2;
    });
    const p3 = lock.run(async () => {
      order.push('start-3');
      order.push('end-3');
      return 3;
    });

    await flush();
    expect(order).toEqual(['start-1']);

    first.resolve();
    await flush();
    expect(order).toEqual(['start-1', 'end-1', 'start-2']);

    second.resolve();
    await flush();
    expect(order).toEqual(['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);

    await expect(Promise.all([p1, p2, p3])).resolves.toEqual([1, 2, 3]);
  });

  it('does not wedge the queue when a task rejects', async () => {
    const lock = new AsyncLock();
    const gate = deferred<void>();
    const order: string[] = [];

    const failing = lock.run(async () => {
      order.push('failing-start');
      await gate.promise;
      order.push('failing-reject');
      throw new Error('boom');
    });
    const after = lock.run(async () => {
      order.push('after');
      return 'ok';
    });

    await flush();
    expect(order).toEqual(['failing-start']);

    gate.resolve();
    await expect(failing).rejects.toThrow('boom');
    await expect(after).resolves.toBe('ok');
    expect(order).toEqual(['failing-start', 'failing-reject', 'after']);
  });

  it('returns each task its own result or rejection', async () => {
    const lock = new AsyncLock();
    const gate = deferred<void>();

    const p1 = lock.run(async () => {
      await gate.promise;
      return 'first';
    });
    const p2 = lock.run(async () => {
      throw new Error('second-failed');
    });
    const p3 = lock.run(async () => 'third');

    gate.resolve();

    await expect(p1).resolves.toBe('first');
    await expect(p2).rejects.toThrow('second-failed');
    await expect(p3).resolves.toBe('third');
  });
});

describe('getAccountLock', () => {
  it('returns the same instance for the same key', () => {
    const a = getAccountLock('secret-key-a');
    const b = getAccountLock('secret-key-a');
    expect(a).toBe(b);
  });

  it('returns different instances for different keys', () => {
    const a = getAccountLock('secret-key-a');
    const b = getAccountLock('secret-key-b');
    expect(a).not.toBe(b);
  });
});
