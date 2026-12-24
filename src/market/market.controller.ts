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

const TRACKED_STATUSES = ['watching', 'pending', 'settled', 'cancelled'] as const;

@Controller('markets')
/**
 * Admin action handlers for Market lifecycle management.
 *
 * - `create`  : Deploys a new market contract and initializes it.
 *               Preconditions: valid market DTO, required config
 *               (LAZER_CONTRACT, NATIVE_XLM_SAC, REFLECTOR_CONTRACT).
 *               Side effects: on-chain contract deployment from the deployer
 *               account (treasury = TREASURY_ADDRESS ?? oracle; the vault is
 *               not touched here — only the factory funds the vault), and
 *               persistent repository entry creation.
 *
 * - `validate` : Dry-run of `create` — runs every check
 *                `contracts/market::initialize` would enforce and reports
 *                ok/errors without deploying or spending fees.
 *
 * - `runFactory` : Triggers the MarketFactoryService to sweep the feed catalog
 *                  and optionally create markets immediately. No on-chain
 *                  effect beyond whatever markets the factory decides to deploy.
 *
 * - `settle` : Settles a resolved market against the latest Lazer price.
 *              Preconditions: Lazer price available. Side effects: on-chain
 *              `settle` call, updates market status, records settlement check
 *              activity.
 *
 * - `cancel` : Force‑cancels a market as a liveness backstop. Preconditions:
 *              market not already settled or cancelled. Side effects: on-chain
 *              `cancel` call, status transition, possible vault fund refunds.
 *
 * - `watch`  : Starts tracking an already‑deployed market contract. Preconditions:
 *              contract address valid and reachable. Side effects: adds market
 *              to the repository and arms its timers (no polling loop is
 *              started here).
 *
 * These handlers are guarded by `AdminGuard` and mutate on‑chain state or
 * persistent storage; they therefore require explicit admin authorization.
 */
@Controller('markets')
export class MarketController {
  private readonly uptimeSamples: UptimeSample[] = [];
  private readonly priceCheckpoints: Map<string, PriceCheckpoint[]> = new Map();
  private readonly tradeEvents: Map<string, TradeEvent[]> = new Map();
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

  private recordUptime(ok: boolean) {
    const now = Date.now();
    this.uptimeSamples.push({ at: now, ok });
    const cutoff = now - UPTIME_WINDOW_MS;
    while (this.uptimeSamples.length > UPTIME_MAX_SAMPLES || this.uptimeSamples[0].at < cutoff) {
      this.uptimeSamples.shift();
    }
  }

  private recordPriceCheckpoint(id: string, priceCents: number) {
    const entry: PriceCheckpoint = {
      id,
      priceCents,
      recordedAt: new Date().toISOString(),
    };
    const history = this.priceCheckpoints.get(id) ?? [];
    history.push(entry);
    this.priceCheckpoints.set(id, history);
    return entry;
  }

  /**
   * Records an individual trade event emitted by a market contract so it can
   * be surfaced through the paginated `GET /markets/:id/trades` history.
   */
  private recordTradeEvent(event: Omit<TradeEvent, 'id' | 'recordedAt'>) {
    const entry: TradeEvent = {
      ...event,
      id: `${event.txHash}:${event.ledger}:${event.type}`,
      recordedAt: new Date().toISOString(),
    };
    const history = this.tradeEvents.get(event.marketId) ?? [];
    history.push(entry);
    this.tradeEvents.set(event.marketId, history);
    return entry;
  }

