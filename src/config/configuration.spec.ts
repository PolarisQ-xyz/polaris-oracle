import configuration, { DEFAULT_FEED_CATALOG, parseFeedCatalog } from './configuration';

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

describe('configuration defaults', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.SETTLE_TIMEOUT_MS;
    delete process.env.SETTLE_RETRY_ATTEMPTS;
    delete process.env.SETTLE_RETRY_DELAY_MS;
    delete process.env.RECONCILE_READ_ATTEMPTS;
    delete process.env.LEDGER_LAG_BUFFER_MS;
    delete process.env.ORACLE_MIN_BALANCE_STROOPS;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('populates the settle, reconcile, ledger and oracle defaults', () => {
    const config = configuration();

    expect(config.settleTimeoutMs).toBe(30000);
    expect(config.settleRetryAttempts).toBe(3);
    expect(config.settleRetryDelayMs).toBe(75000);
    expect(config.reconcileReadAttempts).toBe(3);
    expect(config.ledgerLagBufferMs).toBe(8000);
    expect(typeof config.oracleMinBalanceStroops).toBe('number');
    expect(config.oracleMinBalanceStroops).toBeGreaterThanOrEqual(0);
  });

  it.each([
    ['SETTLE_TIMEOUT_MS', '0'],
    ['SETTLE_TIMEOUT_MS', 'abc'],
    ['SETTLE_RETRY_ATTEMPTS', '0'],
    ['SETTLE_RETRY_ATTEMPTS', 'abc'],
    ['SETTLE_RETRY_DELAY_MS', '0'],
    ['SETTLE_RETRY_DELAY_MS', 'abc'],
    ['RECONCILE_READ_ATTEMPTS', '0'],
    ['RECONCILE_READ_ATTEMPTS', 'abc'],
    ['LEDGER_LAG_BUFFER_MS', '0'],
    ['LEDGER_LAG_BUFFER_MS', 'abc'],
    ['ORACLE_MIN_BALANCE_STROOPS', '-1'],
    ['ORACLE_MIN_BALANCE_STROOPS', 'abc'],
  ])('throws when %s is set to invalid value %s', (key, value) => {
    process.env[key] = value;

    expect(() => configuration()).toThrow();
  });
});
