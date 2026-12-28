import { Injectable, Logger } from '@nestjs/common';
import { AdminActivityRepository, type WalletActionFunction, type WalletActionSource } from './admin-activity.repository';
import { AuthRelayService, UnconfirmedTransactionException, type SubmitResult } from './auth-relay.service';
import type { ContractKind } from './dto/prepare-auth.dto';
import { StellarService } from './stellar.service';
import { feeBearingAmount, type WireArgs } from './wire-args';

export interface TradeCall {
  contractId: string;
  function: string;
  args: WireArgs;
  contractKind?: ContractKind;
}

/**
 * Notes each sponsored trade in `AdminActivityRepository`, which feeds the
 * admin dashboard and `/wallets/activity`. Best-effort: the trade is already
 * decided on-chain, so nothing here may change what the user is told.
 */
@Injectable()
export class TradeRecorder {
  private readonly logger = new Logger(TradeRecorder.name);

  constructor(
    private readonly stellar: StellarService,
    private readonly relay: AuthRelayService,
    private readonly activity: AdminActivityRepository,
  ) {}

  /** Passes `submitted` through, recording the trade when it succeeds, even if that only shows after the caller got a 504. */
  async track<T extends SubmitResult>(call: TradeCall, source: WalletActionSource, submitted: Promise<T>): Promise<T> {
    let result: T;
    try {
      result = await submitted;
    } catch (err) {
      if (err instanceof UnconfirmedTransactionException) void this.recordIfLanded(call, source, err);
      throw err;
    }
    await this.record(call, source, result);
    return result;
  }

  private async recordIfLanded(call: TradeCall, source: WalletActionSource, tx: SubmitResult): Promise<void> {
    if (await this.relay.landedLate(tx.txHash)) await this.record(call, source, tx);
  }

  private async record(call: TradeCall, source: WalletActionSource, { txHash, walletAddress }: SubmitResult): Promise<void> {
    try {
      const feeBps = ['buy', 'sell'].includes(call.function)
        ? await (call.contractKind === 'perpetual'
            ? this.stellar.getPerpetualFee(call.contractId)
            : this.stellar.getFee(call.contractId)
          ).catch(() => undefined) // the row matters more than its fee: `/wallets/activity` is built from it
        : undefined;
      this.activity.recordWalletAction({
        contractId: call.contractId,
        walletAddress,
        functionName: call.function as WalletActionFunction,
        collateralAmount: feeBearingAmount(call.function, call.args),
        feeBps,
        txHash,
        source,
      });
    } catch (err) {
      this.logger.warn(`failed to record admin-activity row for tx ${txHash}: ${(err as Error).message}`);
    }
  }
}
