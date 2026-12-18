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
