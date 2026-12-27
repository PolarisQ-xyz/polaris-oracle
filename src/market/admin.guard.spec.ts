import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AdminGuard } from './admin.guard';

function makeContext(headers: Record<string, string>): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ headers }),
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

  describe('brute force', () => {
    const from = (key: string, remoteAddress: string) =>
      ({
        switchToHttp: () => ({ getRequest: () => ({ headers: { 'x-admin-key': key }, socket: { remoteAddress } }) }),
      }) as unknown as ExecutionContext;
    const statusOf = (fn: () => unknown) => {
      try {
        fn();
        return 200;
      } catch (err) {
        return (err as { getStatus(): number }).getStatus();
      }
    };

    it('locks out an IP after 10 wrong keys, right key included, without affecting others', () => {
      const guard = new AdminGuard(makeConfig('secret'));
      for (let i = 0; i < 10; i++) expect(statusOf(() => guard.canActivate(from('wrong', '203.0.113.1')))).toBe(401);
      expect(statusOf(() => guard.canActivate(from('wrong', '203.0.113.1')))).toBe(429);
      expect(statusOf(() => guard.canActivate(from('secret', '203.0.113.1')))).toBe(429);
      expect(statusOf(() => guard.canActivate(from('secret', '203.0.113.2')))).toBe(200);
    });

    it('does not count successful calls', () => {
      const guard = new AdminGuard(makeConfig('secret'));
      for (let i = 0; i < 50; i++) expect(guard.canActivate(from('secret', '203.0.113.1'))).toBe(true);
    });
  });
});
