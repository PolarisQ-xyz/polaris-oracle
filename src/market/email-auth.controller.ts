import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpException,
  HttpStatus,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { EmailAuthService } from './email-auth.service';
import { TradeActivityRecorder } from './trade-activity-recorder.service';
import { RequestEmailCodeDto } from './dto/request-email-code.dto';
import { VerifyEmailCodeDto } from './dto/verify-email-code.dto';
import { EmailTradeDto } from './dto/email-trade.dto';
import { ExportKeyDto } from './dto/export-key.dto';
import { messageOf } from './email-auth.message';
import { SlidingWindowLimiter } from './sliding-window-limiter';

const SESSION_COOKIE = 'polaris_session';
const EMAIL_TRADE_WINDOW_MS = 60_000;
const DEFAULT_EMAIL_TRADE_MAX_PER_MINUTE = 10;

/**
 * The email-login counterpart to `WalletController`'s passkey endpoints —
 * see `EmailAuthService`'s doc comment for why this exists and how it maps
 * onto the same on-chain wallet/relay machinery. The session is an
 * httpOnly cookie (never touched by frontend JS, so an XSS bug can't steal
 * it the way reading a token out of `localStorage` would allow) carrying a
 * signed JWT — stateless, no server-side session store needed beyond the
 * `email_wallets` row `trade` looks up to find the custodial key.
 */
@Controller('auth/email')
export class EmailAuthController {
  private readonly tradeLimiter = new SlidingWindowLimiter(EMAIL_TRADE_WINDOW_MS);

  constructor(
    private readonly emailAuth: EmailAuthService,
    private readonly config: ConfigService,
    private readonly tradeRecorder: TradeActivityRecorder,
  ) {}

  @Post('request')
  @HttpCode(200)
  async request(@Body() dto: RequestEmailCodeDto) {
    try {
      await this.emailAuth.requestCode(dto.email);
    } catch (err) {
      throw new BadRequestException(messageOf(err));
    }
    return { sent: true };
  }

  @Post('verify')
  async verify(@Body() dto: VerifyEmailCodeDto, @Res({ passthrough: true }) res: Response) {
    let result: { address: string; sessionToken: string };
    try {
      result = await this.emailAuth.verifyCode(dto.email, dto.code);
    } catch (err) {
      throw new BadRequestException(messageOf(err));
    }
    res.cookie(SESSION_COOKIE, result.sessionToken, this.cookieOptions());
    return { address: result.address };
  }

  /**
   * Clears the session cookie. With `?everywhere=true` (or `{ everywhere: true }`
   * in the body) it also bumps the wallet's `session_version`, invalidating every
   * session token previously issued for that email — not just this browser's.
   */
  @Post('logout')
  @HttpCode(200)
  async logout(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Query('everywhere') everywhereQuery?: string,
    @Body() body?: { everywhere?: boolean },
  ) {
    const everywhere =
      everywhereQuery === 'true' || everywhereQuery === '1' || body?.everywhere === true;
    if (everywhere) {
      const session = this.emailAuth.verifySession(readCookie(req, SESSION_COOKIE));
      if (session) {
        await this.emailAuth.logoutEverywhere(session.email);
      }
    }
    res.clearCookie(SESSION_COOKIE, this.cookieOptions());
    return { ok: true };
  }

  /** Lets the frontend check "am I already signed in via email" on load, without re-sending a code. */
  @Get('me')
  me(@Req() req: Request) {
    const session = this.emailAuth.verifySession(readCookie(req, SESSION_COOKIE));
    if (!session) {
      throw new UnauthorizedException('session not found or expired');
    }
    return { email: session.email, address: session.address };
  }

  @Post('trade')
  async trade(@Req() req: Request, @Body() dto: EmailTradeDto) {
    const session = this.emailAuth.verifySession(readCookie(req, SESSION_COOKIE));
    if (!session) {
      throw new UnauthorizedException('session not found or expired — sign in again before trading');
    }
    const maxPerMinute =
      this.config.get<number>('emailTradeMaxPerMinute') ?? DEFAULT_EMAIL_TRADE_MAX_PER_MINUTE;
    if (!this.tradeLimiter.tryConsume(session.email, maxPerMinute)) {
      throw new HttpException(
        'email trade rate limit exceeded — try again shortly',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    let result: { txHash: string; walletAddress: string };
    try {
      result = await this.emailAuth.signAndSubmitTrade(session.email, dto.contractId, dto.function, dto.args, dto.contractKind);
    } catch (err) {
      throw new BadRequestException(messageOf(err));
    }
    // Best-effort admin-dashboard logging, fire-and-forget (see TradeActivityRecorder).
    this.tradeRecorder.recordTrade({
      contractId: dto.contractId,
      function: dto.function,
      args: dto.args,
      contractKind: dto.contractKind,
      walletAddress: result.walletAddress,
      txHash: result.txHash,
      source: 'email',
    });
    return { txHash: result.txHash };
  }

  /**
   * POST /email/export-key/request — sends a fresh, export-purpose OTP to the
   * signed-in session's email address. The code is purpose-scoped, so a login
   * code cannot be replayed here (issue #291).
   */
  @Post('export-key/request')
  @HttpCode(200)
  async requestExportKeyCode(@Req() req: Request) {
    const session = this.emailAuth.verifySession(readCookie(req, SESSION_COOKIE));
    if (!session) {
      throw new UnauthorizedException('not signed in');
    }
    try {
      await this.emailAuth.requestExportCode(session.email);
    } catch (err) {
      throw new BadRequestException(messageOf(err));
    }
    return { sent: true };
  }

  /**
   * POST /email/export-key — re-authenticated custodial key export (issue #183).
   *
   * Requires a valid session cookie AND a fresh, unexpired, export-purpose OTP
   * supplied as `{ code }` (requested via POST /email/export-key/request). A
   * login OTP is rejected. Rate-limited to 3 requests per hour; every export is
   * audit-logged and triggers a notification email (issue #291).
   *
   * Returns the secp256r1 private key as a raw 32-byte scalar encoded as hex
   * (`format: 'raw-p256-scalar-hex'`), not a SEC1 DER key (issue #293).
   * Responses are marked non-cacheable (issue #292).
   */
  @Post('export-key')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Header('Pragma', 'no-cache')
  async exportKey(@Req() req: Request, @Body() dto: ExportKeyDto) {
    const session = this.emailAuth.verifySession(readCookie(req, SESSION_COOKIE));
    if (!session) {
      throw new UnauthorizedException('not signed in');
    }
    let result: { privateKeyHex: string; walletAddress: string; format: string };
    try {
      result = await this.emailAuth.exportPrivateKey(session.email, dto.code);
    } catch (err) {
      throw new BadRequestException(messageOf(err));
    }
    return result;
  }

  private cookieOptions() {
    return {
      httpOnly: true,
      secure: this.config.get<boolean>('cookieSecure')!,
      sameSite: this.config.get<'none' | 'lax' | 'strict'>('cookieSameSite')!,
      maxAge: this.config.get<number>('sessionTtlSecs')! * 1000,
      path: '/',
    };
  }
}

function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      const raw = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        // A malformed percent-encoding (e.g. a stray/tampered cookie) must
        // not 500 the request — treat it as "no session cookie" instead.
        return undefined;
      }
    }
  }
  return undefined;
}
