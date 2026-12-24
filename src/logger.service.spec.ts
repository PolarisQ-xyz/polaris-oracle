import { AppLoggerService } from './logger.service';

describe('AppLoggerService', () => {
  const originalEnv = process.env.NODE_ENV;
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    process.env.NODE_ENV = 'production';
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  const lastJson = (spy: jest.SpyInstance): Record<string, unknown> =>
    JSON.parse(spy.mock.calls[spy.mock.calls.length - 1][0] as string);

  it('logs a message without context', () => {
    const logger = new AppLoggerService();
    logger.log('hello');
    expect(lastJson(logSpy)).toMatchObject({ level: 'log', message: 'hello' });
  });

  it('logs a message with context', () => {
    const logger = new AppLoggerService();
    logger.log('hello', 'Ctx');
    expect(lastJson(logSpy)).toMatchObject({ level: 'log', message: 'hello', context: 'Ctx' });
  });

  it('logs a message with a fields object', () => {
    const logger = new AppLoggerService();
    logger.log('hello', { userId: 42 });
    expect(lastJson(logSpy)).toMatchObject({ level: 'log', message: 'hello', userId: 42 });
  });

  it('warns with context and fields', () => {
    const logger = new AppLoggerService();
    logger.warn('careful', 'Ctx', { retries: 3 });
    expect(lastJson(errorSpy)).toMatchObject({
      level: 'warn',
      message: 'careful',
      context: 'Ctx',
      retries: 3,
    });
  });

  it('errors without context', () => {
    const logger = new AppLoggerService();
    logger.error('boom');
    expect(lastJson(errorSpy)).toMatchObject({ level: 'error', message: 'boom' });
  });

  it('errors with context', () => {
    const logger = new AppLoggerService();
    logger.error('boom', 'Ctx');
    expect(lastJson(errorSpy)).toMatchObject({ level: 'error', message: 'boom', context: 'Ctx' });
  });

  it('errors with a fields object', () => {
    const logger = new AppLoggerService();
    logger.error('boom', { code: 'E_FAIL' });
    expect(lastJson(errorSpy)).toMatchObject({ level: 'error', message: 'boom', code: 'E_FAIL' });
  });

  it('preserves the stack trace and context in JSON mode', () => {
    const logger = new AppLoggerService();
    const err = new Error('boom');
    logger.error('boom', err.stack, 'Ctx');
    const entry = lastJson(errorSpy);
    expect(entry).toMatchObject({ level: 'error', message: 'boom', context: 'Ctx' });
    expect(entry.stack).toBe(err.stack);
  });
});
