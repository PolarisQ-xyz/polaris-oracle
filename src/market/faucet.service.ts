import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SlidingWindowLimiter } from '../sliding-window-limiter';

const HOUR_MS = 60 * 60 * 1000;
/** Friendbot takes about 7s when healthy. All attempts together stay under the 40s the frontend waits. */
const ATTEMPTS = 3;
const ATTEMPT_TIMEOUT_MS = 12_000;
const RETRY_DELAY_MS = 1_000;

/**
 * In-memory sliding window, keyed by address (not IP — a faucet abuser can
 * trivially rotate IPs but funding a fresh keypair costs them nothing
 * either way; capping by the address actually receiving funds is the
 * meaningful limit). Resets on process restart, which is fine for a
 * testnet convenience faucet.
 */
@Injectable()
export class FaucetService {
  private readonly logger = new Logger(FaucetService.name);
  private readonly limiter: SlidingWindowLimiter;

  constructor(private readonly config: ConfigService) {
    this.limiter = new SlidingWindowLimiter(config.get<number>('faucetMaxPerHour')!, HOUR_MS);
  }

  /** Returns true (and records the hit) if `address` is under the limit. */
  tryConsume(address: string): boolean {
    return this.limiter.tryConsume(address);
  }

  /** Call after `tryConsume`. If Friendbot is down the hit is given back: an outage must not lock a new user out of their first XLM for an hour. */
  async fund(address: string): Promise<{ funded: boolean; alreadyExists: boolean }> {
    let answer: { ok: boolean; status: number; body: string };
    try {
      answer = await this.askFriendbot(address);
      if (answer.status >= 500) throw new Error(`${answer.status} ${answer.body}`);
    } catch (err) {
      this.limiter.refund(address);
      this.logger.warn(`friendbot is unavailable: ${(err as Error).message}`);
      throw new ServiceUnavailableException('The test network faucet is not responding. Try again in a moment.');
    }
    const { ok, status, body } = answer;
    if (ok) {
      return { funded: true, alreadyExists: false };
    }
    if (status === 400 && /createAccountAlreadyExist|already funded/.test(body)) {
      // Friendbot has worded this both ways. Common after a retry whose first
      // answer was lost. Account already exists on testnet — Friendbot only creates new
      // accounts, it won't top up an existing one. Not an error from the
      // caller's point of view.
      return { funded: false, alreadyExists: true };
    }
    throw new Error(`friendbot funding failed: ${status} ${body}`);
  }

  /** Retries dropped connections and 5xx: a wallet left unfunded can't place its first bet. At worst a wallet gets test XLM twice. */
  private async askFriendbot(address: string): Promise<{ ok: boolean; status: number; body: string }> {
    const url = `${this.config.get<string>('friendbotUrl')!}?addr=${encodeURIComponent(address)}`;
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS) });
        const answer = { ok: res.ok, status: res.status, body: res.ok ? '' : await res.text().catch(() => '') };
        if (res.status < 500 || attempt === ATTEMPTS) return answer;
      } catch (err) {
        if (attempt === ATTEMPTS) throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    }
  }
}
