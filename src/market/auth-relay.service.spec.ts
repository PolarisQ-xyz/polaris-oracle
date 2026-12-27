import { BadRequestException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { Account, Asset, Contract, Keypair, Networks, SorobanDataBuilder, StrKey, xdr } from '@stellar/stellar-sdk';
import { AuthRelayService } from './auth-relay.service';
import type { MarketRepository } from './market.repository';
import type { PerpetualRepository } from './perpetual.repository';

const randomContractId = () => StrKey.encodeContract(randomBytes(32));
const MARKET_ID = randomContractId();
const PERPETUAL_ID = randomContractId();
// The native XLM Stellar Asset Contract on testnet: the drain target if the
// relay would call `transfer` on any contract a client names.
const NATIVE_XLM_SAC = Asset.native().contractId(Networks.TESTNET);
const WALLET = randomContractId();

// Sanity: none of the fixtures may collide with the drain target.
if ([MARKET_ID, PERPETUAL_ID, WALLET].includes(NATIVE_XLM_SAC)) throw new Error('fixture collision');

const RPC_REACHED = new Error('rpc reached: allowlist check passed');

function makeRelay(opts: { markets?: string[]; perpetuals?: string[] } = {}) {
  const config = {
    get: (key: string) =>
      ({
        oracleSecretKey: Keypair.random().secret(),
        stellarNetworkPassphrase: Networks.TESTNET,
        stellarRpcUrl: 'http://127.0.0.1:1',
      })[key],
  };
  const markets = { getById: (id: string) => (opts.markets ?? []).includes(id) ? { contractId: id } : undefined };
  const perpetuals = {
    getById: (id: string) => (opts.perpetuals ?? []).includes(id) ? { contractId: id } : undefined,
  };
  const relay = new AuthRelayService(
    config as never,
    markets as unknown as MarketRepository,
    perpetuals as unknown as PerpetualRepository,
  );
  // Any RPC use means the allowlist let the call through. Stub the server
  // so that is observable without a network.
  const server = (relay as unknown as { server: Record<string, jest.Mock> }).server;
  const getAccount = jest.fn().mockRejectedValue(RPC_REACHED);
  server.getAccount = getAccount;
  server.sendTransaction = jest.fn().mockRejectedValue(RPC_REACHED);
  return { relay, getAccount };
}

describe('AuthRelayService contract allowlist', () => {
  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('refuses to prepare transfer on the native XLM contract, before touching RPC', async () => {
    const { relay, getAccount } = makeRelay({ markets: [MARKET_ID] });
    await expect(
      relay.prepare(WALLET, NATIVE_XLM_SAC, 'transfer', { to: WALLET, amount: '1000000000' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(getAccount).not.toHaveBeenCalled();
  });

  it('refuses an untracked contract even when the client claims it is a perpetual', async () => {
    const { relay, getAccount } = makeRelay({ perpetuals: [PERPETUAL_ID] });
    await expect(
      relay.prepare(WALLET, NATIVE_XLM_SAC, 'transfer', { to: WALLET, amount: '1' }, 'perpetual'),
    ).rejects.toThrow(/not a market or perpetual tracked/);
    expect(getAccount).not.toHaveBeenCalled();
  });

  it('refuses to submit (and so sponsor fees) for an untracked contract', async () => {
    const { relay } = makeRelay({ markets: [MARKET_ID] });
    await expect(
      relay.submit(NATIVE_XLM_SAC, 'transfer', {}, 'AAAA', 1, {} as never),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('lets a tracked market through to simulation', async () => {
    const { relay, getAccount } = makeRelay({ markets: [MARKET_ID] });
    await expect(relay.prepare(WALLET, MARKET_ID, 'buy', { prediction: 'Yes', collateral_amount: '1000', min_shares_out: '0' }))
      .rejects.toBe(RPC_REACHED);
    expect(getAccount).toHaveBeenCalledTimes(1);
  });

  it('lets a tracked perpetual through even when the client omits contractKind (older frontends)', () => {
    const { relay } = makeRelay({ perpetuals: [PERPETUAL_ID] });
    expect(() => relay.assertSponsorableContract(PERPETUAL_ID)).not.toThrow();
    expect(() => relay.assertSponsorableContract(PERPETUAL_ID, 'perpetual')).not.toThrow();
  });

  it('logs the refusal without secrets', () => {
    const { relay } = makeRelay();
    const warn = jest.spyOn((relay as unknown as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => undefined);
    expect(() => relay.assertSponsorableContract(NATIVE_XLM_SAC)).toThrow(BadRequestException);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(NATIVE_XLM_SAC));
  });

  it('rejects a malformed entryXdr as bad input', async () => {
    const { relay } = makeRelay({ markets: [MARKET_ID] });
    await expect(relay.submit(MARKET_ID, 'redeem', {}, 'AAAA', 1, {} as never)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('shows the user a plain message for a failed simulation and logs the raw one', async () => {
    const { relay } = makeRelay({ markets: [MARKET_ID] });
    const internals = relay as unknown as { server: Record<string, jest.Mock>; logger: { warn: jest.Mock } };
    internals.server.getAccount = jest.fn().mockResolvedValue(new Account(Keypair.random().publicKey(), '1'));
    internals.server.simulateTransaction = jest.fn().mockResolvedValue({ error: 'HostError: Error(Contract, #9)', events: [] });
    const warn = jest.spyOn(internals.logger, 'warn').mockImplementation(() => undefined);
    const err: Error = await relay.prepare(WALLET, MARKET_ID, 'redeem', {}).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).not.toMatch(/HostError|simulation/);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('HostError: Error(Contract, #9)'));
  });

  describe('sending', () => {
    const send = (relay: AuthRelayService) =>
      (relay as unknown as { sponsorAndSend: (...a: unknown[]) => Promise<string> }).sponsorAndSend(
        new Contract(MARKET_ID).call('redeem'), MARKET_ID, 'redeem', WALLET,
      );
    function ready(sendStatus: string) {
      const { relay } = makeRelay({ markets: [MARKET_ID] });
      const internals = relay as unknown as { server: Record<string, jest.Mock>; pollTransaction: jest.Mock; logger: { error: () => void } };
      internals.server.getAccount = jest.fn().mockResolvedValue(new Account(Keypair.random().publicKey(), '1'));
      internals.server.simulateTransaction = jest.fn().mockResolvedValue({
        _parsed: true, transactionData: new SorobanDataBuilder(), minResourceFee: '1', result: { auth: [], retval: xdr.ScVal.scvVoid() }, latestLedger: 1,
      });
      internals.server.sendTransaction = jest.fn().mockResolvedValue({ status: sendStatus, hash: 'HASH' });
      internals.pollTransaction = jest.fn();
      jest.spyOn(internals.logger, 'error').mockImplementation(() => undefined);
      return { relay, poll: internals.pollTransaction };
    }

    it.each(['ERROR', 'TRY_AGAIN_LATER'])('says nothing was sent when the network answers %s', async (status) => {
      const { relay, poll } = ready(status);
      await expect(send(relay)).rejects.toMatchObject({ status: 503, message: expect.stringMatching(/was not sent/) });
      expect(poll).not.toHaveBeenCalled();
    });

    it('does not call an unconfirmed transaction a failure', async () => {
      const { relay, poll } = ready('PENDING');
      poll.mockRejectedValue(new Error('not confirmed'));
      await expect(send(relay)).rejects.toMatchObject({ status: 504, message: expect.stringMatching(/not confirmed yet.*HASH/) });
    });

    it('returns the hash on success and a plain message on an on-chain failure', async () => {
      const { relay, poll } = ready('PENDING');
      poll.mockResolvedValueOnce({ status: 'SUCCESS' }).mockResolvedValueOnce({ status: 'FAILED' });
      await expect(send(relay)).resolves.toBe('HASH');
      await expect(send(relay)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/failed on the network/) });
    });
  });
});
