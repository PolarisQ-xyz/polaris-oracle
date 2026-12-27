import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MarketRepository } from './market.repository';
import { StellarService } from './stellar.service';

const VAULT_CACHE_MS = 60_000;
/** Only the very first check waits for the chain at all, and never longer than a health probe can. */
const FIRST_READ_WAIT_MS = 1_500;
const VAULT_READ_TIMEOUT_MS = 20_000;

export interface HealthReport {
  status: 'ok' | 'degraded';
  openMarkets: number;
  reasons: string[];
}

/**
 * "Can a user trade right now, and will they still be able to after the
 * next market closes?" Public, so reasons carry no balances, addresses or
 * raw errors; the details are in the logs and `GET /admin/treasury`.
 */
@Injectable()
export class HealthService {
  private vault: { reason: string | undefined; checkedAt: number } | undefined;
  private refreshing: Promise<void> | undefined;

  constructor(
    private readonly markets: MarketRepository,
    private readonly stellar: StellarService,
    private readonly config: ConfigService,
  ) {}

  async check(): Promise<HealthReport> {
    const nowSecs = Date.now() / 1000;
    const openMarkets = this.markets.getAll().filter((m) => m.status === 'watching' && m.expiry > nowSecs).length;
    const reasons = [
      openMarkets === 0 ? 'No market is open for trading.' : undefined,
      await this.vaultReason(),
    ].filter((r): r is string => r !== undefined);
    return { status: reasons.length === 0 ? 'ok' : 'degraded', openMarkets, reasons };
  }

  /** Answers from the cache and refreshes it in the background, so a slow RPC node can't make the health check itself fail. */
  private async vaultReason(): Promise<string | undefined> {
    const vaultContract = this.config.get<string>('vaultContract');
    if (!vaultContract) return 'Automatic market creation is not configured.';

    if (!this.vault || Date.now() - this.vault.checkedAt >= VAULT_CACHE_MS) {
      this.refreshing ??= this.refreshVault(vaultContract).finally(() => (this.refreshing = undefined));
      if (!this.vault) await Promise.race([this.refreshing, delay(FIRST_READ_WAIT_MS)]);
    }
    return this.vault ? this.vault.reason : 'The vault that funds new markets has not been checked yet.';
  }

  private async refreshVault(vaultContract: string): Promise<void> {
    let reason: string | undefined;
    try {
      const balance = await Promise.race([
        this.stellar.vaultBalance(vaultContract),
        delay(VAULT_READ_TIMEOUT_MS).then(() => {
          throw new Error('timed out');
        }),
      ]);
      if (balance < BigInt(this.config.get<string>('marketFactoryInitialLiquidityStroops')!)) {
        reason = 'The vault that funds new markets is too low to open the next one.';
      }
    } catch {
      reason = 'The vault that funds new markets could not be checked.';
    }
    this.vault = { reason, checkedAt: Date.now() };
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}