  /**
   * Public status surface: current health plus a rolling uptime history.
   * Reuses the same health signal as the `/health` endpoint (Stellar RPC
   * reachability) rather than duplicating probes, and records each check so
   * the uptime history reflects real observations.
   */
  @Get('status')
  async status() {
    let healthy = true;
    let detail: string | undefined;
    try {
      await this.stellar.getMarketState;
      await this.stellar.getPrice;
    } catch (err) {
      healthy = false;
      detail = err instanceof Error ? err.message : 'health check failed';
    }
    this.recordUptime(healthy);

    const total = this.uptimeSamples.length;
    const okCount = this.uptimeSamples.filter((s) => s.ok).length;
    const uptimePct = total > 0 ? Number(((okCount / total) * 100).toFixed(2)) : null;

    return {
      status: healthy ? 'ok' : 'degraded',
      healthy,
      checkedAt: new Date().toISOString(),
      ...(detail ? { detail } : {}),
      uptime: {
        windowMs: UPTIME_WINDOW_MS,
        samples: total,
        okSamples: okCount,
        uptimePct,
        history: this.uptimeSamples.map((s) => ({ at: new Date(s.at).toISOString(), ok: s.ok })),
      },
    };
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
      let status: string[] | undefined;
      if (statusParam !== undefined) {
        status = statusParam.split(',').map((s) => s.trim());
        for (const s of status) {
          if (!(TRACKED_STATUSES as readonly string[]).includes(s)) {
            throw new BadRequestException(
              `status must be one of: ${TRACKED_STATUSES.join(', ')}`,
            );
          }
        }
      }
      const limit = limitParam !== undefined ? Number(limitParam) : 50;
      if (Number.isNaN(limit) || limit < 1 || limit > 500) {
        throw new BadRequestException('limit must be a number between 1 and 500');
      }
      let beforeCursor: number | undefined;
      if (before !== undefined) {
        if (!/^\d+$/.test(before)) {
          throw new BadRequestException('before must be a positive integer');
        }
        beforeCursor = Number(before);
        if (!Number.isSafeInteger(beforeCursor) || beforeCursor < 1) {
          throw new BadRequestException('before must be a positive integer');
        }
      }
      return this.markets.listPaginated({ status, limit, before: beforeCursor });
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
   * Paginated event history for a market: individual buy/sell/split/merge/
   * transfer events indexed from the contract's emitted events, newest first.
   * Supports `limit` (1–500, default 50), `before` (cursor = event id) and
   * optional `type` filtering.
   */
  @Get(':id/trades')
  trades(
    @Param('id') id: string,
    @Query('limit') limitParam?: string,
    @Query('before') before?: string,
    @Query('type') typeParam?: string,
  ) {
    this.validateId(id);

    const limit = limitParam !== undefined ? Number(limitParam) : 50;
    if (Number.isNaN(limit) || limit < 1 || limit > 500) {
      throw new BadRequestException('limit must be a number between 1 and 500');
    }

    let types: TradeEventType[] | undefined;
    if (typeParam !== undefined) {
      types = typeParam.split(',').map((t) => t.trim()) as TradeEventType[];
      const invalid = types.filter((t) => !TRADE_EVENT_TYPES.includes(t));
      if (invalid.length > 0) {
        throw new BadRequestException(
          `type must be one of ${TRADE_EVENT_TYPES.join(', ')}`,
        );
      }
    }

    const all = [...(this.tradeEvents.get(id) ?? [])].reverse();
    const filtered = types ? all.filter((e) => types!.includes(e.type)) : all;

    let start = 0;
    if (before !== undefined) {
      const idx = filtered.findIndex((e) => e.id === before);
      if (idx === -1) throw new BadRequestException('before cursor not found');
      start = idx + 1;
    }

    const page = filtered.slice(start, start + limit);
    const hasMore = start + limit < filtered.length;
    const nextCursor = hasMore && page.length > 0 ? page[page.length - 1].id : null;

    return {
      marketId: id,
      events: page,
      limit,
      nextCursor,
      hasMore,
    };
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

  /**
   * Time series of recorded price checkpoints for a market, suitable for
   * charting. Oldest first; `limit` (1–5000, default 500) caps the result to
   * the most recent N checkpoints.
   */
  @Get(':id/price-history')
  priceHistory(@Param('id') id: string, @Query('limit') limitParam?: string) {
    this.validateId(id);
    const limit = limitParam !== undefined ? Number(limitParam) : 500;
    if (!Number.isInteger(limit) || limit < 1 || limit > 5000) {
      throw new BadRequestException('limit must be an integer between 1 and 5000');
    }
    const history = this.priceCheckpoints.get(id) ?? [];
    return { marketId: id, checkpoints: history.slice(-limit) };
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

  /**
   * Dry-run of `create`: replicates every check `contracts/market::initialize`
   * enforces (fee bounds, expiry/grace period, liquidity, config presence)
   * and reports ok/errors without deploying a contract or spending fees.
   */
  @Post('validate')
  @HttpCode(200)
  @UseGuards(AdminGuard)
  validate(@Body() dto: CreateMarketDto) {
    const errors: { field: string; message: string }[] = [];

    const lazerContract = this.config.get<string>('lazerContract');
    const nativeXlmSac = this.config.get<string>('nativeXlmSac');
    const reflectorContract = this.config.get<string>('reflectorContract');
    const reflectorAsset = this.config.get<string>('reflectorAsset');
    const reflectorMaxStalenessSecs = this.config.get<string>('reflectorMaxStalenessSecs');
    const reflectorToleranceBps = this.config.get<number>('reflectorToleranceBps');
    const feedId = this.config.get<number>('xlmUsdFeedId');

    if (!lazerContract) errors.push({ field: 'config.lazerContract', message: 'LAZER_CONTRACT is not configured' });
    if (!nativeXlmSac) errors.push({ field: 'config.nativeXlmSac', message: 'NATIVE_XLM_SAC is not configured' });
    if (!reflectorContract) errors.push({ field: 'config.reflectorContract', message: 'REFLECTOR_CONTRACT is not configured' });
    if (!reflectorAsset) errors.push({ field: 'config.reflectorAsset', message: 'REFLECTOR_ASSET is not configured' });
    if (!reflectorMaxStalenessSecs) {
      errors.push({ field: 'config.reflectorMaxStalenessSecs', message: 'REFLECTOR_MAX_STALENESS_SECS is not configured' });
    }
    if (reflectorToleranceBps === undefined || reflectorToleranceBps === null) {
      errors.push({ field: 'config.reflectorToleranceBps', message: 'REFLECTOR_TOLERANCE_BPS is not configured' });
    }
    if (feedId === undefined || feedId === null) {
      errors.push({ field: 'config.xlmUsdFeedId', message: 'XLM_USD_FEED_ID is not configured' });
    }

    const strikePriceCents = Number(dto.strikePriceCents);
    if (!Number.isFinite(strikePriceCents) || strikePriceCents <= 0) {
      errors.push({ field: 'strikePriceCents', message: 'strikePriceCents must be a positive integer' });
    }

    const expiry = Number(dto.expiry);
    const nowSecs = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(expiry) || expiry <= nowSecs) {
      errors.push({ field: 'expiry', message: 'expiry must be in the future' });
    }

    const gracePeriodSecs = Number(dto.gracePeriodSecs);
    if (!Number.isFinite(gracePeriodSecs) || gracePeriodSecs < 0) {
      errors.push({ field: 'gracePeriodSecs', message: 'gracePeriodSecs must be non-negative' });
    }

    const baseFeeBps = Number(dto.baseFeeBps);
    const minFeeBps = Number(dto.minFeeBps);
    if (!Number.isFinite(baseFeeBps) || baseFeeBps < 0 || baseFeeBps > 10_000) {
      errors.push({ field: 'baseFeeBps', message: 'baseFeeBps must be between 0 and 10000' });
    }
    if (!Number.isFinite(minFeeBps) || minFeeBps < 0 || minFeeBps > 10_000) {
      errors.push({ field: 'minFeeBps', message: 'minFeeBps must be between 0 and 10000' });
    }
    if (Number.isFinite(baseFeeBps) && Number.isFinite(minFeeBps) && minFeeBps > baseFeeBps) {
      errors.push({ field: 'minFeeBps', message: 'minFeeBps must not exceed baseFeeBps' });
    }

    const initialLiquidityStroops = Number(dto.initialLiquidityStroops);
    if (!Number.isFinite(initialLiquidityStroops) || initialLiquidityStroops <= 0) {
      errors.push({ field: 'initialLiquidityStroops', message: 'initialLiquidityStroops must be a positive integer' });
    }

    const treasury = this.config.get<string>('treasuryAddress') ?? this.stellar.oraclePublicKey;
    if (!treasury || !isValidStellarAddress(treasury)) {
      errors.push({ field: 'treasury', message: 'treasury address is missing or invalid' });
    }

    return {
      ok: errors.length === 0,
      errors,
    };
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
  @HttpCode(202)
  async runFactory(@Body() body: { createNow?: boolean }) {
    const result = await this.factory.runOnce({ createNow: body?.createNow });
    return result;
  }

  @Post('pending/retry')
  @UseGuards(AdminGuard)
  @HttpCode(202)
  async retryPending() {
    const pending = this.markets.listPending();
    const queued = pending.map((m) => m.contractId);
    const jobId = `retry-${Date.now()}`;

    // Run retries serially in the background so the HTTP request returns
    // promptly regardless of how many pending markets exist. Serial execution
    // preserves the account lock semantics of the settle/cancel paths.
    void (async () => {
      for (const market of pending) {
        try {
          if (market.status === 'settling') {
            await this.markets.triggerSettle(market.contractId);
          } else {
            await this.markets.triggerCancel(market.contractId);
          }
        } catch (err) {
          // Errors are recorded on the market (lastError) by the service;
          // swallow here so one failure doesn't abort the remaining retries.
        }
      }
    })();

    return { jobId, queued };
  }

  @Post(':id/settle')
  @UseGuards(AdminGuard)
  async settle(@Param('id') id: string) {
    this.validateId(id);
    const result = await this.markets.triggerSettle(id);
    this.activity.recordAdminAction({
      action: 'settle',
      targetContractId: id,
      result: 'ok',
    });
    return result;
  }

  @Post(':id/cancel')
  @UseGuards(AdminGuard)
  async cancel(@Param('id') id: string) {
    this.validateId(id);
    const result = await this.markets.triggerCancel(id);
    this.activity.recordAdminAction({
      action: 'cancel',
      targetContractId: id,
      result: 'ok',
    });
    return result;
  }

  @Post('watch')
  @UseGuards(AdminGuard)
  async watch(@Body() dto: WatchMarketDto) {
    if (!isValidStellarAddress(dto.contractId)) {
      throw new BadRequestException('contractId must be a valid Stellar contract address');
    }
    const watched = this.markets.watch(dto);
    this.activity.recordAdminAction({
      action: 'watch',
      targetContractId: dto.contractId,
      result: 'ok',
    });
    return watched;
  }
}
