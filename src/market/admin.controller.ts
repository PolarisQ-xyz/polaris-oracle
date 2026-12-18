import { BadRequestException, Body, Controller, Get, Logger, Post, Query, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { StrKey } from '@stellar/stellar-sdk';
import { AdminGuard } from './admin.guard';
import { MarketRepository } from './market.repository';
import { MarketFactoryService } from './market-factory.service';
import { PerpetualRepository } from './perpetual.repository';
import { EmailAuthRepository } from './email-auth.repository';
import { AdminActivityRepository } from './admin-activity.repository';
import { StellarService } from './stellar.service';
import { OracleService } from './oracle.service';

const DEFAULT_LIST_LIMIT = 50;
/** Default low-balance warning threshold: 10 XLM in stroops (issue #163). */
const DEFAULT_ORACLE_MIN_BALANCE_STROOPS = 100_000_000n;

function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  const local = email.slice(0, at);
  const domain = email.slice(at);
  const visible = local.slice(0, 1);
  return `${visible}***${domain}`;
}

/**
 * The admin dashboard's read API — everything here is `AdminGuard`-gated
 * and read-only (the existing market-lifecycle admin actions — create,
 * settle, cancel, run the factory — stay on `MarketController`, which
 * already owns them).
 *
 * A dedicated controller rather than folding this into `MarketController`
 * (already the largest, most mixed one): this is a distinct concern
 * (dashboard aggregation) from market lifecycle management.
 */
@Controller('admin')
@UseGuards(AdminGuard)
export class AdminController {
  private readonly logger = new Logger(AdminController.name);

  constructor(
    private readonly config: ConfigService,
    private readonly markets: MarketRepository,
    private readonly factory: MarketFactoryService,
    private readonly perpetuals: PerpetualRepository,
    private readonly emailWallets: EmailAuthRepository,
    private readonly activity: AdminActivityRepository,
    private readonly stellar: StellarService,
    private readonly oracle: OracleService,
  ) {}

  @Get('overview')
  async overview() {
    const allMarkets = this.markets.getAll();
    const marketsByStatus: Record<string, number> = {};
    for (const m of allMarkets) {
      marketsByStatus[m.status] = (marketsByStatus[m.status] ?? 0) + 1;
    }

    const vaultContract = this.config.get<string>('vaultContract');
    const vaultBalanceStroops = vaultContract ? (await this.stellar.vaultBalance(vaultContract)).toString() : null;

    // Kept separate from `marketsByStatus` rather than merged into one
    // grouping — a perpetual's `WatchedPerpetualStatus` ('watching' |
    // 'terminated') isn't the same status space as a classic market's
    // ('watching' | 'settled' | 'cancelled' |
    // 'pending'), so combining them would either collide 'watching'
    // across two different meanings or need namespacing either way — a
    // separate top-level field is the honest shape, matching this round's
    // "perpetuals get their own section" decision throughout the frontend
    // too.
    const allPerpetuals = this.perpetuals.getAll();
    const perpetualsByStatus: Record<string, number> = {};
    for (const p of allPerpetuals) {
      perpetualsByStatus[p.status] = (perpetualsByStatus[p.status] ?? 0) + 1;
    }

    return {
      totalMarkets: allMarkets.length,
      marketsByStatus,
      totalPerpetuals: allPerpetuals.length,
      perpetualsByStatus,
      vaultBalanceStroops,
      totalWalletActions: this.activity.countWalletActions(),
      settlementChecksByOutcome: this.activity.countSettlementChecksByOutcome(),
      factoryPaused: this.factory.isPaused(),
    };
  }

  /**
   * "Estimated," not a ledger truth — see `wallet.controller.ts`/
   * `email-auth.controller.ts`'s recording sites for why `fee_bps` is
   * captured live at trade time rather than reconstructed here: the fee
   * curve depends on the market's `total_supply` at the moment of the
   * trade, which isn't recoverable after the fact, and a live read still
   * has a small race window against the trade actually landing.
   *
   * Only `buy`/`sell` ever pay a fee — `split`/`merge`/`redeem`/`transfer`
   * never touch the contract's `apply_fee`, so including them here would
   * silently overcount.
   */
  @Get('fee-revenue')
  feeRevenue() {
    const rows = this.activity.getWalletActionsByFunction(['buy', 'sell']);
    let totalStroops = 0n;
    const byMarket = new Map<string, bigint>();
    for (const row of rows) {
      if (row.collateral_amount === null || row.fee_bps === null) continue;
      const fee = (BigInt(row.collateral_amount) * BigInt(row.fee_bps)) / 10_000n;
      totalStroops += fee;
      byMarket.set(row.contract_id, (byMarket.get(row.contract_id) ?? 0n) + fee);
    }
    return {
      totalStroops: totalStroops.toString(),
      byMarket: [...byMarket.entries()].map(([contractId, stroops]) => ({
        contractId,
        stroops: stroops.toString(),
      })),
      // sampleSize counts ALL buy/sell rows, including those whose fee data
      // was null and therefore skipped from the totals above.  This is
      // intentional: the number tells the dashboard "this is how many trades
      // the estimate is drawn from," and knowing a row existed but lacked fee
      // data is itself useful signal (it shows the estimate may be low).
      sampleSize: rows.length,
    };
  }

