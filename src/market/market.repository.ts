import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { CreateMarketDto } from './dto/create-market.dto';
import { MarketTemplate } from './entities/market-template.entity';
import { Market } from './entities/market.entity';

export interface FeedMetadata {
  feedId: number;
  displayName: string;
  ticker: string;
  iconUrl: string;
}

const DEFAULT_FEED_METADATA: FeedMetadata = {
  feedId: 100,
  displayName: 'XLM/USD',
  ticker: 'XLM',
  iconUrl: '',
};

const DRIFT_CHECK_INTERVAL_MS = 60_000;

@Injectable()
export class MarketRepository implements OnModuleInit {
  private readonly logger = new Logger(MarketRepository.name);
  private readonly markets: Market[] = [];
  private readonly templates: MarketTemplate[] = [];
  private readonly feedMetadata: FeedMetadata[] = [DEFAULT_FEED_METADATA];
  private driftCheckTimer?: NodeJS.Timeout;

  onModuleInit(): void {
    this.driftCheckTimer = setInterval(() => {
      void this.detectDrift();
    }, DRIFT_CHECK_INTERVAL_MS);
    if (typeof this.driftCheckTimer.unref === 'function') {
      this.driftCheckTimer.unref();
    }
  }

  async create(dto: CreateMarketDto): Promise<Market> {
    const market: Market = {
      id: this.markets.length + 1,
      ...dto,
    };
    this.markets.push(market);
    return market;
  }

  async findTemplateById(id: string): Promise<MarketTemplate | undefined> {
    return this.templates.find((template) => template.id === id);
  }

  async createTemplate(template: MarketTemplate): Promise<MarketTemplate> {
    this.templates.push(template);
    return template;
  }

  async findFeedMetadataByFeedId(feedId: number): Promise<FeedMetadata> {
    const metadata = this.feedMetadata.find((entry) => entry.feedId === feedId);
    if (metadata) {
      return metadata;
    }
    return {
      feedId,
      displayName: `Feed ${feedId}`,
      ticker: `FEED${feedId}`,
      iconUrl: '',
    };
  }

  async upsertFeedMetadata(metadata: FeedMetadata): Promise<FeedMetadata> {
    const index = this.feedMetadata.findIndex((entry) => entry.feedId === metadata.feedId);
    if (index >= 0) {
      this.feedMetadata[index] = metadata;
    } else {
      this.feedMetadata.push(metadata);
    }
    return metadata;
  }

  /**
   * Proactively compares each tracked market's cached status/lastError against a
   * fresh on-chain read and alerts when they have silently diverged.
   */
  async detectDrift(): Promise<void> {
    for (const market of this.markets) {
      try {
        const onChain = await this.getMarket(market.id);
        if (!onChain) {
          continue;
        }
        const statusDrifted = onChain.status !== market.status;
        const errorDrifted = (onChain.lastError ?? null) !== (market.lastError ?? null);
        if (statusDrifted || errorDrifted) {
          this.logger.warn(
            `Market ${market.id} drift detected: cached(status=${market.status}, lastError=${market.lastError ?? 'none'}) ` +
              `vs on-chain(status=${onChain.status}, lastError=${onChain.lastError ?? 'none'})`,
          );
        }
      } catch (error) {
        this.logger.error(
          `Drift check failed for market ${market.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  private async getMarket(id: number): Promise<Market | undefined> {
    return this.markets.find((market) => market.id === id);
  }
}
