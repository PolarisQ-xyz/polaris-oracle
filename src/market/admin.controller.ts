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

export function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  const local = email.slice(0, at);
  const domain = email.slice(at);
  const visible = local.slice(0, 1);
  return `${visible}***${domain}`;
}

function csvEscape(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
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
  async overview(@Query('format') format?: string, @Res({ passthrough: true }) res?: any) {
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

    const report = {
      totalMarkets: allMarkets.length,
      marketsByStatus,
      totalPerpetuals: allPerpetuals.length,
      perpetualsByStatus,
      vaultBalanceStroops,
      totalWalletActions: this.activity.countWalletActions(),
      settlementChecksByOutcome: this.activity.countSettlementChecksByOutcome(),
      factoryPaused: this.factory.isPaused(),
    };

    if (format === 'csv') {
      const lines = ['field,value'];
      for (const [key, value] of Object.entries(report)) {
        const cell = value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value ?? '');
        lines.push(`${csvEscape(key)},${csvEscape(cell)}`);
      }
      if (res) {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="overview.csv"');
      }
      return lines.join('\n');
    }

    return report;
  }

  /**
   * Rebuilds tracked `markets`/`perpetuals` rows from live on-chain state
   * (`get_market()`) for a list of known contract IDs — the recovery path
   * for "SQLite file is gone or corrupted but the chain is fine" (issue #51).
   *
   * Only fields independently re-derivable from the contract are restored
   * (admin, collateral, status, pool reserves); internal bookkeeping such
   * as `lastError` is intentionally left untouched.
   */
  @Post('resync')
  async resync(@Query('contractIds') contractIds?: string) {
    const ids = (contractIds ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0);

    if (ids.length === 0) {
      return { ok: false as const, error: 'contractIds query parameter is required' };
    }

    const resynced: string[] = [];
    const failed: { contractId: string; error: string }[] = [];

    for (const contractId of ids) {
      try {
        const onChain = await this.stellar.getMarket(contractId);
        if (!onChain) {
          failed.push({ contractId, error: 'market not found on-chain' });
          continue;
        }
        this.markets.upsertFromChain(contractId, onChain);
        resynced.push(contractId);
      } catch (err) {
        const message = (err as Error).message;
        this.logger.warn(`resync failed for ${contractId}: ${message}`);
        failed.push({ contractId, error: message });
      }
    }

    return { ok: failed.length === 0, resynced, failed };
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
  feeRevenue(@Query('format') format?: string, @Res({ passthrough: true }) res?: any) {
    const rows = this.activity.getWalletActionsByFunction(['buy', 'sell']);
    let totalStroops = 0n;
    const byMarket = new Map<string, bigint>();
    for (const row of rows) {
      if (row.collateral_amount === null || row.fee_bps === null) continue;
      const fee = (BigInt(row.collateral_amount) * BigInt(row.fee_bps)) / 10_000n;
      totalStroops += fee;
      byMarket.set(row.contract_id, (byMarket.get(row.contract_id) ?? 0n) + fee);
    }
    const report = {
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

    if (format === 'csv') {
      const lines = ['contractId,stroops'];
      for (const entry of report.byMarket) {
        lines.push(`${csvEscape(entry.contractId)},${csvEscape(entry.stroops)}`);
      }
      lines.push(`TOTAL,${csvEscape(report.totalStroops)}`);
      if (res) {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="fee-revenue.csv"');
      }
      return lines.join('\n');
    }

    return report;
  }

  /** No deposit history — deposits are operator-initiated directly via the Stellar CLI, never touching this backend. Withdrawals below are only the ones this backend itself made (market-factory seed funding). */
  @Get('treasury')
  async treasury(
    @Query('limit') limit?: string,
    @Query('format') format?: string,
    @Res({ passthrough: true }) res?: any,
  ) {
    const vaultContract = this.config.get<string>('vaultContract');
    if (!vaultContract) {
      const unconfigured = { configured: false as const };
      if (format === 'csv') {
        if (res) {
          res.setHeader('Content-Type', 'text/csv; charset=utf-8');
          res.setHeader('Content-Disposition', 'attachment; filename="treasury.csv"');
        }
        return 'configured\nfalse';
      }
      return unconfigured;
    }
    const [balance, totalDeposited] = await Promise.all([
      this.stellar.vaultBalance(vaultContract),
      this.stellar.vaultTotalDeposited(vaultContract),
    ]);
    const report = {
      configured: true as const,
      vaultContract,
      balanceStroops: balance.toString(),
      totalDepositedStroops: totalDeposited.toString(),
      recentWithdrawals: this.activity.getRecentVaultFlows(parseLimit(limit)),
      failedRedemptions: this.activity.getFailedVaultRedemptions(),
    };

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
      const balanceBefore = await this.stellar.vaultBalance(vaultContract);
      const txHash = await this.stellar.vaultRedeemFromMarket(vaultContract, marketContractId);
      const balanceAfter = await this.stellar.vaultBalance(vaultContract);
      const amountStroops = (balanceAfter - balanceBefore).toString();
      this.activity.recordVaultFlow({
        vaultContractId: vaultContract,
        amountStroops,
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

    return report;
  }

  /**
   * Paginated wallet listing (issue #317). Both lists are bounded by
   * `limit` (capped via `parseLimit`) and accept a `before` created_at
   * cursor so the dashboard can page through without loading every row.
   */
  @Get('network')
  async network() {
    const minBalanceStroops =
      BigInt(this.config.get<string>('oracleMinBalanceStroops') ?? DEFAULT_ORACLE_MIN_BALANCE_STROOPS);

    const [health, oracleBalanceStroops, deployerBalanceStroops] = await Promise.all([
      this.stellar.getNetworkHealth(),
      this.stellar.getAccountXlmBalanceStroops(this.stellar.oraclePublicKey),
      this.stellar.getAccountXlmBalanceStroops(this.stellar.deployerPublicKey),
    ]);

    if (oracleBalanceStroops !== null && oracleBalanceStroops < minBalanceStroops) {
      this.logger.warn(
        'Oracle hot-wallet XLM balance is below the minimum threshold — trades and settlement will fail when it drains',
        { oraclePublicKey: this.stellar.oraclePublicKey, oracleBalanceStroops: oracleBalanceStroops.toString(), minBalanceStroops: minBalanceStroops.toString() },
      );
    }
    if (deployerBalanceStroops !== null && deployerBalanceStroops < minBalanceStroops) {
      this.logger.warn(
        'Deployer hot-wallet XLM balance is below the minimum threshold',
        { deployerPublicKey: this.stellar.deployerPublicKey, deployerBalanceStroops: deployerBalanceStroops.toString(), minBalanceStroops: minBalanceStroops.toString() },
      );
    }

    return {
      distinctAddresses,
      emailWallets: emailWallets.map((w) => ({
        email: maskEmail(w.email),
        address: w.address,
        createdAt: w.created_at,
      })),
      limit: parsedLimit,
      before: cursor ?? null,
    };
  }

  /**
   * Parses a `limit` query param, clamping to `[1, DEFAULT_LIST_LIMIT]`.
   * Non-numeric or missing values fall back to the default.
   */
  private static parseLimit(limit?: string): number {
    const n = Number(limit);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIST_LIMIT;
    return Math.min(Math.floor(n), DEFAULT_LIST_LIMIT);
  }
}
