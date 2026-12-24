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

describe('requireIntegerString', () => {
  it('accepts plain non-negative integer strings', () => {
    expect(requireIntegerString('TEST_KEY', '100', { min: 1 })).toBe('100');
  });

  it('rejects values that BigInt cannot parse, naming the variable', () => {
    for (const bad of ['100_000', '1e9', '-5', '1.5', 'abc', '']) {
      expect(() => requireIntegerString('MARKET_FACTORY_INITIAL_LIQUIDITY_STROOPS', bad)).toThrow(
        /MARKET_FACTORY_INITIAL_LIQUIDITY_STROOPS/,
      );
    }
  });

  it('enforces the optional minimum bound', () => {
    expect(() => requireIntegerString('REFLECTOR_MAX_STALENESS_SECS', '0', { min: 1 })).toThrow(
      /REFLECTOR_MAX_STALENESS_SECS/,
    );
  });
});

describe('fee bps ordering', () => {
  it('rejects MIN_FEE_BPS greater than BASE_FEE_BPS', () => {
    expect(() =>
      assertFeeBpsOrdering('MARKET_FACTORY_MIN_FEE_BPS', 50, 'MARKET_FACTORY_BASE_FEE_BPS', 30),
    ).toThrow(/MARKET_FACTORY_MIN_FEE_BPS/);
  });

  it('accepts MIN_FEE_BPS less than or equal to BASE_FEE_BPS', () => {
    expect(() =>
      assertFeeBpsOrdering('MARKET_FACTORY_MIN_FEE_BPS', 30, 'MARKET_FACTORY_BASE_FEE_BPS', 30),
    ).not.toThrow();
  });
});
