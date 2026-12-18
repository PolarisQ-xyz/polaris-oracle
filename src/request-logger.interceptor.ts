import {
  CallHandler,
  ExecutionContext,
  HttpException,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import type { Request, Response } from 'express';

/**
 * Logs one structured line per HTTP request: method, route pattern, status,
 * duration and client IP (`req.ip`, which respects the configured trust-proxy
 * hop count). The raw `X-Forwarded-For` chain is logged separately as `xff`
 * for forensics but is never used to derive `ip`. Request bodies are never
 * logged. Only an explicit allowlist of request headers is logged; all other
 * headers (including credentials such as `x-admin-key`, `cookie`,
 * `authorization`, `proxy-authorization`, `x-api-key`, `x-session`, etc.) are
 * dropped.
 *
 * Written as a NestJS interceptor rather than middleware so it has access to
 * the route pattern (`req.route.path`) the way controllers see it, not just
 * the raw URL — avoiding accidental high-cardinality log keys from dynamic
 * segments (e.g. `/markets/CXYZ` → `/markets/:id`).
 */
@Injectable()
export class RequestLoggerInterceptor implements NestInterceptor {
  private static readonly ALLOWED_HEADERS = new Set([
    'user-agent',
    'content-type',
    'content-length',
    'origin',
    'referer',
    'x-request-id',
  ]);

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<Request>();
    const res = context.switchToHttp().getResponse<Response>();
    const start = Date.now();

    const method = req.method;
    const url = req.url;
    const ip = this.clientIp(req);
    const xff = this.rawForwardedFor(req);

    // Only allowlisted headers are logged; everything else is dropped.
    const headers = this.safeHeaders(req);

    return next.handle().pipe(
      tap({
        next: () => {
          const durationMs = Date.now() - start;
          const route = (req.route as { path?: string } | undefined)?.path ?? url;
          const status = res.statusCode;
          if (process.env.NODE_ENV === 'production') {
            process.stdout.write(
              JSON.stringify({ level: 'log', ts: new Date().toISOString(), method, route, status, durationMs, ip, xff, headers }) + '\n',
            );
          } else {
            // Human-readable in dev.
            // eslint-disable-next-line no-console
            console.log(`[http] ${method} ${route} ${status} ${durationMs}ms ip=${ip}`);
          }
        },
        error: (err: unknown) => {
          const durationMs = Date.now() - start;
          const route = (req.route as { path?: string } | undefined)?.path ?? url;
          const status = err instanceof HttpException ? err.getStatus() : 500;
          if (process.env.NODE_ENV === 'production') {
            process.stdout.write(
              JSON.stringify({ level: 'error', ts: new Date().toISOString(), method, route, status, durationMs, ip, xff, headers, error: String(err) }) + '\n',
            );
          } else {
            // eslint-disable-next-line no-console
            console.error(`[http] ${method} ${route} ${status} ${durationMs}ms ip=${ip} error=${String(err)}`);
          }
        },
      }),
    );
  }

  private clientIp(req: Request): string {
    return req.ip ?? 'unknown';
  }

  /** Raw X-Forwarded-For chain, logged for forensics only (never trusted). */
  private rawForwardedFor(req: Request): string | undefined {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string') {
      return forwarded;
    }
    if (Array.isArray(forwarded)) {
      return forwarded.join(', ');
    }
    return undefined;
  }

  /** Returns a copy of the headers object containing only allowlisted headers. */
  private safeHeaders(req: Request): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      const lower = key.toLowerCase();
      if (!RequestLoggerInterceptor.ALLOWED_HEADERS.has(lower)) {
        continue;
      }
      if (typeof value === 'string') {
        out[key] = value;
      }
    }
    return out;
  }
}
