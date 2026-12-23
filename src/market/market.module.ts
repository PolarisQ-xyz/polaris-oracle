import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MarketController } from './market.controller';
import { PerpetualController } from './perpetual.controller';
import { PriceController } from './price.controller';
import { WalletController } from './wallet.controller';
import { EmailAuthController } from './email-auth.controller';
import { AdminController } from './admin.controller';
import { MetricsController } from './metrics.controller';
import { MetricsService } from './metrics.service';
import { MarketService } from './market.service';
import { PerpetualService } from './perpetual.service';
import { MarketFactoryService } from './market-factory.service';
import { OddsSnapshotService } from './odds-snapshot.service';
import { OddsSnapshotRepository } from './odds-snapshot.repository';
import { MarketEvents } from './market-events';
import { StellarService } from './stellar.service';
import { OracleService } from './oracle.service';
import { AuthRelayService } from './auth-relay.service';
import { FaucetService } from './faucet.service';
import { WalletDeployRateLimiter } from './wallet-deploy-rate-limiter.service';
import { EmailAuthService } from './email-auth.service';
import { AdminGuard } from './admin.guard';
import { ApiKeyGuard } from './api-key.guard';
import { ApiKeyRepository } from './api-key.repository';
import { MarketRepository, MARKETS_DB_PATH } from './market.repository';
import { PerpetualRepository } from './perpetual.repository';
import { EmailAuthRepository } from './email-auth.repository';
import { AdminActivityRepository } from './admin-activity.repository';
import { TradeActivityRecorder } from './trade-activity-recorder.service';
import { databaseProviders } from './database.provider';
import { EMAIL_SENDER, ConsoleEmailSender, ResendEmailSender } from './email-sender';
import { FeatureFlagService } from './feature-flag.service';

const RPC_READ_CACHE_TTL_MS = 3000;

interface RpcReadCacheEntry<T> {
  value: T;
  expiresAt: number;
}

class RpcReadCache {
  private readonly entries = new Map<string, RpcReadCacheEntry<unknown>>();

  async getOrLoad<T>(key: string, loader: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const cached = this.entries.get(key);
    if (cached && cached.expiresAt > now) {
      return cached.value as T;
    }
    const value = await loader();
    this.entries.set(key, { value, expiresAt: Date.now() + RPC_READ_CACHE_TTL_MS });
    return value;
  }
}

@Module({
  controllers: [MarketController, PerpetualController, PriceController, WalletController, EmailAuthController, AdminController, MetricsController],
  providers: [
    MetricsService,
    MarketService,
    PerpetualService,
    MarketFactoryService,
    OddsSnapshotService,
    OddsSnapshotRepository,
    MarketEvents,
    StellarService,
    OracleService,
    AuthRelayService,
    FaucetService,
    WalletDeployRateLimiter,
    EmailAuthService,
    AdminGuard,
    ApiKeyGuard,
    ApiKeyRepository,
    MarketRepository,
    PerpetualRepository,
    EmailAuthRepository,
    AdminActivityRepository,
    TradeActivityRecorder,
    ConsoleEmailSender,
    ResendEmailSender,
    FeatureFlagService,
    {
      provide: MARKETS_DB_PATH,
      useFactory: (config: ConfigService) => config.get<string>('marketsDbFile'),
      inject: [ConfigService],
    },
    ...databaseProviders,
    {
      provide: EMAIL_SENDER,
      useFactory: (config: ConfigService, consoleSender: ConsoleEmailSender, resendSender: ResendEmailSender) => {
        const provider = config.get<string>('emailProvider');
        if (provider === 'resend') {
          return resendSender;
        }
        if (provider === 'console') {
          return consoleSender;
        }
        throw new Error(
          `Unsupported EMAIL_PROVIDER "${String(provider)}". Allowed values are: console, resend.`,
        );
      },
      inject: [ConfigService, ConsoleEmailSender, ResendEmailSender],
    },
  ],
})
export class MarketModule {}
