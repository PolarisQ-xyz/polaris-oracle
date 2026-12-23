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

/**
 * Explicit, short list of genuinely toggle-able backend behaviors.
 * Keep this list small — this is not a general-purpose experimentation platform.
 */
export type FeatureFlagKey = 'hermes_fallback' | 'email_notifications';

/** Column-for-column shape of the `feature_flags` table (see FeatureFlagRepository's CREATE TABLE). */
export interface FeatureFlagRow {
  key: FeatureFlagKey;
  enabled: number;
  updated_at: number;
}
