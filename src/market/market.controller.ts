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

@Controller('markets')
/**
 * Admin action handlers for Market lifecycle management.
 *
 * - `create`  : Deploys a new market contract and initializes it.
 *               Preconditions: valid market DTO, sufficient vault funds.
 *               Side effects: on-chain contract deployment, vault fund transfer,
 *               and persistent repository entry creation.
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
      return this.markets.list(parsed);
    }

    // New paginated + filtered path.
    if (statusParam !== undefined || limitParam !== undefined || before !== undefined) {
      const status = statusParam ? statusParam.split(',').map((s) => s.trim()) : undefined;
      const limit = limitParam !== undefined ? Number(limitParam) : 50;
      if (Number.isNaN(limit) || limit < 1 || limit > 500) {
        throw new BadRequestException('limit must be a number between 1 and 500');
      }
      return this.markets.listPaginated({ status, limit, before });
    }

    return this.markets.list();
  }

  @Get(':id')
  get(@Param('id') id: string) {
    this.validateId(id);
    const m = this.markets.get(id);
    if (!m) throw new NotFoundException(`no tracked market ${id}`);
    return m;
  }

  @Get(':id/state')
  async state(@Param('id') id: string) {
    this.validateId(id);
    // getMarketState already returns a fully normalized (camelCase,
    // stringified bigints, unwrapped status) object — see StellarService's
    // normalizeMarket for why the raw contract.Spec decode needs that step.
    return this.stellar.getMarketState(id);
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
    const current = await this.stellar.getPrice(id);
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
  async create(@Body() dto: CreateMarketDto) {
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

    const { contractId, initTxHash } = await this.stellar.deployMarket({
      strikePriceCents: BigInt(dto.strikePriceCents),
      expiry: BigInt(dto.expiry),
      gracePeriodSecs: BigInt(dto.gracePeriodSecs),
      lazerContract,
      feedId,
      baseFeeBps: dto.baseFeeBps,
      minFeeBps: dto.minFeeBps,
      treasury,
      initialLiquidityStroops: BigInt(dto.initialLiquidityStroops),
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
      gracePeriodSecs: dto.gracePeriodSecs,
      feedId,
    });

    this.activity.recordAdminAction({
      action: 'create',
      targetContractId: contractId,
      paramsJson: JSON.stringify(dto),
      result: 'ok',
    });

    return { ...watched, initTxHash };
  }

  @Post('factory/run')
  @UseGuards(AdminGuard)
  @H

/* … truncated 4179 chars — edit only what you need near the top … */
