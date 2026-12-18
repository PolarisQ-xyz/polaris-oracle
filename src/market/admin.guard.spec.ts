import { ExecutionContext, HttpException, HttpStatus, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AdminGuard } from './admin.guard';

function makeContext(headers: Record<string, string>, ip = '127.0.0.1'): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ headers, ip }),
    }),
  } as unknown as ExecutionContext;
}

function makeConfig(adminApiKey: string | undefined) {
  return { get: () => adminApiKey } as unknown as ConfigService;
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
});
