import { rpc } from '@stellar/stellar-sdk';

/** Healthy calls take well under a second. Three tries of this still fit in the time the frontend waits for a trade. */
export const RPC_TIMEOUT_MS = 10_000;

/**
 * An RPC client that gives up on a stalled call. The SDK's has no limit, so
 * one connection that never answers would hang the request, and whoever is
 * queued behind it for the source account, for minutes. Timing out turns
 * that into an ordinary error, which every caller already retries.
 */
export function createRpcServer(rpcUrl: string, timeoutMs = RPC_TIMEOUT_MS): rpc.Server {
  const server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://') });
  server.httpClient.defaults.timeout = timeoutMs;
  return server;
}
