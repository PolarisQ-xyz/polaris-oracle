import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MarketService } from './market.service';
import { MarketFactoryService } from './market-factory.service';
import { StellarService } from './stellar.service';
import { isValidStellarAddress } from './stellar-address';
import { FaucetService } from './faucet.service';
import { AdminGuard } from './admin.guard';
import { CreateMarketDto } from './dto/create-market.dto';
import { WatchMarketDto } from './dto/watch-market.dto';
import { FaucetDto } from './dto/faucet.dto';
import { OddsSnapshotRepository } from './odds-snapshot.repository';
import { AdminActivityRepository } from './admin-activity.repository';

/**
 * Repeatable market-creation defaults an admin can save as a named preset.
 * Only the fields that are conventionally shared per feed are captured here;
 * per-market values (strike, expiry) are always supplied explicitly.
 */
export interface MarketTemplate {
  id: string;
  name: string;
  baseFeeBps: number;
  minFeeBps: number;
  gracePeriodSecs: number;
  initialLiquidityStroops: string;
}

/**
 * Human-readable metadata for a price feed. `feedId` is a bare u32 on-chain,
 * so this registry maps it to display-friendly fields for API consumers.
 */
export interface FeedMetadata {
  feedId: number;
  displayName: string;
  ticker: string;
  iconUrl: string | null;
}

/**
 * In-memory `feed_metadata` registry keyed by feedId. Mirrors the shape of a
 * `feed_metadata` table (feedId → display name, ticker, icon URL) so it can be
 * swapped for a repository later without changing callers.
 */
const FEED_METADATA: FeedMetadata[] = [
  {
    feedId: 100,
    displayName: 'XLM/USD',
    ticker: 'XLM',
    iconUrl: null,
  },
];

/**
 * In-memory template registry. Kept local to the controller so the preset
 * feature stays self-contained; swap for a repository if persistence is
 * needed later.
 */
const MARKET_TEMPLATES: MarketTemplate[] = [
  {
    id: 'standard',
    name: 'Standard',
    baseFeeBps: 100,
    minFeeBps: 10,
    gracePeriodSecs: 3600,
    initialLiquidityStroops: '1000000000',
  },
  {
    id: 'low-fee',
    name: 'Low fee',
    baseFeeBps: 50,
    minFeeBps: 5,
    gracePeriodSecs: 1800,
    initialLiquidityStroops: '500000000',
  },
];

/**
 * Short-TTL in-memory cache for the two hot Soroban RPC read paths
 * (`getMarketState` / `getPrice`). Entries expire after a few seconds so
 * callers still observe fresh chain state while bursts of identical reads
 * collapse into a single RPC round-trip.
 */
const RPC_READ_CACHE_TTL_MS = 3_000;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

@Controller('markets')
/**
 * Admin action handlers for Market lifecycle management.
 *
 * - `create`  : Deploys a new market contract and initializes it.
 *               Preconditions: valid market DTO, sufficient vault funds.
 *               Side effects: on-chain contract deployment, vault fund transfer,
 *               and persistent repository entry creation.
 *
 * - `runFactory` : Triggers the MarketFactoryService to sweep the feed catalog
 *                  and optionally create markets immediately. No on-chain
 *                  effect beyond whatever markets the factory decides to deploy.
 *
 * - `settle` : Settles a resolved market against the latest Lazer price.
 *              Preconditions: market must be in `settling` state, Lazer price
 *              available. Side effects: on-chain `settle` call, updates market
 *              status, records settlement check activity.
 *
 * - `cancel` : Force‑cancels a market as a liveness backstop. Preconditions:
 *              market not already settled or cancelled. Side effects: on-chain
 *              `cancel` call, status transition, possible vault fund refunds.
 *
 * - `watch`  : Starts tracking an already‑deployed market contract. Preconditions:
 *              contract address valid and reachable. Side effects: adds market
 *              to the repository, begins state polling.
 *
 * These handlers are guarded by `AdminGuard` and mutate on‑chain state or
 * persistent storage; they therefore require explicit admin authorization.
 */
export class MarketController {
  private readonly stateCache = new Map<string, CacheEntry<Awaited<ReturnType<StellarService['getMarketState']>>>>();
  private readonly priceCache = new Map<string, CacheEntry<Awaited<ReturnType<StellarService['getPrice']>>>>();

