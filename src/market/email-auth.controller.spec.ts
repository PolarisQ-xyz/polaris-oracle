import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { EmailAuthController } from './email-auth.controller';
import { EmailAuthService } from './email-auth.service';
import { TradeRecorderService } from './trade-recorder.service';

function makeRes(): { cookie: jest.Mock; clearCookie: jest.Mock } {
  return { cookie: jest.fn(), clearCookie: jest.fn() };
}

function makeController(nodeEnv: string, sessionTtlSecs = 3600): EmailAuthController {
  const originalEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = nodeEnv;

  const emailAuth = {
    verifyCode: jest.fn().mockResolvedValue({ address: 'G...', sessionToken: 'jwt' }),
    requestCode: jest.fn().mockResolvedValue(undefined),
    verifySession: jest.fn(),
    signAndSubmitTrade: jest.fn(),
  } as unknown as EmailAuthService;

  const config = {
    get: jest.fn().mockImplementation((key: string) => {
      if (key === 'sessionTtlSecs') return sessionTtlSecs;
      return undefined;
    }),
  } as unknown as ConfigService;

  const tradeRecorder = { recordTrade: jest.fn() } as unknown as TradeRecorderService;

  const ctrl = new EmailAuthController(emailAuth, config, tradeRecorder);
  process.env.NODE_ENV = originalEnv;
  return ctrl;
}

// ── #174: session cookie options ─────────────────────────────────────────────

describe('EmailAuthController cookie options', () => {
  it('verify sets polaris_session with httpOnly: true in dev mode', async () => {
    const ctrl = makeController('development');
    const res = makeRes();
    await ctrl.verify({ email: 'a@b.com', code: '123456' }, res as unknown as Response);
    expect(res.cookie).toHaveBeenCalledWith(
      'polaris_session',
      'jwt',
      expect.objectContaining({ httpOnly: true, path: '/' }),
    );
  });

  it('verify sets correct maxAge from sessionTtlSecs', async () => {
    const ctrl = makeController('development', 1800);
    const res = makeRes();
    await ctrl.verify({ email: 'a@b.com', code: '123456' }, res as unknown as Response);
    const opts = res.cookie.mock.calls[0][2];
    expect(opts.maxAge).toBe(1800 * 1000);
  });

  it('production mode sets secure: true and sameSite: none', async () => {
    const ctrl = makeController('production');
    const res = makeRes();
    await ctrl.verify({ email: 'a@b.com', code: '123456' }, res as unknown as Response);
    const opts = res.cookie.mock.calls[0][2];
    expect(opts.secure).toBe(true);
    expect(opts.sameSite).toBe('none');
  });

  it('dev mode sets secure: false and sameSite: lax', async () => {
    const ctrl = makeController('development');
    const res = makeRes();
    await ctrl.verify({ email: 'a@b.com', code: '123456' }, res as unknown as Response);
    const opts = res.cookie.mock.calls[0][2];
    expect(opts.secure).toBe(false);
    expect(opts.sameSite).toBe('lax');
  });

  it('logout calls clearCookie with the same options as verify', async () => {
    const ctrl = makeController('production', 3600);
    const verifyRes = makeRes();
    await ctrl.verify({ email: 'a@b.com', code: '123456' }, verifyRes as unknown as Response);
    const verifyOpts = verifyRes.cookie.mock.calls[0][2];

    const logoutRes = makeRes();
    ctrl.logout(logoutRes as unknown as Response);
    expect(logoutRes.clearCookie).toHaveBeenCalledWith('polaris_session', verifyOpts);
  });
});

// ── #274: trade() response shape ─────────────────────────────────────────────

describe('EmailAuthController trade', () => {
  it('returns txHash and records the trade', async () => {
    const ctrl = makeController('development');
    const emailAuth = (ctrl as unknown as { emailAuth: EmailAuthService }).emailAuth;
    const tradeRecorder = (ctrl as unknown as { tradeRecorder: TradeRecorderService }).tradeRecorder;

    (emailAuth.verifySession as jest.Mock).mockResolvedValue({ address: 'GABC' });
    (emailAuth.signAndSubmitTrade as jest.Mock).mockResolvedValue({
      txHash: 'tx-123',
      walletAddress: 'GABC',
    });

    const res = await ctrl.trade(
      { amount: '10', asset: 'XLM' } as never,
      'session-token',
    );

    expect(res).toEqual({ txHash: 'tx-123' });
    expect(tradeRecorder.recordTrade).toHaveBeenCalledWith(
      expect.objectContaining({
        txHash: 'tx-123',
        walletAddress: 'GABC',
      }),
    );
  });
});
