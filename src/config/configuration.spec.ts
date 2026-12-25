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

describe('configuration factory NODE_ENV timing', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
    jest.resetModules();
  });

  it('computes isProduction when the factory runs, not at import time', () => {
    process.env.NODE_ENV = 'development';
    jest.resetModules();

    // Import while NODE_ENV is development; isProduction must not be frozen here.
    const configModule = require('./configuration');
    const factory = configModule.default ?? configModule;

    // Flip NODE_ENV after import, simulating ConfigModule loading .env later.
    process.env.NODE_ENV = 'production';

    const config = typeof factory === 'function' ? factory() : factory;

    expect(config.isProduction).toBe(true);
  });
});