  constructor(
    private readonly markets: MarketService,
    private readonly factory: MarketFactoryService,
    private readonly stellar: StellarService,
    private readonly faucet: FaucetService,
    private readonly config: ConfigService,
    private readonly oddsSnapshots: OddsSnapshotRepository,
    private readonly activity: AdminActivityRepository,
  ) {}

  private validateId(id: string) {
    if (id.length !== 56) {
      throw new BadRequestException('id must be a 56‑character contract identifier');
    }
  }

  /**
   * Look up human-readable metadata for a feedId. Falls back to the existing
   * hardcoded XLM/USD behavior when no registry row exists, so the single
   * current feed keeps working unchanged.
   */
  private feedMetadata(feedId: number): FeedMetadata {
    const found = FEED_METADATA.find((m) => m.feedId === feedId);
    if (found) return found;
    return {
      feedId,
      displayName: 'XLM/USD',
      ticker: 'XLM',
      iconUrl: null,
    };
  }

  private withFeedMetadata<T extends { feedId?: number }>(market: T) {
    const feedId = market.feedId ?? this.config.get<number>('xlmUsdFeedId')!;
    return { ...market, feedMetadata: this.feedMetadata(feedId) };
  }

  private async cachedRead<T>(
    cache: Map<string, CacheEntry<T>>,
    key: string,
    load: () => Promise<T>,
  ): Promise<T> {
    const now = Date.now();
    const hit = cache.get(key);
    if (hit && hit.expiresAt > now) {
      return hit.value;
    }
    const value = await load();
    cache.set(key, { value, expiresAt: Date.now() + RPC_READ_CACHE_TTL_MS });
    return value;
  }

  @Get()
  list(
    @Query('feedId') feedId?: string,
    @Query('status') statusParam?: string,
    @Query('limit') limitParam?: string,
    @Query('before') before?: string,
  ) {
    // Legacy feedId path — kept for backward compatibility.
    if (feedId !== undefined) {
      const parsed = Number(feedId);
      if (Number.isNaN(parsed)) throw new BadRequestException('feedId must be a number');
      return this.markets.list(parsed).map((m) => this.withFeedMetadata(m));
    }

    // New paginated + filtered path.
    if (statusParam !== undefined || limitParam !== undefined || before !== undefined) {
      const status = statusParam ? statusParam.split(',').map((s) => s.trim()) : undefined;
      const limit = limitParam !== undefined ? Number(limitParam) : 50;
      if (Number.isNaN(limit) || limit < 1 || limit > 500) {
        throw new BadRequestException('limit must be a number between 1 and 500');
      }
      return this.markets.listPaginated({ status, limit, before }).map((m) => this.withFeedMetadata(m));
    }

    return this.markets.list().map((m) => this.withFeedMetadata(m));
  }

  @Get(':id')
  get(@Param('id') id: string) {
    this.validateId(id);
    const m = this.markets.get(id);
    if (!m) throw new NotFoundException(`no tracked market ${id}`);
    return this.withFeedMetadata(m);
  }

  @Get(':id/state')
  async state(@Param('id') id: string) {
    this.validateId(id);
    // getMarketState already returns a fully normalized (camelCase,
    // stringified bigints, unwrapped status) object — see StellarService's
    // normalizeMarket for why the raw contract.Spec decode needs that step.
    return this.cachedRead(this.stateCache, id, () => this.stellar.getMarketState(id));
  }

  @Get(':id/position')
  async position(@Param('id') id: string, @Query('address') address: string) {
    this.validateId(id);
    if (!address?.trim()) throw new BadRequestException('address query param is required');
    const [yes, no] = await this.stellar.getPosition(id, address);
    return { yes: yes.toString(), no: no.toString() };
  }

  /**
   * `yesBpsChange` is the real thing the frontend's ticker "Chg" column
   * shows — computed against `OddsSnapshotService`'s recorded history, not
   * fabricated. `null` (not `0`) when no snapshot exists far enough back
   * yet (a market younger than `oddsChangeWindowSecs`, or the snapshot
   * service hadn't run at all) — `0` would claim "no movement", which is
   * a different, false, claim from "no history to compare against yet".
   */
  @Get(':id/price')
  async price(@Param('id') id: string) {
    this.validateId(id);
    const current = await this.cachedRead(this.priceCache, id, () => this.stellar.getPrice(id));
    const windowSecs = this.config.get<number>('oddsChangeWindowSecs')!;
    const past = this.oddsSnapshots.closestBefore(id, Date.now() - windowSecs * 1000);
    return {
      ...current,
      yesBpsChange: past ? current.yesBps - past.yesBps : null,
    };
  }

