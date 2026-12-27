const DEFAULT_MAX_HOLD_MS = 150_000;

export class SourceAccountBusyError extends Error {
  constructor() {
    super('timed out waiting for the shared source account');
  }
}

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
 * Module-level state on purpose: `StellarService` and `AuthRelayService`
 * hold separate copies of the same keypair, and must share one queue.
 */
const tails = new Map<string, Promise<void>>();

export async function withSourceAccount<T>(
  publicKey: string,
  fn: () => Promise<T>,
  opts: { maxWaitMs?: number; maxHoldMs?: number } = {},
): Promise<T> {
  const previous = tails.get(publicKey) ?? Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const tail = previous.then(() => held);
  tails.set(publicKey, tail);
  void tail.then(() => {
    if (tails.get(publicKey) === tail) tails.delete(publicKey);
  });

  let waitTimer: NodeJS.Timeout | undefined;
  let holdTimer: NodeJS.Timeout | undefined;
  try {
    if (opts.maxWaitMs === undefined) {
      await previous;
    } else {
      await Promise.race([
        previous,
        new Promise<never>((_, reject) => {
          waitTimer = setTimeout(() => reject(new SourceAccountBusyError()), opts.maxWaitMs);
        }),
      ]);
    }
    // A hung RPC call must not block every other transaction forever: past
    // this, let the next caller go and accept a possible TxBadSeq.
    holdTimer = setTimeout(release, opts.maxHoldMs ?? DEFAULT_MAX_HOLD_MS);
    return await fn();
  } finally {
    clearTimeout(waitTimer);
    clearTimeout(holdTimer);
    release();
  }
}
