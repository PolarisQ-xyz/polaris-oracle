import { AdminController } from './admin.controller';
import type { ConfigService } from '@nestjs/config';
import type { MarketRepository } from './market.repository';
import type { PerpetualRepository } from './perpetual.repository';
import type { EmailAuthRepository } from './email-auth.repository';
import type { AdminActivityRepository } from './admin-activity.repository';
import type { StellarService } from './stellar.service';

/**
 * Tests for oracle/deployer XLM balance inclusion in `GET /admin/network`
 * and low-balance warning logs (issue #163).
 *
 * When the oracle hot-wallet drains, everything fails (trades, settlement,
 * onboarding) with opaque RPC errors.  The dashboard now surfaces both
 * balances and the backend warns once per request when either is below
 * `ORACLE_MIN_BALANCE_STROOPS`.
 */
describe('AdminController.network — XLM balance fields and low-balance warnings (issue #163)', () => {
  function makeController(options: {
    oracleBalance: bigint | null;
    deployerBalance: bigint | null;
    minBalanceStroops?: string;
  }) {
    const config = {
      get: (key: string) => {
        if (key === 'oracleMinBalanceStroops') return options.minBalanceStroops ?? undefined;
        return undefined;
      },
    } as unknown as ConfigService;

    const markets = { getAll: jest.fn().mockReturnValue([]) } as unknown as MarketRepository;
    const perpetuals = { getAll: jest.fn().mockReturnValue([]) } as unknown as PerpetualRepository;
    const emailWallets = { getAllWallets: jest.fn().mockReturnValue([]) } as unknown as EmailAuthRepository;
    const activity = {
      countWalletActions: jest.fn().mockReturnValue(0),
      countSettlementChecksByOutcome: jest.fn().mockReturnValue({}),
      getWalletActionsByFunction: jest.fn().mockReturnValue([]),
      getRecentVaultFlows: jest.fn().mockReturnValue([]),
      getDistinctWalletAddresses: jest.fn().mockReturnValue([]),
      getRecentSettlementChecks: jest.fn().mockReturnValue([]),
    } as unknown as AdminActivityRepository;

    const getAccountXlmBalanceStroopsSpy = jest.fn()
      .mockImplementation((key: string) => {
        if (key === 'GORACLE') return Promise.resolve(options.oracleBalance);
        if (key === 'GDEPLOYER') return Promise.resolve(options.deployerBalance);
        return Promise.resolve(null);
      });

    const stellar = {
      oraclePublicKey: 'GORACLE',
      deployerPublicKey: 'GDEPLOYER',
      getNetworkHealth: jest.fn().mockResolvedValue({
        status: 'healthy',
        latestLedger: 100,
        oldestLedger: 1,
        ledgerRetentionWindow: 100,
      }),
      getAccountXlmBalanceStroops: getAccountXlmBalanceStroopsSpy,
    } as unknown as StellarService;

    const controller = new AdminController(config, markets, perpetuals, emailWallets, activity, stellar);
    // Spy on the logger that NestJS creates per-instance
    const loggerWarnSpy = jest.spyOn(
      (controller as unknown as { logger: { warn: jest.Mock } }).logger,
      'warn',
    ).mockImplementation(() => undefined);

    return { controller, loggerWarnSpy };
  }

  it('includes oracleBalanceStroops and deployerBalanceStroops in the response', async () => {
    const { controller } = makeController({
      oracleBalance: 500_000_000n,
      deployerBalance: 200_000_000n,
    });
    const result = await controller.network();
    expect(result.oracleBalanceStroops).toBe('500000000');
    expect(result.deployerBalanceStroops).toBe('200000000');
    expect(result.oraclePublicKey).toBe('GORACLE');
    expect(result.deployerPublicKey).toBe('GDEPLOYER');
  });

  it('returns null balances when accounts are not found on-chain', async () => {
    const { controller } = makeController({
      oracleBalance: null,
      deployerBalance: null,
    });
    const result = await controller.network();
    expect(result.oracleBalanceStroops).toBeNull();
    expect(result.deployerBalanceStroops).toBeNull();
  });

  it('logs a warning when oracle balance is below the default threshold (100_000_000 stroops = 10 XLM)', async () => {
    const { controller, loggerWarnSpy } = makeController({
      oracleBalance: 50_000_000n, // 5 XLM — below default 10 XLM threshold
      deployerBalance: 500_000_000n,
    });
    await controller.network();
    expect(loggerWarnSpy).toHaveBeenCalledTimes(1);
    const [, message] = loggerWarnSpy.mock.calls[0];
    expect(message).toMatch(/oracle/i);
  });

  it('logs a warning when deployer balance is below threshold', async () => {
    const { controller, loggerWarnSpy } = makeController({
      oracleBalance: 500_000_000n,
      deployerBalance: 10_000_000n, // 1 XLM — below default threshold
    });
    await controller.network();
    expect(loggerWarnSpy).toHaveBeenCalledTimes(1);
    const [, message] = loggerWarnSpy.mock.calls[0];
    expect(message).toMatch(/deployer/i);
  });

  it('logs two warnings when both balances are low', async () => {
    const { controller, loggerWarnSpy } = makeController({
      oracleBalance: 1_000_000n,
      deployerBalance: 2_000_000n,
    });
    await controller.network();
    expect(loggerWarnSpy).toHaveBeenCalledTimes(2);
  });

  it('does not warn when both balances are above threshold', async () => {
    const { controller, loggerWarnSpy } = makeController({
      oracleBalance: 1_000_000_000n,
      deployerBalance: 2_000_000_000n,
    });
    await controller.network();
    expect(loggerWarnSpy).not.toHaveBeenCalled();
  });

  it('respects a custom ORACLE_MIN_BALANCE_STROOPS configuration', async () => {
    const { controller, loggerWarnSpy } = makeController({
      oracleBalance: 500_000_000n, // 50 XLM — above default but below custom
      deployerBalance: 500_000_000n,
      minBalanceStroops: '1000000000', // 100 XLM custom threshold
    });
    await controller.network();
    // Both are 50 XLM, threshold is 100 XLM → both should warn
    expect(loggerWarnSpy).toHaveBeenCalledTimes(2);
  });

  it('does not warn when balance is null (account not yet funded)', async () => {
    const { controller, loggerWarnSpy } = makeController({
      oracleBalance: null,
      deployerBalance: null,
    });
    await controller.network();
    expect(loggerWarnSpy).not.toHaveBeenCalled();
  });

  it('returns CSV with text/csv content type and attachment disposition when format=csv', async () => {
    const { controller } = makeController({
      oracleBalance: 500_000_000n,
      deployerBalance: 200_000_000n,
    });
    const res = {
      setHeader: jest.fn(),
      send: jest.fn(),
    };
    await controller.network('csv', res as never);
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'text/csv');
    expect(res.setHeader).toHaveBeenCalledWith(
      'Content-Disposition',
      expect.stringContaining('attachment'),
    );
    expect(res.send).toHaveBeenCalledTimes(1);
    const csv = res.send.mock.calls[0][0] as string;
    expect(csv).toContain('oracleBalanceStroops');
    expect(csv).toContain('500000000');
    expect(csv).toContain('200000000');
  });

  it('preserves JSON behavior when format is absent or not csv', async () => {
    const { controller } = makeController({
      oracleBalance: 500_000_000n,
      deployerBalance: 200_000_000n,
    });
    const res = {
      setHeader: jest.fn(),
      send: jest.fn(),
    };
    const result = await controller.network(undefined, res as never);
    expect(res.send).not.toHaveBeenCalled();
    expect(result.oracleBalanceStroops).toBe('500000000');
  });
});

