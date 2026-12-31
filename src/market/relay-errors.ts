import { StrKey, type contract, type xdr } from '@stellar/stellar-sdk';

const GENERIC = 'The network rejected this transaction. Your funds have not moved. Please try again.';
const NOT_ENOUGH_XLM = "Your wallet doesn't have enough XLM for this. Add funds or try a smaller amount.";
const BAD_SIGNATURE = 'Your signature could not be verified. Please sign in again and retry.';

/** Keyed by error name, not number: `polaris-market` and `polaris-perpetual` number the same errors differently. */
const BY_NAME: Record<string, string> = {
  MarketNotOpen: 'This market is closed.',
  TradingClosed: 'Trading on this market has ended. It will settle shortly.',
  // The same two under their newer names; markets already deployed keep the old ones.
  MarketSettledOrCancelled: 'This market is closed.',
  MarketExpiredAwaitingSettlement: 'Trading on this market has ended. It will settle shortly.',
  Paused: 'Trading in this market is paused. Your funds have not moved.',
  InvalidAmount: 'Enter an amount greater than zero.',
  InsufficientBalance: "You don't have enough shares for this.",
  SlippageExceeded: 'The price moved before your trade went through. Check the new price and try again.',
  PoolDepthExceeded: "This trade is too large for the market's liquidity. Try a smaller amount.",
  NotFinalized: "This market hasn't settled yet, so there is nothing to redeem.",
  NothingToRedeem: 'You have nothing to redeem in this market.',
};

/** The signed entry was used before: an earlier copy of the same request already ran on-chain. */
export function isUsedNonce(error: string): boolean {
  return /nonce already exists|Error\(Auth, ExistingValue\)/.test(error);
}

/**
 * What to tell the user about a failed simulation. The code in the summary
 * line (`Error(Contract, #10)`) is ambiguous on its own: a failure inside
 * the XLM token contract surfaces with the token's number, and #10 there is
 * "balance too low" while on a market it is "trading closed". The first
 * error event names the contract that actually failed, which settles it.
 */
export function friendlySimulationError(
  failure: { error: string; events?: xdr.DiagnosticEvent[] },
  ctx: { contractId: string; walletAddress: string; spec: contract.Spec },
): string {
  const origin = firstErrorEvent(failure.events ?? []);
  if (origin?.contractId === ctx.walletAddress) return BAD_SIGNATURE;
  if (/balance is not sufficient|balance is not within the allowed range/.test(origin?.detail ?? failure.error)) {
    return NOT_ENOUGH_XLM;
  }
  // With no event to say whose code it is, don't guess.
  if (origin?.contractId !== ctx.contractId || origin.code === undefined) return GENERIC;
  const name = ctx.spec.errorCases().find((c) => c.value() === origin.code)?.name().toString();
  return (name && BY_NAME[name]) || GENERIC;
}

function firstErrorEvent(
  events: xdr.DiagnosticEvent[],
): { contractId: string | undefined; code: number | undefined; detail: string } | undefined {
  for (const e of events) {
    const event = e.event();
    const body = event.body().v0();
    const [kind, error] = body.topics();
    if (kind?.switch().name !== 'scvSymbol' || kind.sym().toString() !== 'error') continue;
    const id = event.contractId();
    const isContractError = error?.switch().name === 'scvError' && error.error().switch().name === 'sceContract';
    return {
      contractId: id ? StrKey.encodeContract(id as unknown as Buffer) : undefined,
      code: isContractError ? error.error().contractCode() : undefined,
      detail: strings(body.data()).join(' '),
    };
  }
  return undefined;
}

function strings(v: xdr.ScVal): string[] {
  if (v.switch().name === 'scvString') return [v.str().toString()];
  if (v.switch().name === 'scvVec') return (v.vec() ?? []).flatMap(strings);
  return [];
}
