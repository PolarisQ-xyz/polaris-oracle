import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AdminGuard } from './admin.guard';

function makeContext(headers: Record<string, string>, ip = '1.2.3.4', path = '/admin'): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ headers, ip, originalUrl: path }),
    }),
  } as unknown as ExecutionContext;
}

function makeConfig(adminApiKey: string | undefined) {
  return { get: () => adminApiKey } as unknown as ConfigService;
}

describe('AdminGuard', () => {
  it('rejects every call when ADMIN_API_KEY is unset (fails closed), with 401 semantics', () => {
    const guard = new AdminGuard(makeConfig(undefined));
    expect(() => guard.canActivate(makeContext({ 'x-admin-key': 'anything' }))).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(makeContext({}))).toThrow(UnauthorizedException);
  });

  it('rejects a missing header with 401, not 403', () => {
    const guard = new AdminGuard(makeConfig('secret'));
    expect(() => guard.canActivate(makeContext({}))).toThrow(UnauthorizedException);
  });

  it('rejects a wrong key', () => {
    const guard = new AdminGuard(makeConfig('secret'));
    expect(() => guard.canActivate(makeContext({ 'x-admin-key': 'wrong' }))).toThrow(UnauthorizedException);
  });

  it('rejects a key of different length without throwing a non-Nest error', () => {
    const guard = new AdminGuard(makeConfig('secret'));
    expect(() => guard.canActivate(makeContext({ 'x-admin-key': 'sec' }))).toThrow(UnauthorizedException);
  });

  it('accepts the correct key', () => {
    const guard = new AdminGuard(makeConfig('secret'));
    expect(guard.canActivate(makeContext({ 'x-admin-key': 'secret' }))).toBe(true);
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
