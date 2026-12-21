export interface MarketRow {
  id: string;
  feedId: number;
  symbol: string;
  name: string;
  description: string | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface FeedMetadataRow {
  feedId: number;
  displayName: string;
  ticker: string;
  iconUrl: string | null;
}

export interface MarketWithFeedMetadata extends MarketRow {
  feedMetadata: {
    displayName: string;
    ticker: string;
    iconUrl: string | null;
  };
}