  @Get(':id/fee')
  async fee(@Param('id') id: string) {
    this.validateId(id);
    return { feeBps: await this.stellar.getFee(id) };
  }

  @Post('faucet')
  @HttpCode(200)
  async fundFaucet(@Body() dto: FaucetDto) {
    if (!this.faucet.tryConsume(dto.address)) {
      throw new HttpException('faucet rate limit exceeded — try again in an hour', HttpStatus.TOO_MANY_REQUESTS);
    }
    return this.faucet.fund(dto.address);
  }

  @Post('create')
  @UseGuards(AdminGuard)
  async create(@Body() dto: CreateMarketDto & { templateId?: string }) {
    const lazerContract = this.config.get<string>('lazerContract');
    const nativeXlmSac = this.config.get<string>('nativeXlmSac');
    const treasury = this.config.get<string>('treasuryAddress') ?? this.stellar.oraclePublicKey;
    const feedId = this.config.get<number>('xlmUsdFeedId')!;
    const reflectorContract = this.config.get<string>('reflectorContract');
    if (!lazerContract || !nativeXlmSac || !reflectorContract) {
      throw new BadRequestException(
        'LAZER_CONTRACT, NATIVE_XLM_SAC, and REFLECTOR_CONTRACT must be configured to create a market',
      );
    }

    // Resolve optional template defaults. Explicitly supplied DTO values win.
    let template: MarketTemplate | undefined;
    if (dto.templateId !== undefined) {
      template = MARKET_TEMPLATES.find((t) => t.id === dto.templateId);
      if (!template) throw new BadRequestException(`unknown templateId ${dto.templateId}`);
    }

    const baseFeeBps = dto.baseFeeBps ?? template?.baseFeeBps;
    const minFeeBps = dto.minFeeBps ?? template?.minFeeBps;
    const gracePeriodSecs = dto.gracePeriodSecs ?? template?.gracePeriodSecs;
    const initialLiquidityStroops = dto.initialLiquidityStroops ?? template?.initialLiquidityStroops;

    const { contractId, initTxHash } = await this.stellar.deployMarket({
      strikePriceCents: BigInt(dto.strikePriceCents),
      expiry: BigInt(dto.expiry),
      gracePeriodSecs: BigInt(gracePeriodSecs),
      lazerContract,
      feedId,
      baseFeeBps,
      minFeeBps,
      treasury,
      initialLiquidityStroops: BigInt(initialLiquidityStroops),
      collateralAsset: nativeXlmSac,
      reflectorContract,
      reflectorAsset: this.config.get<string>('reflectorAsset')!,
      reflectorMaxStalenessSecs: BigInt(this.config.get<string>('reflectorMaxStalenessSecs')!),
      reflectorToleranceBps: this.config.get<number>('reflectorToleranceBps')!,
    });

    const watched = this.markets.watch({
      contractId,
      strikePriceCents: dto.strikePriceCents,
      expiry: dto.expiry,
      gracePeriodSecs,
      feedId,
    });

    await this.recordAdminActionBestEffort({
      action: 'create',
      targetContractId: contractId,
      paramsJson: JSON.stringify(dto),
      result: 'ok',
    });

    return { ...this.withFeedMetadata(watched), initTxHash };
  }

  @Post('factory/run')
  @UseGuards(AdminGuard)
  @HttpCode(200)
  async runFactory() {
    const result = await this.factory.run();
    await this.recordAdminActionBestEffort({ action: 'factory/run', result: 'ok' });
    return result;
  }

  @Post('factory/pause')
  @UseGuards(AdminGuard)
  @HttpCode(200)
  async pauseFactory() {
    this.factory.pause();
    await this.recordAdminActionBestEffort({ action: 'factory/pause', result: 'ok' });
    return { paused: true };
  }

  @Post('factory/resume')
  @UseGuards(AdminGuard)
  @HttpCode(200)
  async resumeFactory() {
    this.factory.resume();
    await this.recordAdminActionBestEffort({ action: 'factory/resume', result: 'ok' });
    return { paused: false };
  }

