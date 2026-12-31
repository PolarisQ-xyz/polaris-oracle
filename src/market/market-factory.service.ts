import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MarketRepository } from './market.repository';
import { MarketService } from './market.service';
import { MarketEvents } from './market-events';
import { StellarService } from './stellar.service';
import { VaultService } from './vault.service';
import { AdminActivityRepository } from './admin-activity.repository';
import { fetchHermesPriceCents, priceToStrikeCents } from './pyth-price';
import type { WatchedMarket } from './market.types';

export interface FeedCatalogEntry {
  feedId: number;
  hermesFeedId: string;
  symbol: string;
}

export interface MarketFactoryRunResult {
  created: { symbol: string; contractId: string; strikePriceCents: string }[];
  skipped: string[];
  failed: { symbol: string; error: string }[];
}

/**
 * "No human clicks a button" market creation, wired to the capital-
 * efficiency vault (see `polaris-contracts/README.md`) so a fresh market's
 * seed liquidity comes from shared custody rather than a manual admin
 * transfer per market. Same structural pattern as `MarketService`
 * (`Injectable`, `Logger`, a timer armed in `onModuleInit`) rather than a
 * new scheduling dependency.
 *
 * Trust model is unchanged from the existing `POST /markets/create`: this
 * service acts as the oracle's own admin-authorized identity, the same key
 * that already deploys and settles markets today — not a new permission
 * surface.
 */