  /** No deposit history — deposits are operator-initiated directly via the Stellar CLI, never touching this backend. Withdrawals below are only the ones this backend itself made (market-factory seed funding). */
  @Get('treasury')
  async treasury(@Query('limit') limit?: string) {
    const vaultContract = this.config.get<string>('vaultContract');
    if (!vaultContract) {
      return { configured: false as const };
    }
    const [balance, totalDeposited] = await Promise.all([
      this.stellar.vaultBalance(vaultContract),
      this.stellar.vaultTotalDeposited(vaultContract),
    ]);
    return {
      configured: true as const,
      vaultContract,
      balanceStroops: balance.toString(),
      totalDepositedStroops: totalDeposited.toString(),
      recentWithdrawals: this.activity.getRecentVaultFlows(parseLimit(limit)),
      failedRedemptions: this.activity.getFailedVaultRedemptions(),
    };
  }

  /** Manually retries a vault redemption (redeem_from_market) that failed automatically on a market's 'finalized' event. */
  @Post('treasury/retry-redeem')
  async retryRedeem(@Body() body: { marketContractId?: string }) {
    const marketContractId = body?.marketContractId;
    if (!marketContractId || !StrKey.isValidContract(marketContractId)) {
      throw new BadRequestException('marketContractId must be a valid contract StrKey');
    }
    const vaultContract = this.config.get<string>('vaultContract');
    if (!vaultContract) {
      this.activity.recordAdminAction({
        action: 'retry-redeem',
        target: marketContractId,
        outcome: 'error',
        detail: 'VAULT_CONTRACT not configured',
      });
      return { ok: false as const, error: 'VAULT_CONTRACT not configured' };
    }
    try {
      const txHash = await this.stellar.vaultRedeemFromMarket(vaultContract, marketContractId);
      this.activity.recordVaultFlow({
        vaultContractId: vaultContract,
        amountStroops: '0',
        marketContractId,
        txHash,
        direction: 'in',
        status: 'ok',
      });
      this.activity.recordAdminAction({
        action: 'retry-redeem',
        target: marketContractId,
        outcome: 'ok',
        detail: txHash,
      });
      return { ok: true as const, txHash };
    } catch (err) {
      const message = (err as Error).message;
      this.activity.recordVaultFlow({
        vaultContractId: vaultContract,
        amountStroops: '0',
        marketContractId,
        txHash: undefined,
        direction: 'in',
        status: 'failed',
        error: message,
      });
      this.activity.recordAdminAction({
        action: 'retry-redeem',
        target: marketContractId,
        outcome: 'error',
        detail: message,
      });
      return { ok: false as const, error: message };
    }
  }

  /**
   * Network health snapshot for the admin dashboard: which network the
   * backend is pointed at, the oracle hot-wallet's XLM balance (the wallet
   * that funds every oracle submission's fee), and the deployer account's
   * balance. Warns when either is below the configured minimum so a draining
   * hot wallet is visible before submissions start failing.
   */
  @Get('network')
  async network() {
    const network = this.config.get<string>('network') ?? 'testnet';
    const oraclePublicKey = this.config.get<string>('oraclePublicKey');
    const deployerPublicKey = this.config.get<string>('deployerPublicKey');
    const minBalanceStroops = BigInt(
      this.config.get<string>('oracleMinBalanceStroops') ?? DEFAULT_ORACLE_MIN_BALANCE_STROOPS.toString(),
    );

    const oracleBalanceStroops = oraclePublicKey
      ? await this.stellar.accountBalance(oraclePublicKey)
      : null;
    const deployerBalanceStroops = deployerPublicKey
      ? await this.stellar.accountBalance(deployerPublicKey)
      : null;

    if (oraclePublicKey && oracleBalanceStroops !== null && oracleBalanceStroops < minBalanceStroops) {
      this.logger.warn(
        'Oracle hot-wallet XLM balance is below the minimum threshold — oracle submissions may start failing',
        { oraclePublicKey, oracleBalanceStroops: oracleBalanceStroops.toString(), minBalanceStroops: minBalanceStroops.toString() },
      );
    }
    if (deployerPublicKey && deployerBalanceStroops !== null && deployerBalanceStroops < minBalanceStroops) {
      this.logger.warn(
        'Deployer account XLM balance is below the minimum threshold — market creation may start failing',
        { deployerPublicKey, deployerBalanceStroops: deployerBalanceStroops.toString(), minBalanceStroops: minBalanceStroops.toString() },
      );
    }

    return {
      network,
      oraclePublicKey: oraclePublicKey ?? null,
      oracleBalanceStroops: oracleBalanceStroops?.toString() ?? null,
      deployerPublicKey: deployerPublicKey ?? null,
      deployerBalanceStroops: deployerBalanceStroops?.toString() ?? null,
      minBalanceStroops: minBalanceStroops.toString(),
    };
  }
}

function parseLimit(limit?: string): number {
  const parsed = limit ? Number.parseInt(limit, 10) : NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_LIST_LIMIT;
  return Math.min(parsed, 200);
}
