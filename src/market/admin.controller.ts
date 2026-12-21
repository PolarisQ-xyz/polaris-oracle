import { Controller, Get, Logger, Query, Res, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Response } from 'express';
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

function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function toCsv(rows: Array<Record<string, unknown>>): string {
  if (rows.length === 0) return '';
  const headers = Object.keys(rows[0]);
  const lines = [headers.join(',')];
  for (const row of rows) {
    lines.push(headers.map((h) => csvEscape(row[h])).join(','));
  }
  return lines.join('\n');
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
  async overview(@Query('format') format?: string, @Res({ passthrough: true }) res?: Response) {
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
      const rows: Array<Record<string, unknown>> = [
        { metric: 'totalMarkets', value: report.totalMarkets },
        { metric: 'totalPerpetuals', value: report.totalPerpetuals },
        { metric: 'vaultBalanceStroops', value: report.vaultBalanceStroops },
        { metric: 'totalWalletActions', value: report.totalWalletActions },
        { metric: 'factoryPaused', value: report.factoryPaused },
      ];
      for (const [status, count] of Object.entries(report.marketsByStatus)) {
        rows.push({ metric: `marketsByStatus.${status}`, value: count });
      }
      for (const [status, count] of Object.entries(report.perpetualsByStatus)) {
        rows.push({ metric: `perpetualsByStatus.${status}`, value: count });
      }
      for (const [outcome, count] of Object.entries(report.settlementChecksByOutcome)) {
        rows.push({ metric: `settlementChecksByOutcome.${outcome}`, value: count });
      }
      res?.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res?.setHeader('Content-Disposition', 'attachment; filename="admin-overview.csv"');
      return toCsv(rows);
    }

    return report;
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
  @Get('treasury/retry-redeem')
  async retryRedeem(@Query('marketContractId') marketContractId: string) {
    const vaultContract = this.config.get<string>('vaultContract');
    if (!vaultContract) {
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
      return { ok: false as const, error: message };
    }
  }

  /**
   * Passkey-wallet coverage here means "seen since this dashboard shipped,"
   * not exhaustive — there's no registry, on-chain or off, of every passkey
   * wallet ever deployed (see `wallet.controller.ts`'s `deploy` handler,
   * which never persists anything). Email wallets ARE exhaustive, since
   * every one is created through and recorded by this backend.
   */
  @Get('wallets')
  wallets() {
    const passkeyAddresses = this.activity.getDistinctWalletAddresses();
    const emailWallets = this.emailWallets.getAllWallets().map((w) => ({
      // Mask the emai

/* … truncated 4199 chars — edit only what you need near the top … */
