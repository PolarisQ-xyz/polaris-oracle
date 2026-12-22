import {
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
