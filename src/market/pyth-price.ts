import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const HERMES_FETCH_TIMEOUT_MS = 8_000;

export class HermesTimeoutError extends Error {
  constructor() {
    super('Hermes timed out');
    this.name = 'HermesTimeoutError';
  }
}

/**
 * Fetch with an AbortController timeout. The timer is always cleared so no
 * open handles are left behind (important for Jest and for long-lived servers).
 */
export async function fetchWithTimeout(
  url: string,
  timeoutMs: number = HERMES_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted) {
      throw new HermesTimeoutError();
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

@Injectable()
export class PythPriceService {
  private readonly logger = new Logger(PythPriceService.name);

  constructor(private readonly config: ConfigService) {}

  private get hermesUrl(): string {
    return this.config.get<string>('HERMES_URL') ?? 'https://hermes.pyth.network';
  }

  /**
   * Fetch the latest price for a feed from Hermes, returning cents.
   *
   * Hermes is flaky (see #9) and can hang rather than fail, so the request is
   * bounded by HERMES_FETCH_TIMEOUT_MS via fetchWithTimeout.
   */
  async fetchHermesPriceCents(feedId: string): Promise<number> {
    const url = `${this.hermesUrl}/v2/updates/price/latest?ids[]=${encodeURIComponent(feedId)}`;
    const res = await fetchWithTimeout(url, HERMES_FETCH_TIMEOUT_MS);
    if (!res.ok) {
      throw new Error(`Hermes responded with ${res.status}`);
    }
    const body = (await res.json()) as {
      parsed?: Array<{ price?: { price?: string; expo?: number } }>;
    };
    const parsed = body.parsed?.[0]?.price;
    if (!parsed || parsed.price === undefined || parsed.expo === undefined) {
      throw new Error('Hermes returned no price');
    }
    const raw = Number(parsed.price);
    const expo = Number(parsed.expo);
    return Math.round(raw * Math.pow(10, expo + 2));
  }
}
