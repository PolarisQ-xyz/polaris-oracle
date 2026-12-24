import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'crypto';

const MAX_FAILURES = 5;
const LOCKOUT_MS = 15 * 60 * 1000;

@Injectable()
export class AdminGuard implements CanActivate {
  private readonly logger = new Logger(AdminGuard.name);
  private readonly failures = new Map<string, { count: number; lockedUntil: number }>();

  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const ip = this.extractIp(request);
    const path = request?.originalUrl ?? request?.url ?? request?.path ?? 'unknown';

    const now = Date.now();
    const entry = this.failures.get(ip);
    if (entry && entry.lockedUntil > now) {
      this.logger.warn(
        `Admin key lockout active for ip=${ip} path=${path} status=429 lockedUntil=${new Date(entry.lockedUntil).toISOString()}`,
      );
      throw new HttpException('Too Many Requests', HttpStatus.TOO_MANY_REQUESTS);
    }

    const expected = this.config.get<string>('ADMIN_API_KEY');
    const provided = request?.headers?.['x-admin-key'];

    if (!expected || typeof provided !== 'string' || !this.safeEqual(provided, expected)) {
      this.recordFailure(ip, path, now);
      this.logger.warn(`Admin key rejected for ip=${ip} path=${path} status=401`);
      throw new UnauthorizedException();
    }

    this.failures.delete(ip);
    return true;
  }

  private recordFailure(ip: string, path: string, now: number): void {
    const entry = this.failures.get(ip) ?? { count: 0, lockedUntil: 0 };
    entry.count += 1;
    if (entry.count >= MAX_FAILURES) {
      entry.lockedUntil = now + LOCKOUT_MS;
      entry.count = 0;
      this.logger.warn(
        `Admin key lockout triggered for ip=${ip} path=${path} lockedUntil=${new Date(entry.lockedUntil).toISOString()}`,
      );
    }
    this.failures.set(ip, entry);
  }

  private extractIp(request: any): string {
    const forwarded = request?.headers?.['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.length > 0) {
      return forwarded.split(',')[0].trim();
    }
    return request?.ip ?? request?.socket?.remoteAddress ?? 'unknown';
  }

  private safeEqual(a: string, b: string): boolean {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) {
      return false;
    }
    return timingSafeEqual(bufA, bufB);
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
