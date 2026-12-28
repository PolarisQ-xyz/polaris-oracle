const DEFAULT_MAX_HOLD_MS = 150_000;

export class SourceAccountBusyError extends Error {
  constructor() {
    super('timed out waiting for the shared source account');
  }
}

interface Waiter {
  /** Who this turn is for; `undefined` is the system itself. */
  group: string | undefined;
  start: () => void;
}

interface Queue {
  waiting: Waiter[];
  /** When each group last got a turn, as a counter. */
  lastTurn: Map<string, number>;
  turns: number;
}

/** An entry exists exactly while some transaction holds the account. */
const queues = new Map<string, Queue>();

/**
 * Serializes transactions per Stellar source account, process-wide.
 *
 * Every transaction this process sends (settle, cancel, vault calls, wallet
 * deploys, sponsored user trades, CLI market deploys) reads the account's
 * current sequence number and then submits with the next one. Two of those
 * overlapping get the same number and one fails with TxBadSeq, and the
 * network accepts only one pending transaction per source account anyway.
 * So each send holds this lock from "read the sequence number" until the
 * transaction is confirmed.
 *
 * That is only about one transaction per ledger, so whose turn is next
 * matters. Callers without a `group` (settlement, vault, deploys) go first.
 * User trades pass a `group`, and groups take turns: someone queueing many
 * trades delays another user by one trade, not by all of them.
 *
 * Module-level state on purpose: `StellarService` and `AuthRelayService`
 * hold separate copies of the same keypair, and must share one queue.
 */
export async function withSourceAccount<T>(
  publicKey: string,
  fn: () => Promise<T>,
  opts: { maxWaitMs?: number; maxHoldMs?: number; group?: string } = {},
): Promise<T> {
  await acquire(publicKey, opts.group, opts.maxWaitMs);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    startNext(publicKey);
  };
  // A hung RPC call must not block every other transaction forever: past
  // this, let the next caller go and accept a possible TxBadSeq.
  const holdTimer = setTimeout(release, opts.maxHoldMs ?? DEFAULT_MAX_HOLD_MS);
  try {
    return await fn();
  } finally {
    clearTimeout(holdTimer);
    release();
  }
}

function acquire(publicKey: string, group: string | undefined, maxWaitMs: number | undefined): Promise<void> {
  const queue = queues.get(publicKey);
  if (!queue) {
    const fresh: Queue = { waiting: [], lastTurn: new Map(), turns: 0 };
    queues.set(publicKey, fresh);
    noteTurn(fresh, group);
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const waiter: Waiter = {
      group,
      start: () => {
        clearTimeout(timer);
        resolve();
      },
    };
    queue.waiting.push(waiter);
    if (maxWaitMs !== undefined) {
      timer = setTimeout(() => {
        queue.waiting.splice(queue.waiting.indexOf(waiter), 1);
        reject(new SourceAccountBusyError());
      }, maxWaitMs);
    }
  });
}

function startNext(publicKey: string): void {
  const queue = queues.get(publicKey)!;
  if (queue.waiting.length === 0) {
    queues.delete(publicKey);
    return;
  }
  const rank = (w: Waiter) => (w.group === undefined ? -1 : (queue.lastTurn.get(w.group) ?? 0));
  let next = 0;
  // Strictly less, so equal ranks stay first come, first served.
  queue.waiting.forEach((w, i) => {
    if (rank(w) < rank(queue.waiting[next])) next = i;
  });
  const [waiter] = queue.waiting.splice(next, 1);
  noteTurn(queue, waiter.group);
  waiter.start();
}

function noteTurn(queue: Queue, group: string | undefined): void {
  if (group !== undefined) queue.lastTurn.set(group, ++queue.turns);
}
