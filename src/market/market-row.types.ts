export interface MarketRow {
  id: string;
  feedId: number;
  symbol: string;
  name: string;
  description: string | null;
  status: string;
  lastError: string | null;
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

export interface MarketDriftReport {
  marketId: string;
  feedId: number;
  cachedStatus: string;
  onChainStatus: string;
  cachedLastError: string | null;
  onChainLastError: string | null;
  detectedAt: Date;
}
