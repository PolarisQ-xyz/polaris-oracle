import { ExecutionContext, CallHandler, BadRequestException, NotFoundException } from '@nestjs/common';
import { of, throwError } from 'rxjs';
import { RequestLoggerInterceptor } from './request-logger.interceptor';

function makeContext(headers: Record<string, string> = {}, ip = '127.0.0.1'): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({
        method: 'GET',
        url: '/test',
        ip,
        headers,
        route: { path: '/test' },
      }),
      getResponse: () => ({ statusCode: 200 }),
    }),
  } as unknown as ExecutionContext;
}

function makeHandler(): CallHandler {
  return { handle: () => of({}) };
}

function makeErrorHandler(err: unknown): CallHandler {
  return { handle: () => throwError(() => err) };
}

describe('RequestLoggerInterceptor', () => {
  let interceptor: RequestLoggerInterceptor;
  let logLines: string[];
  let originalWrite: typeof process.stdout.write;
  let originalNodeEnv: string | undefined;

  beforeEach(() => {
    interceptor = new RequestLoggerInterceptor();
    logLines = [];
    originalWrite = process.stdout.write.bind(process.stdout);
    originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    // Capture structured log output.
    jest.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      logLines.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    jest.restoreAllMocks();
  });

  it('logs method, route, status and durationMs', (done) => {
    const ctx = makeContext();
    interceptor.intercept(ctx, makeHandler()).subscribe({
      complete: () => {
        expect(logLines.length).toBeGreaterThan(0);
        const entry = JSON.parse(logLines[0]);
        expect(entry.method).toBe('GET');
        expect(entry.route).toBe('/test');
        expect(entry.status).toBe(200);
        expect(typeof entry.durationMs).toBe('number');
        done();
      },
    });
  });

  it('never logs x-admin-key in the headers field', (done) => {
    const ctx = makeContext({ 'x-admin-key': 'supersecret', 'content-type': 'application/json' });
    interceptor.intercept(ctx, makeHandler()).subscribe({
      complete: () => {
        const raw = logLines.join('\n');
        expect(raw).not.toContain('supersecret');
        const entry = JSON.parse(logLines[0]);
        expect(entry.headers['x-admin-key']).toBeUndefined();
        expect(entry.headers['content-type']).toBe('application/json');
        done();
      },
    });
  });

  it('never logs cookie values', (done) => {
    const ctx = makeContext({ cookie: 'polaris_session=abc123; Path=/' });
    interceptor.intercept(ctx, makeHandler()).subscribe({
      complete: () => {
        const raw = logLines.join('\n');
        expect(raw).not.toContain('abc123');
        const entry = JSON.parse(logLines[0]);
        expect(entry.headers['cookie']).toBeUndefined();
        done();
      },
    });
  });

  it('drops arbitrary non-allowlisted headers such as x-secret-token', (done) => {
    const ctx = makeContext({
      'x-secret-token': 'topsecretvalue',
      'user-agent': 'jest-agent',
      'x-request-id': 'req-123',
    });
    interceptor.intercept(ctx, makeHandler()).subscribe({
      complete: () => {
        const raw = logLines.join('\n');
        expect(raw).not.toContain('topsecretvalue');
        const entry = JSON.parse(logLines[0]);
        expect(entry.headers['x-secret-token']).toBeUndefined();
        expect(entry.headers['user-agent']).toBe('jest-agent');
        expect(entry.headers['x-request-id']).toBe('req-123');
        done();
      },
    });
  });

  it('logs req.ip rather than the spoofable leftmost x-forwarded-for value', (done) => {
    // With trust proxy = 1, Express sets req.ip to the proxy-added address.
    const ctx = makeContext(
      { 'x-forwarded-for': '1.2.3.4, 203.0.113.42' },
      '203.0.113.42',
    );
    interceptor.intercept(ctx, makeHandler()).subscribe({
      complete: () => {
        const entry = JSON.parse(logLines[0]);
        expect(entry.ip).toBe('203.0.113.42');
        expect(entry.ip).not.toBe('1.2.3.4');
        expect(entry.xff).toBe('1.2.3.4, 203.0.113.42');
        done();
      },
    });
  });

  it('logs status 400 when a BadRequestException is thrown', (done) => {
    const ctx = makeContext();
    interceptor.intercept(ctx, makeErrorHandler(new BadRequestException('bad'))).subscribe({
      error: () => {
        const entry = JSON.parse(logLines[0]);
        expect(entry.status).toBe(400);
        expect(entry.level).toBe('error');
        done();
      },
    });
  });

  it('logs status 404 when a NotFoundException is thrown', (done) => {
    const ctx = makeContext();
    interceptor.intercept(ctx, makeErrorHandler(new NotFoundException('missing'))).subscribe({
      error: () => {
        const entry = JSON.parse(logLines[0]);
        expect(entry.status).toBe(404);
        expect(entry.level).toBe('error');
        done();
      },
    });
  });

  it('logs status 500 when a plain Error is thrown', (done) => {
    const ctx = makeContext();
    interceptor.intercept(ctx, makeErrorHandler(new Error('boom'))).subscribe({
      error: () => {
        const entry = JSON.parse(logLines[0]);
        expect(entry.status).toBe(500);
        expect(entry.level).toBe('error');
        done();
      },
    });
  });
});
