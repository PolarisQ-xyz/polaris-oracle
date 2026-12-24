import { BadRequestException } from '@nestjs/common';

/**
 * Mirrors the bounds enforced by `contracts/market::initialize` so that a
 * market-creation payload can be dry-run validated without deploying a
 * contract or submitting a transaction.
 */
export const MARKET_VALIDATION_BOUNDS = {
  feeBpsMin: 0,
  feeBpsMax: 1000,
  minLiquidity: 1n,
  maxLiquidity: 1_000_000_000_000n,
  minExpirySecondsFromNow: 60,
  maxExpirySecondsFromNow: 60 * 60 * 24 * 365 * 10,
} as const;

export interface MarketValidationInput {
  feeBps?: number;
  expiry?: number | string | Date;
  liquidity?: number | string | bigint;
  [key: string]: unknown;
}

export interface MarketValidationResult {
  ok: boolean;
  errors: string[];
}

function toBigInt(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return BigInt(Math.trunc(value));
  }
  if (typeof value === 'string' && value.trim() !== '') {
    try {
      return BigInt(value.trim());
    } catch {
      return null;
    }
  }
  return null;
}

function toExpirySeconds(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber)) return Math.trunc(asNumber);
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return Math.floor(parsed / 1000);
  }
  return null;
}

/**
 * Replicates the checks performed by `contracts/market::initialize`.
 * Returns a structured result instead of throwing so callers can report
 * every failure at once.
 */
export function validateMarketCreation(
  input: MarketValidationInput,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): MarketValidationResult {
  const errors: string[] = [];

  const feeBps = input.feeBps;
  if (typeof feeBps !== 'number' || !Number.isInteger(feeBps)) {
    errors.push('feeBps must be an integer');
  } else if (
    feeBps < MARKET_VALIDATION_BOUNDS.feeBpsMin ||
    feeBps > MARKET_VALIDATION_BOUNDS.feeBpsMax
  ) {
    errors.push(
      `feeBps must be between ${MARKET_VALIDATION_BOUNDS.feeBpsMin} and ${MARKET_VALIDATION_BOUNDS.feeBpsMax}`,
    );
  }

  const expiry = toExpirySeconds(input.expiry);
  if (expiry === null) {
    errors.push('expiry must be a valid timestamp');
  } else {
    const delta = expiry - nowSeconds;
    if (delta < MARKET_VALIDATION_BOUNDS.minExpirySecondsFromNow) {
      errors.push(
        `expiry must be at least ${MARKET_VALIDATION_BOUNDS.minExpirySecondsFromNow} seconds in the future`,
      );
    } else if (delta > MARKET_VALIDATION_BOUNDS.maxExpirySecondsFromNow) {
      errors.push(
        `expiry must be at most ${MARKET_VALIDATION_BOUNDS.maxExpirySecondsFromNow} seconds in the future`,
      );
    }
  }

  const liquidity = toBigInt(input.liquidity);
  if (liquidity === null) {
    errors.push('liquidity must be a valid integer amount');
  } else if (liquidity < MARKET_VALIDATION_BOUNDS.minLiquidity) {
    errors.push(
      `liquidity must be at least ${MARKET_VALIDATION_BOUNDS.minLiquidity.toString()}`,
    );
  } else if (liquidity > MARKET_VALIDATION_BOUNDS.maxLiquidity) {
    errors.push(
      `liquidity must be at most ${MARKET_VALIDATION_BOUNDS.maxLiquidity.toString()}`,
    );
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Convenience wrapper for controller use: throws a BadRequestException with
 * the collected validation errors when the payload would fail on-chain.
 */
export function assertValidMarketCreation(
  input: MarketValidationInput,
): MarketValidationResult {
  const result = validateMarketCreation(input);
  if (!result.ok) {
    throw new BadRequestException({
      ok: false,
      errors: result.errors,
    });
  }
  return result;
}
