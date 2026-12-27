import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SlidingWindowLimiter } from '../sliding-window-limiter';

const HOUR_MS = 60 * 60 * 1000;

/**
 * `POST /wallets/deploy` is unauthenticated by design (a fresh passkey has
 * no address yet) and this process pays for each deploy, so it is limited
 * twice: per client IP (see `clientIp`), generously because mobile carriers
 * and offices put many real users behind one address, and across everyone,
 * which bounds the total spend when an attacker rotates IPs.
 */
@Injectable()
export class WalletDeployRateLimiter {
  private readonly perIp: SlidingWindowLimiter;
  private readonly global: SlidingWindowLimiter;

  constructor(config: ConfigService) {
    this.perIp = new SlidingWindowLimiter(config.get<number>('walletDeployMaxPerHour')!, HOUR_MS);
    this.global = new SlidingWindowLimiter(config.get<number>('walletDeployGlobalMaxPerHour')!, HOUR_MS);
  }

  tryConsume(ip: string): boolean {
    // Checked first so one blocked IP can't use up everyone's allowance.
    if (this.perIp.isExhausted(ip)) return false;
    return this.global.tryConsume('all') && this.perIp.tryConsume(ip);
  }
}