  @Post('watch')
  @UseGuards(AdminGuard)
  async watch(@Body() dto: WatchMarketDto) {
    const state = await this.stellar.getMarketState(dto.contractId);
    const watched = this.markets.watch({
      contractId: dto.contractId,
      strikePriceCents: state.strikePrice,
      expiry: Number(state.expiry),
      gracePeriodSecs: Number(state.gracePeriod),
      feedId: state.feedId,
    });
    await this.recordAdminActionBestEffort({ action: 'watch', targetContractId: dto.contractId, result: 'ok' });
    return this.withFeedMetadata(watched);
  }

  @Post(':id/settle')
  @UseGuards(AdminGuard)
  @HttpCode(200)
  async settle(@Param('id') id: string) {
    this.validateId(id);
    const outcome = await this.markets.triggerSettle(id);
    const market = this.markets.get(id);
    const failed = outcome === 'failed';
    await this.recordAdminActionBestEffort({
      action: 'settle',
      targetContractId: id,
      result: failed ? 'failed' : 'ok',
      paramsJson: JSON.stringify({ outcome, lastError: market?.lastError ?? null }),
    });
    if (failed) {
      throw new HttpException(
        {
          ok: false,
          outcome,
          lastError: market?.lastError ?? null,
          market,
        },
        HttpStatus.BAD_GATEWAY,
      );
    }
    return market;
  }

  @Post(':id/cancel')
  @UseGuards(AdminGuard)
  @HttpCode(200)
  async cancel(@Param('id') id: string) {
    this.validateId(id);
    const outcome = await this.markets.triggerCancel(id);
    const market = this.markets.get(id);
    const failed = outcome === 'failed';
    await this.recordAdminActionBestEffort({
      action: 'cancel',
      targetContractId: id,
      result: failed ? 'failed' : 'ok',
      paramsJson: JSON.stringify({ outcome, lastError: market?.lastError ?? null }),
    });
    if (failed) {
      throw new HttpException(
        {
          ok: false,
          outcome,
          lastError: market?.lastError ?? null,
          market,
        },
        HttpStatus.BAD_GATEWAY,
      );
    }
    return market;
  }

  // ── #180: bulk pending retry ───────────────────────────────────────────────

  /**
   * Retry settle/cancel for every pending market in one admin call (#180).
   * Markets past grace are tried for cancel; others are tried for settle.
   * Processed sequentially so sequence-number collisions on the shared
   * source account are avoided.
   *
   * Response shape:
   * `{ processed: number, results: Array<{ contractId: string, action: 'settle' | 'cancel', outcome: 'ok' | 'error', error?: string }> }`
   */
  @Post('pending/retry')
  @UseGuards(AdminGuard)
  @HttpCode(200)
  async retryPending() {
    const pending = this.markets.listPaginated({ status: ['pending'], limit: 500 });
    const results: { contractId: string; action: 'settle' | 'cancel'; outcome: 'ok' | 'error'; error?: string }[] = [];
    const now = Date.now();
    for (const m of pending) {
      const pastGrace = (m.expiry + m.gracePeriodSecs) * 1000 < now;
      const action: 'settle' | 'cancel' = pastGrace ? 'cancel' : 'settle';
      try {
        const outcome =
          action === 'cancel'
            ? await this.markets.triggerCancel(m.contractId)
            : await this.markets.triggerSettle(m.contractId);
        if (outcome === 'failed') {
          const lastError = this.markets.get(m.contractId)?.lastError ?? 'operation failed';
          results.push({ contractId: m.contractId, action, outcome: 'error', error: lastError });
        } else {
          results.push({ contractId: m.contractId, action, outcome: 'ok' });
        }
      } catch (err) {
        results.push({ contractId: m.contractId, action, outcome: 'error', error: (err as Error).message });
      }
    }
    return { processed: results.length, results };
  }

  /**
   * Best-effort admin audit logging: a failure to record the audit entry
   * must never turn an action that already completed on-chain into a 500.
   */
  private async recordAdminActionBestEffort(entry: {
    action: string;
    targetContractId?: string;
    paramsJson?: string;
    result: string;
  }): Promise<void> {
    try {
      await this.activity.recordAdminAction(entry);
    } catch {
      // Swallow audit failures — the action itself already succeeded.
    }
  }
}
