import { Injectable } from '@nestjs/common';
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

@Injectable()
export class MarketRepository {
  private readonly markets: Market[] = [];
  private readonly templates: MarketTemplate[] = [];
  private readonly feedMetadata: FeedMetadata[] = [DEFAULT_FEED_METADATA];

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
}
