import configuration, {
  DEFAULT_FEED_CATALOG,
  parseEmailProvider,
  parseFeedCatalog,
} from './configuration';

describe('parseFeedCatalog', () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('returns the default catalog when FEED_CATALOG is unset', () => {
    const result = parseFeedCatalog(undefined);

    expect(result).toEqual(DEFAULT_FEED_CATALOG);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('returns a valid two-entry catalog verbatim', () => {
    const catalog = [
      { symbol: 'XLM/USD', hermesFeedId: 'abc123' },
      { symbol: 'BTC/USD', hermesFeedId: 'def456' },
    ];

    const result = parseFeedCatalog(JSON.stringify(catalog));

    expect(result).toEqual(catalog);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('falls back to the default catalog and warns on malformed JSON', () => {
    const result = parseFeedCatalog('{not valid json');

    expect(result).toEqual(DEFAULT_FEED_CATALOG);
    expect(warnSpy).toHaveBeenCalled();
  });

  it('falls back to the default catalog and warns when an entry is missing hermesFeedId', () => {
    const catalog = [
      { symbol: 'XLM/USD', hermesFeedId: 'abc123' },
      { symbol: 'BTC/USD' },
    ];

    const result = parseFeedCatalog(JSON.stringify(catalog));

    expect(result).toEqual(DEFAULT_FEED_CATALOG);
    expect(warnSpy).toHaveBeenCalled();
  });

  it('falls back to the default catalog and warns on non-array JSON', () => {
    const result = parseFeedCatalog(JSON.stringify({ symbol: 'XLM/USD', hermesFeedId: 'abc123' }));

    expect(result).toEqual(DEFAULT_FEED_CATALOG);
    expect(warnSpy).toHaveBeenCalled();
  });
});

describe('assertProductionReady', () => {
  const baseEnv = {
    NODE_ENV: 'production',
    APP_ORIGIN: 'https://app.example.com',
    JWT_SECRET: 'a-very-long-secret-value-for-tests',
    CORS_ORIGINS: 'https://app.example.com',
    EMAIL_PROVIDER: 'smtp',
    ADMIN_API_KEY: 'admin-key',
    EMAIL_WALLET_RP_ID: 'app.example.com',
  };

  const loadConfig = (overrides: Record<string, string | undefined>) => {
    jest.resetModules();
    const original = { ...process.env };
    Object.assign(process.env, baseEnv, overrides);
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { assertProductionReady } = require('./configuration');
      return assertProductionReady;
    } finally {
      process.env = original;
    }
  };

  it('passes with a valid production configuration', () => {
    const assertProductionReady = loadConfig({});

    expect(() => assertProductionReady()).not.toThrow();
  });

  it('fails when EMAIL_PROVIDER is console in production', () => {
    const assertProductionReady = loadConfig({ EMAIL_PROVIDER: 'console' });

    expect(() => assertProductionReady()).toThrow(/EMAIL_PROVIDER/);
  });

  it('allows console email in production when ALLOW_CONSOLE_EMAIL_IN_PRODUCTION=true', () => {
    const assertProductionReady = loadConfig({
      EMAIL_PROVIDER: 'console',
      ALLOW_CONSOLE_EMAIL_IN_PRODUCTION: 'true',
    });

    expect(() => assertProductionReady()).not.toThrow();
  });

  it('fails when ADMIN_API_KEY is empty in production', () => {
    const assertProductionReady = loadConfig({ ADMIN_API_KEY: '' });

    expect(() => assertProductionReady()).toThrow(/ADMIN_API_KEY/);
  });

  it('fails when EMAIL_WALLET_RP_ID is localhost in production', () => {
    const assertProductionReady = loadConfig({ EMAIL_WALLET_RP_ID: 'localhost' });

    expect(() => assertProductionReady()).toThrow(/EMAIL_WALLET_RP_ID/);
  });
});
