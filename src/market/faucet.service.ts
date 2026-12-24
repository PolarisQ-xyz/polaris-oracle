import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface FaucetResult {
  funded: boolean;
  alreadyExists?: boolean;
}

const FRIENDBOT_TIMEOUT_MS = 10_000;

@Injectable()
export class FaucetService {
  private readonly logger = new Logger(FaucetService.name);
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly config: ConfigService) {}

  private get maxPerHour(): number {
    return Number(this.config.get('faucetMaxPerHour') ?? 3);
  }

  private get friendbotUrl(): string {
    return String(this.config.get('friendbotUrl') ?? 'https://friendbot.stellar.org');
  }

  tryConsume(address: string): boolean {
    const now = Date.now();
    const windowStart = now - 60 * 60 * 1000;
    const recent = (this.hits.get(address) ?? []).filter((t) => t > windowStart);
    if (recent.length >= this.maxPerHour) {
      this.hits.set(address, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(address, recent);
    return true;
  }

  async fund(address: string): Promise<FaucetResult> {
    const url = `${this.friendbotUrl}?addr=${encodeURIComponent(address)}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FRIENDBOT_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(url, { signal: controller.signal });
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') {
        this.logger.warn(`Friendbot request timed out after ${FRIENDBOT_TIMEOUT_MS}ms`);
        throw new Error('friendbot funding failed: timeout');
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }

    if (res.ok) {
      return { funded: true };
    }

    const body = await res.text();
    if (res.status === 400 && body.includes('createAccountAlreadyExist')) {
      return { funded: false, alreadyExists: true };
    }

    throw new Error(`friendbot funding failed: ${res.status} ${body}`);
  }
}
