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

interface UptimeSample {
  at: number;
  ok: boolean;
}

interface PriceCheckpoint {
  id: string;
  priceCents: number;
  recordedAt: string;
}

type TradeEventType = 'buy' | 'sell' | 'split' | 'merge' | 'transfer';

interface TradeEvent {
  id: string;
  marketId: string;
  type: TradeEventType;
  ledger: number;
  txHash: string;
  actor?: string;
  amount?: string;
  priceCents?: number;
  recordedAt: string;
}

const UPTIME_WINDOW_MS = 24 * 60 * 60 * 1000;
const UPTIME_MAX_SAMPLES = 288;
const TRADE_EVENT_TYPES: TradeEventType[] = ['buy', 'sell', 'split', 'merge', 'transfer'];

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
  private readonly uptimeSamples: UptimeSample[] = [];
  private readonly priceCheckpoints: Map<string, PriceCheckpoint[]> = new Map();
  private readonly tradeEvents: Map<string, TradeEvent[]> = new Map();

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
    const current = await this.stellar.getPrice(id);
    const windowSecs = this.config.get<number>('oddsChangeWindowSecs')!;
    const past = this.oddsSnapshots.closestBefore(id, Date.now() - windowSecs * 1000);
    return {
      ...current,
      yesBpsChange: past ? current.yesBps - past.yesBps : null,
    };
  }

  /**
   * Time series of recorded price checkpoints for a market, suitable 
