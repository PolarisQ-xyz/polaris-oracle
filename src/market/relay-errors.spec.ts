import { randomBytes } from 'node:crypto';
import { StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { marketSpec, perpetualSpec } from './contracts';
import { friendlySimulationError } from './relay-errors';

const id = () => StrKey.encodeContract(randomBytes(32));
const MARKET = id();
const TOKEN = id();
const WALLET = id();

/** Same shape as real testnet simulation failures (captured 2026-12-27): topics [error, Error(Contract, #n)]. */
function errorEvent(contractId: string, code: number, data: xdr.ScVal): xdr.DiagnosticEvent {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.fromXDR(Buffer.alloc(4)),
      contractId: StrKey.decodeContract(contractId) as never,
      type: xdr.ContractEventType.diagnostic(),
      body: new (xdr.ContractEventBody as any)(
        0,
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol('error'), xdr.ScVal.scvError(xdr.ScError.sceContract(code))],
          data,
        }),
      ),
    }),
  });
}
const escalate = nativeToScVal('escalating Ok(ScErrorType::Contract) frame-exit to Err');
const say = (code: number, events: xdr.DiagnosticEvent[], spec = marketSpec) =>
  friendlySimulationError(
    { error: `HostError: Error(Contract, #${code})`, events },
    { contractId: MARKET, walletAddress: WALLET, spec },
  );

describe('friendlySimulationError', () => {
  it('tells an empty wallet from a closed market, though both say #10', () => {
    const noFunds = [
      errorEvent(TOKEN, 10, xdr.ScVal.scvVec([nativeToScVal('zero balance is not sufficient to spend'), nativeToScVal(1n)])),
      errorEvent(MARKET, 10, nativeToScVal('escalating error to VM trap from failed host function call: call')),
    ];
    expect(say(10, noFunds)).toMatch(/enough XLM/);
    expect(say(10, noFunds, perpetualSpec)).toMatch(/enough XLM/);
    expect(say(10, [errorEvent(MARKET, 10, escalate)])).toMatch(/Trading on this market has ended/);
    expect(say(10, [errorEvent(MARKET, 10, escalate)], perpetualSpec)).toMatch(/too large/);
  });

  it.each([
    [9, marketSpec, /market is closed/],
    [6, perpetualSpec, /market is closed/],
    [13, marketSpec, /price moved/],
    [9, perpetualSpec, /price moved/],
    [12, marketSpec, /enough shares/],
    [22, marketSpec, /nothing to redeem/],
  ])('explains #%i', (code, spec, expected) => {
    expect(say(code, [errorEvent(MARKET, code, escalate)], spec)).toMatch(expected);
  });

  it('blames the signature when the wallet contract itself refused', () => {
    expect(say(5, [errorEvent(WALLET, 5, escalate)])).toMatch(/signature could not be verified/);
  });

  it.each([
    ['no events', 10, []],
    ['an unmapped code', 30, [errorEvent(MARKET, 30, escalate)]],
    ['an unknown code', 999, [errorEvent(MARKET, 999, escalate)]],
    ['an unrelated contract', 9, [errorEvent(TOKEN, 9, escalate)]],
  ])('stays generic, with no host error text, for %s', (_name, code, events) => {
    const msg = say(code, events);
    expect(msg).toMatch(/network rejected/);
    expect(msg).not.toMatch(/HostError|Error\(/);
  });
});
