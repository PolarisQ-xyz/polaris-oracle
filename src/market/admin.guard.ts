import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';

/**
 * Gates admin-only routes behind a shared `x-admin-key` header, compared
 * with a constant-time comparison to avoid a timing side-channel.
 *
 * Fails closed: if ADMIN_API_KEY is unset (misconfiguration), every admin
 * call is rejected rather than silently accepted.
 *
 * Throws `UnauthorizedException` (401) explicitly rather than returning
 * `false` — Nest's default for a bare `false` from `canActivate` is a 403
 * (Forbidden), which reads as "you're blocked regardless of credentials,"
 * not "this key is invalid." The admin dashboard's key-entry gate probes
 * this guard to decide whether to show the dashboard or a re-enter-key
 * screen, and needs the semantically correct status code to do that.
 */
/** After this many failed `x-admin-key` attempts from the same source within the window, further attempts are rejected until the lockout expires. */
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;

interface LockoutEntry {
  failures: number;
  lockedUntil: number;
}

/**
 * Product rate-limit tiers for partner/integrator API keys. The `anonymous`
 * tier matches today's unauthenticated limits so callers without a key see
 * no behavior change. Per-IP abuse limiters remain separate and untouched.
 */
export type ApiKeyTier = 'anonymous' | 'partner' | 'integrator';

export interface ApiKeyRateLimit {
  /** Requests allowed per window. */
  limit: number;
  /** Window length in milliseconds. */
  windowMs: number;
}

/** Default tier limits — identical to the current anonymous limits. */
export const DEFAULT_TIER_RATE_LIMITS: Record<ApiKeyTier, ApiKeyRateLimit> = {
  anonymous: { limit: 60, windowMs: 60_000 },
  partner: { limit: 600, windowMs: 60_000 },
  integrator: { limit: 3000, windowMs: 60_000 },
};

/**
 * Persistence shape for an API key. Backed by the `ApiKey` table in the
 * market module's database layer; the guard resolves a presented key to one
 * of these records and attaches its `tier` to the request context.
 */
export interface ApiKeyRecord {
  id: string;
  /** SHA-256 hex digest of the secret key material (never store raw keys). */
  keyHash: string;
  tier: ApiKeyTier;
  revokedAt?: Date | null;
}

/** Request context augmented with the resolved API key tier. */
export interface ApiKeyRequest extends Request {
  apiKeyTier?: ApiKeyTier;
  apiKeyId?: string;
}

/**
 * Resolves a presented API key to its persisted record. Implementations are
 * expected to look up the `ApiKey` table by the SHA-256 digest of the key.
 */
export interface ApiKeyStore {
  findByHash(keyHash: string): Promise<ApiKeyRecord | null>;
}

@Injectable()
export class AdminGuard implements CanActivate {
  /**
   * In-memory failure tracker keyed by client address. Process-local (not
   * shared across instances) — acceptable for this single-instance
   * deployment; a multi-instance deployment would want this backed by a
   * shared store instead.
   */
  private readonly lockouts = new Map<string, LockoutEntry>();

  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const expected = this.config.get<string>('adminApiKey');
    if (!expected) {
      throw new UnauthorizedException('admin API is not configured');
    }

    const request = context.switchToHttp().getRequest<Request>();
    const clientKey = request.ip ?? request.socket?.remoteAddress ?? 'unknown';
    const now = Date.now();
    const entry = this.lockouts.get(clientKey);
    if (entry && entry.lockedUntil > now) {
      throw new HttpException('too many failed admin key attempts, try again later', HttpStatus.TOO_MANY_REQUESTS);
    }

    const provided = request.headers['x-admin-key'];
    if (typeof provided !== 'string' || provided.length === 0) {
      this.recordFailure(clientKey, now);
      throw new UnauthorizedException('x-admin-key header is required');
    }

    if (!this.matchesAdminKey(expected, provided)) {
      this.recordFailure(clientKey, now);
      throw new UnauthorizedException('invalid admin key');
    }

    this.lockouts.delete(clientKey);
    return true;
  }

  private recordFailure(clientKey: string, now: number): void {
    const entry = this.lockouts.get(clientKey) ?? { failures: 0, lockedUntil: 0 };
    entry.failures += 1;
    if (entry.failures >= MAX_FAILED_ATTEMPTS) {
      entry.lockedUntil = now + LOCKOUT_MS;
      entry.failures = 0;
    }
    this.lockouts.set(clientKey, entry);
  }

  /**
   * Constant-time key comparison that does NOT branch on the two inputs'
   * raw lengths first — an early `expectedBuf.length !== providedBuf.length`
   * check (as this used to do) leaks the admin key's length to an attacker
   * who can observe which requests short-circuit vs. go through the full
   * `timingSafeEqual` call. Hashing both values to a fixed-size digest
   * before comparing removes that branch entirely: `timingSafeEqual` always
   * runs against two equal-length (32-byte) buffers regardless of what was
   * provided.
   */
  private matchesAdminKey(expected: string, provided: string): boolean {
    const expectedDigest = createHash('sha256').update(expected).digest();
    const providedDigest = createHash('sha256').update(provided).digest();
    return timingSafeEqual(expectedDigest, providedDigest);
  }
}

/**
 * Authenticates a partner/integrator API key from the `x-api-key` header,
 * resolves its tier from the `ApiKey` store, and attaches the tier to the
 * request context. Missing or invalid keys are rejected with 401.
 *
 * Callers without a key are not handled here — routes that allow anonymous
 * access should treat an absent tier as `anonymous`, whose limits match the
 * existing anonymous limits.
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(private readonly apiKeys: ApiKeyStore) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<ApiKeyRequest>();
    const provided = request.headers['x-api-key'];
    if (typeof provided !== 'string' || provided.length === 0) {
      throw new UnauthorizedException('x-api-key header is required');
    }

    const keyHash = createHash('sha256').update(provided).digest('hex');
    const record = await this.apiKeys.findByHash(keyHash);
    if (!record || record.revokedAt) {
      throw new UnauthorizedException('invalid API key');
    }

    request.apiKeyTier = record.tier;
    request.apiKeyId = record.id;
    return true;
  }
}

/**
 * Resolves the effective rate limit for a request based on its attached API
 * key tier, falling back to the anonymous tier (identical to today's limits)
 * when no key was presented.
 */
export function resolveRateLimit(tier?: ApiKeyTier): ApiKeyRateLimit {
  return DEFAULT_TIER_RATE_LIMITS[tier ?? 'anonymous'];
}
