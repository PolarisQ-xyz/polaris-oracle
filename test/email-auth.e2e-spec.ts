import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { MarketModule } from '../src/market/market.module';
import { EMAIL_SENDER } from '../src/market/email/email-sender.token';
import { StellarService } from '../src/market/stellar.service';
import { FaucetService } from '../src/market/faucet.service';

describe('Email auth (e2e)', () => {
  let app: INestApplication;
  let sentCodes: Array<{ to: string; code: string }> = [];

  beforeAll(async () => {
    process.env.MARKETS_DB_PATH = ':memory:';

    const moduleRef = await Test.createTestingModule({
      imports: [MarketModule],
    })
      .overrideProvider(EMAIL_SENDER)
      .useValue({
        sendLoginCode: async (to: string, code: string) => {
          sentCodes.push({ to, code });
        },
      })
      .overrideProvider(StellarService)
      .useValue({
        deployWallet: jest.fn().mockResolvedValue({ publicKey: 'GTESTPUBLICKEY' }),
      })
      .overrideProvider(FaucetService)
      .useValue({
        fund: jest.fn().mockResolvedValue(undefined),
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    sentCodes = [];
  });

  it('requests a code, verifies it, reads /me, and logs out', async () => {
    const email = 'e2e@example.com';

    await request(app.getHttpServer())
      .post('/auth/email/request')
      .send({ email })
      .expect(201);

    expect(sentCodes).toHaveLength(1);
    expect(sentCodes[0].to).toBe(email);
    const code = sentCodes[0].code;
    expect(code).toBeTruthy();

    const verifyRes = await request(app.getHttpServer())
      .post('/auth/email/verify')
      .send({ email, code })
      .expect(201);

    const setCookie = verifyRes.headers['set-cookie'];
    expect(setCookie).toBeDefined();
    const cookieHeader = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    expect(cookieHeader).toMatch(/HttpOnly/i);
    expect(cookieHeader).toMatch(/SameSite=/i);
    expect(cookieHeader).toMatch(/Secure/i);

    const cookie = cookieHeader.split(';')[0];

    const meRes = await request(app.getHttpServer())
      .get('/auth/email/me')
      .set('Cookie', cookie)
      .expect(200);
    expect(meRes.body.email).toBe(email);

    const logoutRes = await request(app.getHttpServer())
      .post('/auth/email/logout')
      .set('Cookie', cookie)
      .expect(201);

    const logoutCookie = logoutRes.headers['set-cookie'];
    expect(logoutCookie).toBeDefined();
    const logoutCookieHeader = Array.isArray(logoutCookie) ? logoutCookie[0] : logoutCookie;
    expect(logoutCookieHeader).toMatch(/Expires=Thu, 01 Jan 1970/i);

    await request(app.getHttpServer())
      .get('/auth/email/me')
      .set('Cookie', cookie)
      .expect(401);
  });
});
