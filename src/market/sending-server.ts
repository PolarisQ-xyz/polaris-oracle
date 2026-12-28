import { rpc, type FeeBumpTransaction, type Transaction } from '@stellar/stellar-sdk';

const SEND_ATTEMPTS = 3;
const SEND_RETRY_DELAY_MS = 1000;

/** The transaction certainly changed nothing on-chain: the network refused it, or it ran and failed. */
export class TransactionRejectedError extends Error {}

/**
 * `server` for signing and sending, made to survive dropped connections.
 *
 * The SDK gives up on the first `getTransaction` that errors, which says
 * nothing about the transaction, and the caller would then release the
 * source account while it is still pending. Here a failed poll reads as "not
 * found yet", so the SDK keeps polling. A failed send is repeated with the
 * same signed transaction, which the network runs at most once.
 */
export function sendingServer(server: rpc.Server): rpc.Server {
  const wrapped = Object.create(server) as rpc.Server;
  wrapped.getTransaction = async (hash) => {
    try {
      return await server.getTransaction(hash);
    } catch {
      return { status: rpc.Api.GetTransactionStatus.NOT_FOUND } as rpc.Api.GetMissingTransactionResponse;
    }
  };
  wrapped.sendTransaction = (tx) => sendTransaction(server, tx);
  return wrapped;
}

async function sendTransaction(
  server: rpc.Server,
  tx: Transaction | FeeBumpTransaction,
): Promise<rpc.Api.SendTransactionResponse> {
  let lost: unknown;
  for (let attempt = 1; attempt <= SEND_ATTEMPTS; attempt++) {
    if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, SEND_RETRY_DELAY_MS));
    try {
      const res = await server.sendTransaction(tx);
      if (res.status === 'DUPLICATE') return { ...res, status: 'PENDING' };
      // After a lost answer a refusal can mean the first copy already ran
      // (its sequence number is used), so it must not read as "not sent".
      if (lost && res.status !== 'PENDING') throw lost;
      return res;
    } catch (err) {
      if (err === lost) throw err;
      lost = err;
    }
  }
  throw lost;
}
