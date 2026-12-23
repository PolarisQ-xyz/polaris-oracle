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

describe('parseEmailProvider', () => {
  it('defaults to console when EMAIL_PROVIDER is unset', () => {
    expect(parseEmailProvider(undefined, undefined)).toBe('console');
  });

  it('normalises case and surrounding whitespace', () => {
    expect(parseEmailProvider('Resend', 'test-api-key')).toBe('resend');
    expect(parseEmailProvider('resend ', 'test-api-key')).toBe('resend');
    expect(parseEmailProvider(' CONSOLE ', undefined)).toBe('console');
  });

  it('throws on an unknown provider and names the allowed values', () => {
    expect(() => parseEmailProvider('sendgrid', undefined)).toThrow(/console/);
    expect(() => parseEmailProvider('sendgrid', undefined)).toThrow(/resend/);
  });

  it('throws when resend is selected without RESEND_API_KEY', () => {
    expect(() => parseEmailProvider('resend', undefined)).toThrow(/RESEND_API_KEY/);
    expect(() => parseEmailProvider('resend', '   ')).toThrow(/RESEND_API_KEY/);
  });
});

describe('configuration', () => {
  const ENV_KEYS = [
    'NODE_ENV',
    'SESSION_TTL_SECS',
    'COOKIE_SAMESITE',
    'COOKIE_SECURE',
  ] as const;
  const originalEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      originalEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = originalEnv[key];
      }
    }
  });

  describe('SESSION_TTL_SECS', () => {
    it('defaults to 2_592_000 when unset', () => {
      const config = configuration();

      expect(config.sessionTtlSecs).toBe(2_592_000);
    });

    it('throws at boot with a message naming SESSION_TTL_SECS for an invalid value', () => {
      process.env.SESSION_TTL_SECS = 'abc';

      expect(() => configuration()).toThrow(/SESSION_TTL_SECS/);
    });
  });

  describe('COOKIE_SAMESITE / COOKIE_SECURE', () => {
    it('throws at boot for an invalid COOKIE_SAMESITE value', () => {
      process.env.COOKIE_SAMESITE = 'nnone';

      expect(() => configuration()).toThrow(/COOKIE_SAMESITE/);
    });

    it('throws at boot when SameSite=none is combined with Secure=false', () => {
      process.env.COOKIE_SAMESITE = 'none';
      process.env.COOKIE_SECURE = 'false';

      expect(() => configuration()).toThrow(/COOKIE_SAMESITE|COOKIE_SECURE/);
    });

    it('resolves valid production defaults (secure=true, sameSite=none)', () => {
      process.env.NODE_ENV = 'production';

      const config = configuration();

      expect(config.cookieSecure).toBe(true);
      expect(config.cookieSameSite).toBe('none');
    });

    it('resolves valid dev defaults (secure=false, sameSite=lax)', () => {
      process.env.NODE_ENV = 'development';

      const config = configuration();

      expect(config.cookieSecure).toBe(false);
      expect(config.cookieSameSite).toBe('lax');
    });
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
