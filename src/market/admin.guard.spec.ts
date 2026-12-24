import { ExecutionContext, HttpException, HttpStatus, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AdminGuard } from './admin.guard';

function makeContext(headers: Record<string, string>, ip = '1.2.3.4', path = '/admin'): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ headers, ip, originalUrl: path }),
    }),
  } as unknown as ExecutionContext;
}

  function makeContext(ip: string, headers: Record<string, string | undefined> = {}): ExecutionContext {
    const request = { ip, headers, socket: { remoteAddress: ip } };
    return {
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
  }

describe('AdminGuard', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('rejects every call when ADMIN_API_KEY is unset (fails closed), with 401 semantics', () => {
    const guard = new AdminGuard(makeConfig(undefined));
    expect(() => guard.canActivate(makeContext({ 'x-admin-key': 'anything' }))).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(makeContext({}))).toThrow(UnauthorizedException);
  });

  it('rejects when the x-admin-key header is missing', () => {
    const guard = makeGuard();
    expect(() => guard.canActivate(makeContext('1.1.1.1'))).toThrow(UnauthorizedException);
  });

  it('rejects a wrong key', () => {
    const guard = makeGuard();
    expect(() => guard.canActivate(makeContext('1.1.1.1', { 'x-admin-key': 'wrong' }))).toThrow(
      UnauthorizedException,
    );
  });

  it('rejects a key of a different length', () => {
    const guard = makeGuard();
    expect(() => guard.canActivate(makeContext('1.1.1.1', { 'x-admin-key': 'short' }))).toThrow(
      UnauthorizedException,
    );
  });

  it('accepts the correct key', () => {
    const guard = makeGuard();
    expect(guard.canActivate(makeContext('1.1.1.1', { 'x-admin-key': ADMIN_KEY }))).toBe(true);
  });

  it('locks the IP and returns 429 on the 5th failed attempt', () => {
    const guard = makeGuard();
    const ctx = () => makeContext('2.2.2.2', { 'x-admin-key': 'wrong' });
    for (let i = 0; i < 4; i += 1) {
      expect(() => guard.canActivate(ctx())).toThrow(UnauthorizedException);
    }
    expect(() => guard.canActivate(ctx())).toThrow(UnauthorizedException);
    try {
      guard.canActivate(ctx());
      fail('expected lockout');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpException);
      expect((err as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    }
  });

  it('returns 429 for a locked IP even with the correct key', () => {
    const guard = makeGuard();
    for (let i = 0; i < 5; i += 1) {
      expect(() => guard.canActivate(makeContext('3.3.3.3', { 'x-admin-key': 'wrong' }))).toThrow(
        UnauthorizedException,
      );
    }
    try {
      guard.canActivate(makeContext('3.3.3.3', { 'x-admin-key': ADMIN_KEY }));
      fail('expected lockout');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpException);
      expect((err as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    }
  });

  it('expires the lockout after LOCKOUT_MS', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2024-01-01T00:00:00Z'));
    const guard = makeGuard();
    for (let i = 0; i < 5; i += 1) {
      expect(() => guard.canActivate(makeContext('4.4.4.4', { 'x-admin-key': 'wrong' }))).toThrow(
        UnauthorizedException,
      );
    }
    expect(() => guard.canActivate(makeContext('4.4.4.4', { 'x-admin-key': ADMIN_KEY }))).toThrow(
      HttpException,
    );
    jest.advanceTimersByTime(LOCKOUT_MS + 1);
    expect(guard.canActivate(makeContext('4.4.4.4', { 'x-admin-key': ADMIN_KEY }))).toBe(true);
  });

  it('clears the failure counter after a successful authentication', () => {
    const guard = makeGuard();
    for (let i = 0; i < 4; i += 1) {
      expect(() => guard.canActivate(makeContext('5.5.5.5', { 'x-admin-key': 'wrong' }))).toThrow(
        UnauthorizedException,
      );
    }
    expect(guard.canActivate(makeContext('5.5.5.5', { 'x-admin-key': ADMIN_KEY }))).toBe(true);
    for (let i = 0; i < 4; i += 1) {
      expect(() => guard.canActivate(makeContext('5.5.5.5', { 'x-admin-key': 'wrong' }))).toThrow(
        UnauthorizedException,
      );
    }
    expect(guard.canActivate(makeContext('5.5.5.5', { 'x-admin-key': ADMIN_KEY }))).toBe(true);
  });

  it('tracks different IPs independently', () => {
    const guard = makeGuard();
    for (let i = 0; i < 5; i += 1) {
      expect(() => guard.canActivate(makeContext('6.6.6.6', { 'x-admin-key': 'wrong' }))).toThrow(
        UnauthorizedException,
      );
    }
    expect(() => guard.canActivate(makeContext('6.6.6.6', { 'x-admin-key': ADMIN_KEY }))).toThrow(
      HttpException,
    );
    expect(guard.canActivate(makeContext('7.7.7.7', { 'x-admin-key': ADMIN_KEY }))).toBe(true);
  });

  it('locks out after repeated failures with 429', () => {
    const guard = new AdminGuard(makeConfig('secret'));
    for (let i = 0; i < 5; i++) {
      expect(() => guard.canActivate(makeContext({ 'x-admin-key': 'wrong' }))).toThrow(UnauthorizedException);
    }
    expect(() => guard.canActivate(makeContext({ 'x-admin-key': 'wrong' }))).toThrow(HttpException);
    try {
      guard.canActivate(makeContext({ 'x-admin-key': 'wrong' }));
    } catch (err) {
      expect((err as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    }
  });

  it('does not count failures older than the window toward a lockout', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2024-01-01T00:00:00Z'));
    const guard = new AdminGuard(makeConfig('secret'));

    for (let i = 0; i < 4; i++) {
      expect(() => guard.canActivate(makeContext({ 'x-admin-key': 'wrong' }))).toThrow(UnauthorizedException);
    }

    jest.advanceTimersByTime(16 * 60 * 1000);

    expect(() => guard.canActivate(makeContext({ 'x-admin-key': 'wrong' }))).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(makeContext({ 'x-admin-key': 'wrong' }))).toThrow(UnauthorizedException);
  });

  it('removes expired lockout entries so the map shrinks', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2024-01-01T00:00:00Z'));
    const guard = new AdminGuard(makeConfig('secret'));
    const lockouts = (guard as unknown as { lockouts: Map<string, unknown> }).lockouts;

    for (let i = 0; i < 10; i++) {
      expect(() => guard.canActivate(makeContext({ 'x-admin-key': 'wrong' }, `10.0.0.${i}`))).toThrow(
        UnauthorizedException,
      );
    }
    expect(lockouts.size).toBe(10);

    jest.advanceTimersByTime(16 * 60 * 1000);

    expect(guard.canActivate(makeContext({ 'x-admin-key': 'secret' }, '10.0.0.99'))).toBe(true);
    expect(lockouts.size).toBe(0);
  });

  it('logs a warn line with IP, route and status 401 on a wrong key (never the key)', () => {
    const guard = new AdminGuard(makeConfig('secret'));
    const warnSpy = jest.spyOn((guard as any).logger, 'warn').mockImplementation(() => undefined);
    expect(() => guard.canActivate(makeContext({ 'x-admin-key': 'wrong' }, '9.9.9.9', '/admin/users'))).toThrow(
      UnauthorizedException,
    );
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('ip=9.9.9.9'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('path=/admin/users'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('status=401'));
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('wrong'));
  });

  it('logs a warn line with the lockout expiry when a lockout is triggered', () => {
    const guard = new AdminGuard(makeConfig('secret'));
    const warnSpy = jest.spyOn((guard as any).logger, 'warn').mockImplementation(() => undefined);
    for (let i = 0; i < 5; i += 1) {
      expect(() => guard.canActivate(makeContext({ 'x-admin-key': 'wrong' }, '8.8.8.8', '/admin'))).toThrow(
        UnauthorizedException,
      );
    }
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('lockout triggered'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('ip=8.8.8.8'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('lockedUntil='));
  });
});