/**
 * Tests for the distinction between "account not found" and RPC failures in
 * `StellarService.getAccountXlmBalanceStroops` (issue #283).
 *
 * Previously any failure (timeout, 5xx, DNS) was swallowed and reported as
 * `null`, which the dashboard renders identically to "deployer never funded".
 * Now only a genuine not-found yields `null`; other errors propagate so the
 * operator sees an accurate error instead of a misleading zero-balance state.
 */
describe('StellarService.getAccountXlmBalanceStroops — not-found vs RPC failure (issue #283)', () => {
  // Imported lazily so this spec file stays decoupled from the service's
  // constructor wiring; the service is mocked at the module boundary.
  type StellarServiceModule = typeof import('./stellar.service');

  function makeNotFoundError(): Error {
    const err = new Error('Account not found');
    err.name = 'NotFoundError';
    return err;
  }

  function makeRpcError(status: number): Error {
    const err = new Error(`Request failed with status ${status}`) as Error & { status?: number };
    err.status = status;
    return err;
  }

  function makeServiceWithAccountResponse(getAccount: jest.Mock) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require('./stellar.service') as StellarServiceModule;
    const ServiceCtor = (mod as unknown as { StellarService: new (...args: unknown[]) => {
      getAccountXlmBalanceStroops: (publicKey: string) => Promise<bigint | null>;
    } }).StellarService;

    const config = {
      get: (key: string) => {
        if (key === 'stellarRpcUrl') return 'https://rpc.example.invalid';
        if (key === 'stellarNetworkPassphrase') return 'Test SDF Network ; September 2015';
        return undefined;
      },
    };

    const service = new ServiceCtor(config, { getAccount });
    return service;
  }

  it('returns null when the account is not found on-chain', async () => {
    const getAccount = jest.fn().mockRejectedValue(makeNotFoundError());
    const service = makeServiceWithAccountResponse(getAccount);
    await expect(service.getAccountXlmBalanceStroops('GNOTFOUND')).resolves.toBeNull();
  });

  it('returns null when the RPC responds with a 404', async () => {
    const getAccount = jest.fn().mockRejectedValue(makeRpcError(404));
    const service = makeServiceWithAccountResponse(getAccount);
    await expect(service.getAccountXlmBalanceStroops('GNOTFOUND')).resolves.toBeNull();
  });

  it('propagates network/RPC failures instead of reporting an unfunded account', async () => {
    const getAccount = jest.fn().mockRejectedValue(makeRpcError(503));
    const service = makeServiceWithAccountResponse(getAccount);
    await expect(service.getAccountXlmBalanceStroops('GORACLE')).rejects.toThrow(/503/);
  });

  it('propagates timeouts and DNS failures', async () => {
    const timeout = Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
    const getAccount = jest.fn().mockRejectedValue(timeout);
    const service = makeServiceWithAccountResponse(getAccount);
    await expect(service.getAccountXlmBalanceStroops('GORACLE')).rejects.toThrow(/ETIMEDOUT/);
  });

  it("converts '12345.6789012' to exactly 123456789012n stroops", async () => {
    const getAccount = jest.fn().mockResolvedValue({
      balances: [{ asset_type: 'native', balance: '12345.6789012' }],
    });
    const service = makeServiceWithAccountResponse(getAccount);
    await expect(service.getAccountXlmBalanceStroops('GORACLE')).resolves.toBe(123456789012n);
  });

  it('converts whole-number balances without float rounding', async () => {
    const getAccount = jest.fn().mockResolvedValue({
      balances: [{ asset_type: 'native', balance: '1000000.0000000' }],
    });
    const service = makeServiceWithAccountResponse(getAccount);
    await expect(service.getAccountXlmBalanceStroops('GORACLE')).resolves.toBe(10000000000000n);
  });

  it('pads short fractional parts to 7 digits', async () => {
    const getAccount = jest.fn().mockResolvedValue({
      balances: [{ asset_type: 'native', balance: '1.5' }],
    });
    const service = makeServiceWithAccountResponse(getAccount);
    await expect(service.getAccountXlmBalanceStroops('GORACLE')).resolves.toBe(15000000n);
  });
});
