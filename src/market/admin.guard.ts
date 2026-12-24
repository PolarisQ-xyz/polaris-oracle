import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'crypto';

const MAX_FAILURES = 5;
const LOCKOUT_MS = 15 * 60 * 1000;

interface LockoutEntry {
  failures: number;
  firstFailureAt: number;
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
  private readonly lockouts = new Map<string, LockoutEntry>();

  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const ip: string = request.ip ?? request.socket?.remoteAddress ?? 'unknown';
    const now = Date.now();

    this.sweep(now);

    const entry = this.lockouts.get(ip);
    if (entry && entry.lockedUntil > now) {
      throw new HttpException('Too many failed attempts', HttpStatus.TOO_MANY_REQUESTS);
    }

    const expected = this.config.get<string>('ADMIN_API_KEY');
    const provided = request.headers?.['x-admin-key'];

    if (!expected || typeof provided !== 'string' || !this.keysMatch(expected, provided)) {
      this.recordFailure(ip, now);
      throw new UnauthorizedException();
    }

    this.lockouts.delete(ip);
    return true;
  }

  private keysMatch(expected: string, provided: string): boolean {
    const a = Buffer.from(expected);
    const b = Buffer.from(provided);
    if (a.length !== b.length) {
      return false;
    }
    return timingSafeEqual(a, b);
  }

  private recordFailure(ip: string, now: number): void {
    const existing = this.lockouts.get(ip);
    const expired = !existing || now - existing.firstFailureAt > LOCKOUT_MS;
    const failures = expired ? 1 : existing.failures + 1;
    const firstFailureAt = expired ? now : existing.firstFailureAt;
    const lockedUntil = failures >= MAX_FAILURES ? now + LOCKOUT_MS : 0;
    this.lockouts.set(ip, { failures, firstFailureAt, lockedUntil });
  }

  private sweep(now: number): void {
    for (const [ip, entry] of this.lockouts) {
      const windowExpired = now - entry.firstFailureAt > LOCKOUT_MS;
      const lockoutExpired = entry.lockedUntil <= now;
      if (windowExpired && lockoutExpired) {
        this.lockouts.delete(ip);
      }
    }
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