@Injectable()
export class MarketFactoryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MarketFactoryService.name);
  private timer: NodeJS.Timeout | undefined;
  // Guards against the periodic sweep and the 'finalized' event both seeing
  // "no open market" for the same feed around the same moment and both
  // starting a create — checked+added synchronously with hasOpenMarket in
  // rollFeed, so there's no await between the check and the reservation.
  private readonly rolling = new Set<number>();

  constructor(
    private readonly repo: MarketRepository,
    private readonly markets: MarketService,
    private readonly stellar: StellarService,
    private readonly config: ConfigService,
    private readonly events: MarketEvents,
    private readonly activity: AdminActivityRepository,
    private readonly vault: VaultService,
  ) {}

  onModuleInit(): void {
    // Relies on MarketService.onModuleInit() never emitting 'finalized'
    // *synchronously* during Nest's provider-init tick — true today, since
    // its fire-and-forget trySettle/tryCancel calls are gated on real I/O
    // (oracle wait, RPC), so they can't resolve before this listener is
    // registered a few lines below in the same synchronous tick.
    this.events.on('finalized', (m: WatchedMarket) => {
      try {
        const entry = this.catalogEntry(m.feedId);
        // The successor first: it only touches the vault backlog if the
        // vault is short, so users aren't left waiting on the full sweep.
        if (entry) void this.rollFeed(entry).then(() => this.vault.sweep());
        else void this.vault.sweep();
      } catch (err) {
        // EventEmitter doesn't catch listener exceptions itself — an
        // unhandled one here would become an unhandled rejection, not a
        // logged, contained failure like everywhere else in this class.
        this.logger.error(`'finalized' handler failed for ${m.contractId}: ${(err as Error).message}`);
      }
    });

    const intervalSecs = this.config.get<number>('marketFactoryIntervalSecs')!;
    this.timer = setInterval(() => void this.run(), intervalSecs * 1000);
    this.timer.unref?.();

    // Boot-time reconciliation pass, distinct from the interval above and
    // from the 'finalized' event: covers the narrow gap neither handles —
    // a crash strictly between a market's terminal persist() completing and
    // its successor being created, where the event that would have
    // triggered it already fired and was lost. (A market that was still
    // open pre-crash and resolves *during* this boot is covered once
    // MarketService re-arms it and the event fires, not by this.)
    void this.run();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * One pass over the catalog. Every entry is independent — a failure on
   * one (bad Hermes lookup, an underfunded vault, a deploy hiccup) is
   * logged and skipped rather than aborting the rest, same "isolate the
   * blast radius per unit of work" shape as `MarketService`'s per-market
   * timers.
   */
  async run(): Promise<MarketFactoryRunResult> {
    const catalog = this.config.get<FeedCatalogEntry[]>('feedCatalog') ?? [];
    const result: MarketFactoryRunResult = { created: [], skipped: [], failed: [] };

    for (const entry of catalog) {
      const outcome = await this.rollFeed(entry);
      if (outcome.status === 'skipped') result.skipped.push(entry.symbol);
      else if (outcome.status === 'failed') result.failed.push({ symbol: entry.symbol, error: outcome.error });
      else result.created.push({ symbol: entry.symbol, contractId: outcome.contractId, strikePriceCents: outcome.strikePriceCents });
    }
    // Not awaited: a first run over a long history takes minutes, and
    // `POST /markets/factory/run` waits on this method. `sweep` never throws.
    void this.vault.sweep();
    return result;
  }

  /**
   * Creates a successor for one catalog entry if (and only if) it doesn't
   * already have an open/pending market and nothing else is already rolling
   * it — the single entry point both the periodic sweep and the
   * 'finalized' event call, so there's exactly one place that can start a
   * creation, not two independently-maintained ones.
   */
  private async rollFeed(
    entry: FeedCatalogEntry,
  ): Promise<
    | { status: 'skipped' }
    | { status: 'failed'; error: string }
    | { status: 'created'; contractId: string; strikePriceCents: string }
  > {
    if (this.hasOpenMarket(entry.feedId) || this.rolling.has(entry.feedId)) {
      return { status: 'skipped' };
    }
    this.rolling.add(entry.feedId);
    try {
      const { contractId, strikePriceCents } = await this.createMarketFor(entry);
      return { status: 'created', contractId, strikePriceCents: strikePriceCents.toString() };
    } catch (err) {
      const message = (err as Error).message;
      this.logger.error(`market factory failed for ${entry.symbol}: ${message}`);
      return { status: 'failed', error: message };
    } finally {
      this.rolling.delete(entry.feedId);
    }
  }

  private catalogEntry(feedId: number): FeedCatalogEntry | undefined {
    const catalog = this.config.get<FeedCatalogEntry[]>('feedCatalog') ?? [];
    return catalog.find((e) => e.feedId === feedId);
  }

  private hasOpenMarket(feedId: number): boolean {
    return this.repo.getByFeedId(feedId).some((m) => m.status === 'watching' || m.status === 'pending');
  }

  private async createMarketFor(entry: FeedCatalogEntry): Promise<{ contractId: string; strikePriceCents: bigint }> {
    const vaultContract = this.config.get<string>('vaultContract');
    const lazerContract = this.config.get<string>('lazerContract');
    const nativeXlmSac = this.config.get<string>('nativeXlmSac');
    const reflectorContract = this.config.get<string>('reflectorContract');
    if (!vaultContract || !lazerContract || !nativeXlmSac || !reflectorContract) {
      throw new Error(
        'VAULT_CONTRACT, LAZER_CONTRACT, NATIVE_XLM_SAC, and REFLECTOR_CONTRACT must be configured for the market factory',
      );
    }

    const adopted = await this.adoptUnfinishedMarket(entry, vaultContract);
    if (adopted) return adopted;

    // Money before deploy: if the vault is short (even after redeeming
    // finalized markets) this throws and nothing is deployed. If a deploy
    // failed earlier, this returns that attempt's unused withdrawal.
    const seed = await this.vault.acquireSeed(
      vaultContract,
      entry.feedId,
      BigInt(this.config.get<string>('marketFactoryInitialLiquidityStroops')!),
    );
    const initialLiquidityStroops = seed.amountStroops;

    // After the money, which can take minutes to redeem: the market must
    // open at the current price and for its full lifetime.
    const strikePriceCents = await this.fetchStrikePriceCents(entry, reflectorContract);
    const now = Math.floor(Date.now() / 1000);
    const expiry = now + this.config.get<number>('marketFactoryExpirySecs')!;
    const gracePeriodSecs = this.config.get<number>('marketFactoryGracePeriodSecs')!;

    const { contractId } = await this.stellar.deployMarket(
      {
        strikePriceCents,
        expiry: BigInt(expiry),
        gracePeriodSecs: BigInt(gracePeriodSecs),
        lazerContract,
        feedId: entry.feedId,
        baseFeeBps: this.config.get<number>('marketFactoryBaseFeeBps')!,
        minFeeBps: this.config.get<number>('marketFactoryMinFeeBps')!,
        // The vault, not this process's own address — its own redeem_from_market
        // is how it later collects the payout back into shared custody. See
        // polaris-contracts/README.md's "The capital-efficiency vault".
        treasury: vaultContract,
        initialLiquidityStroops,
        collateralAsset: nativeXlmSac,
        reflectorContract,
        reflectorAsset: this.config.get<string>('reflectorAsset')!,
        reflectorMaxStalenessSecs: BigInt(this.config.get<string>('reflectorMaxStalenessSecs')!),
        reflectorToleranceBps: this.config.get<number>('reflectorToleranceBps')!,
      },
      (id) => this.vault.setSeedMarket(entry.feedId, id),
    );

    this.markets.watch({
      contractId,
      strikePriceCents: strikePriceCents.toString(),
      expiry,
      gracePeriodSecs,
      feedId: entry.feedId,
    });
    this.spendSeed(vaultContract, entry.feedId, contractId);

    this.logger.log(`factory created market ${contractId} for ${entry.symbol} (strike ${strikePriceCents}c)`);
    return { contractId, strikePriceCents };
  }

  /**
   * An earlier attempt may have deployed and funded a market and then lost
   * track of it (a CLI timeout on a call that landed, a crash before
   * `watch`). Its seed remembers the contract, so check that first: if the
   * market exists, track it; deploying another would spend money twice.
   */
  private async adoptUnfinishedMarket(
    entry: FeedCatalogEntry,
    vaultContract: string,
  ): Promise<{ contractId: string; strikePriceCents: bigint } | undefined> {
    const contractId = this.vault.getSeed(entry.feedId)?.market_contract_id;
    if (!contractId) return undefined;

    if (this.repo.getById(contractId)) {
      this.spendSeed(vaultContract, entry.feedId, contractId); // crashed between `watch` and `spendSeed`
      return undefined;
    }
    if (!(await this.stellar.isMarketInitialized(contractId))) {
      this.vault.setSeedMarket(entry.feedId, null); // never funded: the seed is still ours to use
      return undefined;
    }
    const state = await this.stellar.getMarketState(contractId);
    this.markets.watch({
      contractId,
      strikePriceCents: state.strikePrice,
      expiry: Number(state.expiry),
      gracePeriodSecs: Number(state.gracePeriod),
      feedId: state.feedId,
    });
    this.spendSeed(vaultContract, entry.feedId, contractId);
    this.logger.warn(`factory adopted ${contractId} for ${entry.symbol}, deployed by an earlier attempt that did not finish`);
    return { contractId, strikePriceCents: BigInt(state.strikePrice) };
  }

  /** The feed's seed is now `marketContractId`'s liquidity: moves it from "outstanding" to the admin dashboard's withdrawal history. */
  private spendSeed(vaultContractId: string, feedId: number, marketContractId: string): void {
    const seed = this.vault.getSeed(feedId);
    this.vault.releaseSeed(feedId);
    if (!seed) return;
    // Best-effort, see AdminActivityRepository's doc comment: a dropped
    // history row is not worth failing a successful factory run over.
    try {
      this.activity.recordVaultFlow({
        vaultContractId,
        amountStroops: seed.amount_stroops,
        marketContractId,
        txHash: seed.tx_hash ?? '',
      });
    } catch (err) {
      this.logger.warn(`failed to record admin-activity vault_flow for ${marketContractId}: ${(err as Error).message}`);
    }
  }

  /**
   * A real bug found live: Pyth's public `hermes.pyth.network` started
   * rejecting every price request with a bare 401 (confirmed global, not
   * feed- or endpoint-specific, and not specific to this deployment's
   * network egress — see `StellarService.getReflectorStrikeCents`'s doc
   * comment). Since Hermes is only ever used here to *pick* a fresh
   * market's strike price (an estimate, not something settlement
   * correctness depends on — settlement verifies a signed Lazer payload
   * against the contract's own on-chain Reflector check, never Hermes),
   * this now tries Hermes first and falls back to reading Reflector's
   * price directly on-chain if it fails, instead of letting the whole
   * factory run for that feed fail. Reflector needs no API key and is
   * already a trusted dependency for settlement corroboration, so it adds
   * no new trust assumption. Every previous failure mode of Hermes itself
   * (timeout, malformed response, missing catalog entry) still falls
   * through to this same path unchanged.
   */
  private async fetchStrikePriceCents(entry: FeedCatalogEntry, reflectorContract: string): Promise<bigint> {
    const hermesUrl = this.config.get<string>('pythHermesUrl')!;
    try {
      return await fetchHermesPriceCents(hermesUrl, entry.hermesFeedId, priceToStrikeCents);
    } catch (err) {
      this.logger.warn(
        `Hermes price lookup failed for ${entry.symbol}, falling back to Reflector: ${(err as Error).message}`,
      );
      return this.stellar.getReflectorStrikeCents(reflectorContract, this.config.get<string>('reflectorAsset')!);
    }
  }
}
