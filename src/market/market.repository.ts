import { Injectable } from '@nestjs/common';
import { CreateMarketDto } from './dto/create-market.dto';
import { MarketTemplate } from './entities/market-template.entity';
import { Market } from './entities/market.entity';

@Injectable()
export class MarketRepository {
  private readonly markets: Market[] = [];
  private readonly templates: MarketTemplate[] = [];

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
}
