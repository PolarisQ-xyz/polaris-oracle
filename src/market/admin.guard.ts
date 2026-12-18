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
