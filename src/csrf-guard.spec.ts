import { Body, Controller, Get, HttpCode, INestApplication, Post, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { IsObject, IsString } from 'class-validator';
import { createCsrfGuard } from './csrf-guard';

const ALLOWED = 'https://polaris.example';
const EVIL = 'https://evil.example';
const COOKIE = 'polaris_session=VICTIM';

class TradeDto {
  @IsString() contractId!: string;
  @IsString() function!: string;
  @IsObject() args!: Record<string, string>;
}

let calls = 0;

@Controller('wallet')
class FakeWalletController {
  @Post('submit')
  @HttpCode(200)
  submit() {
    calls += 1;
    return { ok: true };
  }
}

@Controller('auth/email')
class FakeEmailController {
  @Post('trade')
  trade(@Body() _dto: TradeDto) {
    calls += 1;
    return { ok: true };
  }

  @Post('logout')
  @HttpCode(200)
  logout() {
    calls += 1;
    return { ok: true };
  }

  @Post('verify')
  @HttpCode(200)
  verify() {
    calls += 1;
    return { ok: true };
  }

  @Get('me')
  me() {
    calls += 1;
    return { ok: true };
  }
}

/**
 * Boots a real Nest HTTP server wired like main.ts (global ValidationPipe,
 * credentialed CORS allowlist, then the CSRF guard), so these tests exercise
 * the same body parsing and middleware order production uses.
 */
describe('createCsrfGuard', () => {
  let app: INestApplication;
  let base: string;

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ controllers: [FakeEmailController, FakeWalletController] }).compile();
    app = mod.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    app.enableCors({ origin: [ALLOWED], credentials: true });
    app.use(createCsrfGuard([ALLOWED]));
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address() as { port: number };
    base = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    calls = 0;
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  const formBody = 'contractId=CAAA&function=transfer&args%5Bto%5D=GATTACKER&args%5Bamount%5D=1000000000';
  const jsonBody = JSON.stringify({ contractId: 'CAAA', function: 'buy', args: { amount: '1' } });

  async function post(path: string, headers: Record<string, string>, body?: string) {
    return fetch(`${base}${path}`, { method: 'POST', headers, body });
  }

  it('rejects the cross-site form POST attack (urlencoded, evil origin, victim cookie) before the handler runs', async () => {
    const res = await post(
      '/auth/email/trade',
      { origin: EVIL, cookie: COOKIE, 'content-type': 'application/x-www-form-urlencoded' },
      formBody,
    );
    expect(res.status).toBe(403);
    expect(calls).toBe(0);
  });

  it('rejects a text/plain POST from an evil origin (another preflight-free request type)', async () => {
    const res = await post('/auth/email/trade', { origin: EVIL, cookie: COOKIE, 'content-type': 'text/plain' }, jsonBody);
    expect(res.status).toBe(403);
    expect(calls).toBe(0);
  });

  it('rejects a cookie-bearing POST with no Origin header', async () => {
    const res = await post('/auth/email/trade', { cookie: COOKIE, 'content-type': 'application/json' }, jsonBody);
    expect(res.status).toBe(403);
    expect(calls).toBe(0);
  });

  it('rejects a form POST from the allowed origin too (content-type must be JSON)', async () => {
    const res = await post(
      '/auth/email/trade',
      { origin: ALLOWED, cookie: COOKIE, 'content-type': 'application/x-www-form-urlencoded' },
      formBody,
    );
    expect(res.status).toBe(403);
    expect(calls).toBe(0);
  });

  it('rejects an origin that only shares a prefix with an allowed one', async () => {
    const res = await post(
      '/auth/email/trade',
      { origin: `${ALLOWED}.evil.example`, cookie: COOKIE, 'content-type': 'application/json' },
      jsonBody,
    );
    expect(res.status).toBe(403);
    expect(calls).toBe(0);
  });

  it('lets the real frontend trade through (allowed origin, JSON, cookie)', async () => {
    const res = await post(
      '/auth/email/trade',
      { origin: ALLOWED, cookie: COOKIE, 'content-type': 'application/json; charset=utf-8' },
      jsonBody,
    );
    expect(res.status).toBe(201);
    expect(calls).toBe(1);
  });

  it('lets the frontend log out (allowed origin, JSON content-type, no body), as api.ts sends it', async () => {
    const res = await post('/auth/email/logout', { origin: ALLOWED, cookie: COOKIE, 'content-type': 'application/json' });
    expect(res.status).toBe(200);
    expect(calls).toBe(1);
  });

  it('does not touch requests without the session cookie outside /auth/email (passkey relay, admin API key, scripts)', async () => {
    const res = await post('/wallet/submit', { 'content-type': 'text/plain' });
    expect(res.status).toBe(200);
    expect(calls).toBe(1);
  });

  it('does not treat a differently named cookie as the session cookie', async () => {
    const res = await post('/wallet/submit', { cookie: 'xpolaris_session=1; other=2', origin: EVIL });
    expect(res.status).toBe(200);
  });

  it('blocks login CSRF: a cookieless cross-site form POST to /auth/email/verify', async () => {
    const res = await post(
      '/auth/email/verify',
      { origin: EVIL, 'content-type': 'application/x-www-form-urlencoded' },
      'email=attacker%40x.example&code=123456',
    );
    expect(res.status).toBe(403);
    expect(calls).toBe(0);
  });

  it('lets the frontend sign in (cookieless JSON POST to /auth/email/verify from the allowed origin)', async () => {
    const res = await post(
      '/auth/email/verify',
      { origin: ALLOWED, 'content-type': 'application/json' },
      JSON.stringify({ email: 'a@b.example', code: '123456' }),
    );
    expect(res.status).toBe(200);
    expect(calls).toBe(1);
  });

  it('blocks login CSRF on a case-varied path (Express routes case-insensitively)', async () => {
    const res = await post(
      '/AUTH/Email/verify',
      { origin: EVIL, 'content-type': 'application/x-www-form-urlencoded' },
      'email=attacker%40x.example&code=123456',
    );
    expect(res.status).toBe(403);
    expect(calls).toBe(0);
  });

  it('uses the same cookie name the controller sets', async () => {
    const src = await import('node:fs').then((fs) => fs.readFileSync(`${__dirname}/market/email-auth.controller.ts`, 'utf8'));
    expect(src).toMatch(/import \{ SESSION_COOKIE \} from '\.\.\/csrf-guard'/);
    expect(src).not.toMatch(/const SESSION_COOKIE\s*=/);
  });

  it('still detects the session cookie among several cookies', async () => {
    const res = await post(
      '/auth/email/trade',
      { origin: EVIL, cookie: `a=1; ${COOKIE}; b=2`, 'content-type': 'application/json' },
      jsonBody,
    );
    expect(res.status).toBe(403);
    expect(calls).toBe(0);
  });

  it('leaves safe methods alone, even cross-site with the cookie', async () => {
    const res = await fetch(`${base}/auth/email/me`, { headers: { origin: EVIL, cookie: COOKIE } });
    expect(res.status).toBe(200);
  });

  it('does not block the CORS preflight for the allowed origin', async () => {
    const res = await fetch(`${base}/auth/email/trade`, {
      method: 'OPTIONS',
      headers: { origin: ALLOWED, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(ALLOWED);
  });

  it('fails closed when no origins are configured', () => {
    const guard = createCsrfGuard([]);
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    guard(
      { method: 'POST', headers: { origin: ALLOWED, cookie: COOKIE, 'content-type': 'application/json' } } as never,
      res as never,
      next,
    );
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });
});
