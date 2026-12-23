import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { EmailAuthController } from './email-auth.controller';
import { EmailAuthService } from './email-auth.service';
import { TradeRecorderService } from './trade-recorder.service';

function makeRes(): { cookie: jest.Mock; clearCookie: jest.Mock } {
  return { cookie: jest.fn(), clearCookie: jest.fn() };
}

function makeController(
  nodeEnv: string,
  sessionTtlSecs = 3600,
  session: { email: string } | null = null,
): EmailAuthController {
  const originalEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = nodeEnv;

  const emailAuth = {
    verifyCode: jest.fn().mockResolvedValue({ address: 'G...', sessionToken: 'jwt' }),
    requestCode: jest.fn().mockResolvedValue(undefined),
    verifySession: jest.fn().mockResolvedValue(session),
    logoutEverywhere: jest.fn().mockResolvedValue(undefined),
    exportPrivateKey: jest.fn(),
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

// ── #294: logout everywhere ──────────────────────────────────────────────────

describe('EmailAuthController logout everywhere', () => {
  it('normal logout only clears the cookie and does not revoke sessions', async () => {
    const ctrl = makeController('development', 3600, { email: 'a@b.com' });
    const res = makeRes();
    await ctrl.logout(res as unknown as Response);
    expect(res.clearCookie).toHaveBeenCalledWith('polaris_session', expect.any(Object));
    const emailAuth = (ctrl as unknown as { emailAuth: EmailAuthService }).emailAuth;
    expect(emailAuth.logoutEverywhere).not.toHaveBeenCalled();
  });

  it('logout everywhere bumps session version for the session email and clears the cookie', async () => {
    const ctrl = makeController('development', 3600, { email: 'a@b.com' });
    const res = makeRes();
    await ctrl.logout(res as unknown as Response, { everywhere: true });
    const emailAuth = (ctrl as unknown as { emailAuth: EmailAuthService }).emailAuth;
    expect(emailAuth.logoutEverywhere).toHaveBeenCalledWith('a@b.com');
    expect(res.clearCookie).toHaveBeenCalledWith('polaris_session', expect.any(Object));
  });

  it('logout everywhere without a valid session still clears the cookie', async () => {
    const ctrl = makeController('development', 3600, null);
    const res = makeRes();
    await ctrl.logout(res as unknown as Response, { everywhere: true });
    const emailAuth = (ctrl as unknown as { emailAuth: EmailAuthService }).emailAuth;
    expect(emailAuth.logoutEverywhere).not.toHaveBeenCalled();
    expect(res.clearCookie).toHaveBeenCalledWith('polaris_session', expect.any(Object));
  });
});

// ── #291/#292/#293: export-key step-up auth, caching headers, format ─────────

describe('EmailAuthController exportKey', () => {
  function makeExportController() {
    const emailAuth = {
      verifyCode: jest.fn(),
      requestCode: jest.fn(),
      verifySession: jest.fn().mockReturnValue({ email: 'a@b.com' }),
      exportPrivateKey: jest.fn().mockResolvedValue({
        privateKeyHex: 'ab'.repeat(32),
        walletAddress: 'G...',
        format: 'raw-p256-scalar-hex',
      }),
    } as unknown as EmailAuthService;

    const config = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key === 'sessionTtlSecs') return 3600;
        return undefined;
      }),
    } as unknown as ConfigService;

    const stellar = {} as unknown as StellarService;
    const activity = { record: jest.fn() } as unknown as AdminActivityRepository;

    const ctrl = new EmailAuthController(emailAuth, config, stellar, activity);
    return { ctrl, emailAuth };
  }

  function makeExportRes(): {
    cookie: jest.Mock;
    clearCookie: jest.Mock;
    setHeader: jest.Mock;
  } {
    return { cookie: jest.fn(), clearCookie: jest.fn(), setHeader: jest.fn() };
  }

  function makeReq(cookie?: string): { headers: Record<string, string> } {
    return { headers: cookie ? { cookie } : {} };
  }

  it('sets Cache-Control: no-store and Pragma: no-cache on the response', async () => {
    const { ctrl } = makeExportController();
    const res = makeExportRes();
    const req = makeReq('polaris_session=jwt');

    await ctrl.exportKey({ code: '123456' }, req as never, res as unknown as Response);

    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(res.setHeader).toHaveBeenCalledWith('Pragma', 'no-cache');
  });

  it('rejects a request with no code and never decrypts the key', async () => {
    const { ctrl, emailAuth } = makeExportController();
    const res = makeExportRes();
    const req = makeReq('polaris_session=jwt');

    await expect(
      ctrl.exportKey({} as never, req as never, res as unknown as Response),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(emailAuth.exportPrivateKey).not.toHaveBeenCalled();
  });

  it('rejects a request with a wrong code and never decrypts the key', async () => {
    const { ctrl, emailAuth } = makeExportController();
    (emailAuth.exportPrivateKey as jest.Mock).mockRejectedValue(
      new BadRequestException('Invalid or expired export code'),
    );
    const res = makeExportRes();
    const req = makeReq('polaris_session=jwt');

    await expect(
      ctrl.exportKey({ code: '000000' }, req as never, res as unknown as Response),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(emailAuth.exportPrivateKey).toHaveBeenCalledWith('a@b.com', '000000');
  });

  it('returns the key with a format field when the code is valid', async () => {
    const { ctrl } = makeExportController();
    const res = makeExportRes();
    const req = makeReq('polaris_session=jwt');

    const result = await ctrl.exportKey(
      { code: '123456' },
      req as never,
      res as unknown as Response,
    );

    expect(result).toEqual({
      privateKeyHex: 'ab'.repeat(32),
      walletAddress: 'G...',
      format: 'raw-p256-scalar-hex',
    });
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
