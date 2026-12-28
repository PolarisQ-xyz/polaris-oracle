import { ConfigService } from '@nestjs/config';
import { Account, Keypair, contract, rpc } from '@stellar/stellar-sdk';
import { StellarService } from './stellar.service';
import { vaultSpec } from './contracts';
import { TransactionRejectedError } from './sending-server';

const execFile = jest.fn();
jest.mock('node:child_process', () => ({ execFile: (...a: unknown[]) => execFile(...a) }));

const MARKET = 'CAV7CR62HKZ7RY5UEDZ2UOUHT3PSWIE3OPKZ5RFSIQHNDCU4KBXHIEYT';

function makeService(deployerSecretKey?: string) {
  const oracleSecretKey = Keypair.random().secret();
  const values: Record<string, unknown> = {
    oracleSecretKey,
    deployerSecretKey,
    stellarNetwork: 'testnet',
    stellarNetworkPassphrase: 'Test SDF Network ; September 2015',
    stellarRpcUrl: 'http://127.0.0.1:1',
    maxInclusionFeeStroops: 5000,
  };
  const service = new StellarService({ get: (k: string) => values[k] } as unknown as ConfigService);
  return { service, oracleSecretKey };
}

describe('StellarService vault calls', () => {
  it('redeem_from_market matches the vendored vault wasm', () => {
    const inputs = vaultSpec.getFunc('redeem_from_market').inputs().map((i) => i.name().toString());
    expect(inputs).toEqual(['admin', 'market_id']);
  });

  it('redeems as the vault admin and returns the payout', async () => {
    const { service } = makeService();
    const redeem = jest.fn().mockResolvedValue({
      signAndSend: async () => ({ result: new contract.Ok(1_000_000_000n), sendTransactionResponse: { hash: 'H' } }),
    });
    (service as any).vaultClient = () => ({ redeem_from_market: redeem });
    await expect(service.vaultRedeemFromMarket('CVAULT', MARKET)).resolves.toEqual({ txHash: 'H', amountStroops: 1_000_000_000n });
    expect(redeem).toHaveBeenCalledWith({ admin: service.oraclePublicKey, market_id: MARKET });
  });

  it('throws when the contract rejects the redeem', async () => {
    const { service } = makeService();
    (service as any).vaultClient = () => ({
      redeem_from_market: async () => ({ signAndSend: async () => ({ result: new contract.Err({ message: 'Unauthorized' }) }) }),
    });
    await expect(service.vaultRedeemFromMarket('CVAULT', MARKET)).rejects.toThrow('Unauthorized');
  });

  it.each([
    ['ran and failed', async () => ({ sendTransactionResponse: { hash: 'H' }, getTransactionResponse: { status: 'FAILED' } })],
    ['was refused', async () => Promise.reject(new contract.SentTransaction.Errors.SendFailed('txBadSeq'))],
  ])('a settlement that %s is an error, not a success', async (_name, signAndSend) => {
    const { service } = makeService();
    (service as any).marketClient = () => ({ settle_via_reflector: async () => ({ signAndSend }) });
    await expect(service.settleViaReflector(MARKET)).rejects.toBeInstanceOf(TransactionRejectedError);
  });

  it('any other send error stays undecided', async () => {
    const { service } = makeService();
    const lost = new Error('timed out');
    (service as any).marketClient = () => ({ cancel: async () => ({ signAndSend: () => Promise.reject(lost) }) });
    await expect(service.cancel(MARKET)).rejects.toBe(lost);
  });

  it('withdraws to the account that pays for the deploy, reporting the hash before sending', async () => {
    const deployer = Keypair.random();
    const { service } = makeService(deployer.secret());
    const order: string[] = [];
    const withdraw = jest.fn().mockResolvedValue({
      sign: async () => void order.push('sign'),
      signed: { hash: () => Buffer.from('ab', 'hex') },
      send: async () => {
        order.push('send');
        return { result: new contract.Ok(undefined), sendTransactionResponse: { hash: 'ab' } };
      },
    });
    (service as any).vaultClient = () => ({ withdraw });
    await service.vaultWithdraw('CVAULT', 5n, (h) => order.push(`hash:${h}`));
    expect(withdraw).toHaveBeenCalledWith({ admin: service.oraclePublicKey, to: deployer.publicKey(), amount: 5n });
    expect(order).toEqual(['sign', 'hash:ab', 'send']);
  });

  it('classifies the fate of an unconfirmed transaction', async () => {
    const { service } = makeService();
    const S = rpc.Api.GetTransactionStatus;
    const now = Date.now();
    const oldest = (msAgo: number) => Math.floor((now - msAgo) / 1000);
    const ask = (res: object, signedAt: number) => {
      (service.server as any).getTransaction = async () => res;
      return service.transactionOutcome('H', signedAt);
    };
    const HOUR = 3_600_000;
    await expect(ask({ status: S.SUCCESS }, now)).resolves.toBe('success');
    await expect(ask({ status: S.FAILED }, now)).resolves.toBe('failed');
    await expect(ask({ status: S.NOT_FOUND, oldestLedgerCloseTime: oldest(24 * HOUR) }, now - 1000)).resolves.toBe('pending');
    await expect(ask({ status: S.NOT_FOUND, oldestLedgerCloseTime: oldest(24 * HOUR) }, now - HOUR)).resolves.toBe('failed');
    await expect(ask({ status: S.NOT_FOUND, oldestLedgerCloseTime: oldest(HOUR) }, now - 2 * HOUR)).resolves.toBe('unknown');
  });
});

describe('inclusion fee', () => {
  it('is bid on contract calls', async () => {
    const { service } = makeService();
    (service.server as any).getAccount = async () => new Account(service.oraclePublicKey, '1');
    const simulate = jest.fn().mockRejectedValue(new Error('stop here'));
    (service.server as any).simulateTransaction = simulate;
    (service as any).withRpcRetry = (_l: string, _c: string, fn: () => unknown) => fn();
    await expect(service.cancel(MARKET)).rejects.toThrow('stop here');
    expect(simulate.mock.calls[0][0].fee).toBe('5000');
  });

  it('is bid on CLI deploys', async () => {
    const { service } = makeService();
    execFile.mockImplementationOnce((_cmd, _args, _opts, cb) => cb(Object.assign(new Error('x'), { stderr: 'Error(Contract, #3)' })));
    await expect(service.deployMarket({} as never)).rejects.toThrow();
    expect(execFile.mock.calls.at(-1)![2].env).toMatchObject({ STELLAR_INCLUSION_FEE: '5000', PATH: process.env.PATH });
  });
});

describe('StellarService CLI errors', () => {
  it.each([
    ['no output', (secret: string) => Object.assign(new Error(`Command failed: stellar --source ${secret}`), { code: 1, stderr: '' })],
    ['the key echoed in stderr', (secret: string) => Object.assign(new Error('x'), { stderr: `❌ error: Error(Contract, #3) ${secret}` })],
  ])('never carry the signing key (%s)', async (_name, makeErr) => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      const { service, oracleSecretKey } = makeService();
      execFile.mockImplementation((_cmd, _args, _opts, cb) => cb(makeErr(oracleSecretKey)));
      const failure = service.deployMarket({} as never).then(
        () => undefined,
        (e: Error) => e,
      );
      await jest.advanceTimersByTimeAsync(10_000);
      const err = await failure;
      expect(err?.message).toMatch(/^stellar CLI failed/);
      expect(`${err?.message} ${err?.stack}`).not.toContain(oracleSecretKey);
    } finally {
      jest.useRealTimers();
    }
  });
});
