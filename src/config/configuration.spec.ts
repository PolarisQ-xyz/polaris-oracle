import configuration from './configuration';

describe('configuration', () => {
  const saved = process.env;
  const load = (env: Record<string, string>) => {
    process.env = { ...env };
    return configuration();
  };
  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => undefined));
  afterEach(() => {
    process.env = saved;
    jest.restoreAllMocks();
  });

  const COMPLETE = {
    NODE_ENV: 'production',
    EMAIL_PROVIDER: 'resend',
    RESEND_API_KEY: 'k',
    EMAIL_WALLET_ENC_KEY: 'ab'.repeat(32),
    SESSION_JWT_SECRET: 's',
    EMAIL_WALLET_ORIGIN: 'https://polaris.example',
    SMART_WALLET_FACTORY_CONTRACT: 'CFACTORY',
  };

  it('enables email login in production only when it can really work', () => {
    expect(load(COMPLETE).emailLoginEnabled).toBe(true);
    for (const name of Object.keys(COMPLETE).filter((k) => k !== 'NODE_ENV')) {
      expect(load({ ...COMPLETE, [name]: '' }).emailLoginEnabled).toBe(false);
    }
    expect(load({ ...COMPLETE, EMAIL_WALLET_ENC_KEY: 'short' }).emailLoginEnabled).toBe(false);
  });

  it('counts a Fly machine without NODE_ENV as production', () => {
    expect(load({ FLY_APP_NAME: 'app' }).emailLoginEnabled).toBe(false);
  });

  it('allows the logged-code flow in development', () => {
    expect(load({}).emailLoginEnabled).toBe(true);
    expect(load({ EMAIL_PROVIDER: 'resend' }).emailLoginEnabled).toBe(false);
  });

  it('a malformed limit falls back to the default instead of disabling the limit', () => {
    expect(load({ WALLET_DEPLOY_MAX_PER_HOUR: 'twenty' }).walletDeployMaxPerHour).toBe(20);
    expect(load({ WALLET_DEPLOY_MAX_PER_HOUR: '-1' }).walletDeployMaxPerHour).toBe(20);
    expect(load({ WALLET_DEPLOY_MAX_PER_HOUR: '7' }).walletDeployMaxPerHour).toBe(7);
  });
});
