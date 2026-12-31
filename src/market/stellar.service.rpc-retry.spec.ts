import { ConfigService } from '@nestjs/config';
import { Keypair, contract } from '@stellar/stellar-sdk';
import { StellarService } from './stellar.service';

/**
 * Regression for: `contract.Client` methods (the account-fetch + simulate
 * step every one of them does before signing/sending anything) failed
 * transiently, live, on testnet — `Account not found: G...` for an account
 * that demonstrably existed and had been used seconds before and after.
 * The CLI path (`execStellarCli`, see `stellar.service.cli-retry.spec.ts`)
 * already retried past exactly this class of flakiness; this path never
 * did, until now (`withRpcRetry`).
 */
describe('StellarService RPC retry', () => {
  function makeService() {
    const secret = Keypair.random().secret();
    const config = {
      get: (key: string) =>
        ({
          oracleSecretKey: secret,
          stellarNetworkPassphrase: 'Test SDF Network ; September 2015',
          stellarRpcUrl: 'https://soroban-testnet.stellar.org',
          maxInclusionFeeStroops: 1000,
        })[key],
    } as unknown as ConfigService;
    return new StellarService(config);
  }

  it('retries past a transient failure and succeeds', async () => {
    const service = makeService();
    let calls = 0;
    (service as any).marketClient = () => ({
      get_market: async () => {
        calls++;
        if (calls < 3) throw new Error('Account not found: GTEST');
        return { result: new contract.Ok(sampleMarket) };
      },
    });

    const market = await service.getMarketState('CAV7CR62HKZ7RY5UEDZ2UOUHT3PSWIE3OPKZ5RFSIQHNDCU4KBXHIEYT');

    expect(calls).toBe(3);
    expect(market.status).toBe('Open');
  });

  it('reads without fetching an account, and only writes need one', async () => {
    const service = makeService();
    (service as any).withRpcRetry = (_label: string, _id: string, fn: () => unknown) => fn(); // no waiting between tries
    const server = (service as any).server;
    const getAccount = jest.spyOn(server, 'getAccount').mockRejectedValue(new Error('Account not found: GTEST'));
    const simulate = jest.spyOn(server, 'simulateTransaction').mockRejectedValue(new Error('simulated'));
    const market = 'CAV7CR62HKZ7RY5UEDZ2UOUHT3PSWIE3OPKZ5RFSIQHNDCU4KBXHIEYT';

    await expect(service.getMarketState(market)).rejects.toThrow('simulated');
    await expect(service.getPosition(market, market)).rejects.toThrow('simulated');
    expect(getAccount).not.toHaveBeenCalled();
    expect(simulate).toHaveBeenCalled();

    await expect(service.settleViaReflector(market)).rejects.toThrow('Account not found');
    expect(getAccount).toHaveBeenCalled();
  });

  it('gives up after exhausting attempts and throws the last error', async () => {
    const service = makeService();
    let calls = 0;
    (service as any).marketClient = () => ({
      get_market: async () => {
        calls++;
        throw new Error('Account not found: GTEST');
      },
    });

    await expect(service.getMarketState('CAV7CR62HKZ7RY5UEDZ2UOUHT3PSWIE3OPKZ5RFSIQHNDCU4KBXHIEYT')).rejects.toThrow(
      'Account not found: GTEST',
    );
    expect(calls).toBe(3);
  });

  it('fetches a token spec once for many balance reads, but again after a failed fetch', async () => {
    const service = makeService();
    const token = { balance: async () => ({ result: 5n }) } as unknown as contract.Client;
    const from = jest.spyOn(contract.Client, 'from').mockRejectedValue(new Error('fetch failed'));
    try {
      await expect(service.tokenBalance('CTOKEN', 'CWALLET')).rejects.toThrow('fetch failed');
      expect(from).toHaveBeenCalledTimes(3);

      from.mockResolvedValue(token);
      expect(await Promise.all([service.tokenBalance('CTOKEN', 'CA'), service.tokenBalance('CTOKEN', 'CB')])).toEqual([5n, 5n]);
      expect(await service.tokenBalance('CTOKEN', 'CA')).toBe(5n);
      expect(from).toHaveBeenCalledTimes(4);
    } finally {
      from.mockRestore();
    }
  });

  it('does not retry a genuine contract-level rejection surfaced via .unwrap()', async () => {
    // .unwrap() is called separately, after withRpcRetry's call already
    // resolved successfully — a real Err result must not trigger a retry,
    // since nothing about it is transient (retrying would just waste time
    // before failing identically).
    const service = makeService();
    let calls = 0;
    (service as any).marketClient = () => ({
      get_price: async () => {
        calls++;
        return { result: new contract.Err({ message: 'MarketNotOpen' }) };
      },
    });

    await expect(service.getPrice('CAV7CR62HKZ7RY5UEDZ2UOUHT3PSWIE3OPKZ5RFSIQHNDCU4KBXHIEYT')).rejects.toThrow(
      'MarketNotOpen',
    );
    expect(calls).toBe(1);
  });
});

const sampleMarket = {
  admin: 'GAEMG5TVLEIQYCY3XB4EJT742DIE3FQO53RSESSYJQUZIWZOJQIZATJS',
  collateral: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
  strike_price: 15n,
  expiry: 1786046823n,
  grace_period: 3600n,
  lazer_contract: 'CB6BSWAUVLKDN7PM6USOBHOQI6M5YWQCOJFRVT6FQSXCAPQESLROPKQ2',
  feed_id: 100,
  base_fee_bps: 100,
  min_fee_bps: 20,
  treasury: 'GAEMG5TVLEIQYCY3XB4EJT742DIE3FQO53RSESSYJQUZIWZOJQIZATJS',
  status: { tag: 'Open' as const },
  final_price: 0n,
  pool_yes: 1000000000n,
  pool_no: 1000000000n,
  total_supply: 1000000000n,
  initial_liquidity: 1000000000n,
};
