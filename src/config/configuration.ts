export interface AppConfig {
  port: number;
  oracleSecretKey: string;
  /** Optional separate identity for market deployment only — falls back to `oracleSecretKey` if unset. See `StellarService`'s `deployerKeypair` doc comment for why splitting this out is safe and worth it. */
  deployerSecretKey: string | undefined;
  adminApiKey: string;
  pythLazerToken: string | undefined;
  pythLazerWsUrl: string;
  pythHermesUrl: string;
  corsOrigins: string[];
  stellarRpcUrl: string;
  stellarNetworkPassphrase: string;
  stellarNetwork: string;
  marketWasmHash: string | undefined;
  /** `contracts/perpetual` — see `polaris-contracts/README.md`'s "The perpetual contract". */
  perpetualWasmHash: string | undefined;
  lazerContract: string | undefined;
  nativeXlmSac: string | undefined;
  smartWalletFactoryContract: string | undefined;
  smartWalletWasmHash: string | undefined;
  treasuryAddress: string | undefined;
  xlmUsdFeedId: number;
  marketsDbFile: string;
  friendbotUrl: string;
  faucetAmountStroops: string;
  faucetMaxPerHour: number;
  /** IP-keyed limit on POST /wallets/deploy — mitigates, doesn't close, the known unauthenticated-endpoint gap (see WalletDeployRateLimiter). */
  walletDeployMaxPerHour: number;
  settleFreshnessWindowSecs: number;
  /** Max ms to wait for a Lazer price update before timing out a settle attempt (`SETTLE_TIMEOUT_MS`, default 30 000). */
  settleTimeoutMs: number;
  /** Max settle/cancel attempts before giving up (`SETTLE_RETRY_ATTEMPTS`, default 3). */
  settleRetryAttempts: number;
  /** Ms to wait between consecutive settle retry attempts (`SETTLE_RETRY_DELAY_MS`, default 75 000). Must be less than `marketFactoryGracePeriodSecs * 1000`. */
  settleRetryDelayMs: number;
  /** Max attempts to read on-chain state during reconciliation (`RECONCILE_READ_ATTEMPTS`, default 3). */
  reconcileReadAttempts: number;
  /** Extra ms of buffer after market expiry before attempting settlement — absorbs ledger-close lag (`LEDGER_LAG_BUFFER_MS`, default 8 000). */
  ledgerLagBufferMs: number;
  emailWalletEncKeyHex: string;
  /**
   * Key ring for custodial wallet encryption, parsed from `EMAIL_WALLET_ENC_KEYS`
   * (`kid=hex,kid2=hex2`). Empty when only the legacy single
   * `EMAIL_WALLET_ENC_KEY` is configured — see `email-crypto.ts`.
   */
  emailWalletEncKeys: Record<string, string>;
  /** Which key id in `emailWalletEncKeys` new ciphertexts are written under (`EMAIL_WALLET_ENC_KEY_ACTIVE`). */
  emailWalletEncKeyActive: string | undefined;
  sessionJwtSecret: string;
  sessionTtlSecs: number;
  /** Derived from NODE_ENV=production by default, overridable for ops flexibility. See email-auth.controller.ts's cookieOptions(). */
  cookieSecure: boolean;
  cookieSameSite: 'none' | 'lax' | 'strict';
  /** Normalised (`trim().toLowerCase()`) and validated against `['console', 'resend']` at boot. */
  emailProvider: 'console' | 'resend';
  resendApiKey: string | undefined;
  /** Per-session/per-wallet limit on POST /auth/email/trade and POST /wallets/tx/submit (`EMAIL_TRADE_MAX_PER_MINUTE`, default 10). */
  emailTradeMaxPerMinute: number;
  emailFrom: string;
  emailCodeTtlSecs: number;
  emailCodeMaxAttempts: number;
  emailCodeResendCooldownSecs: number;
  /**
   * Embedded verbatim in the `client_data_json` the custodial signer produces.
   * The smart-wallet contract validates `origin` against the value pinned in
   * the factory at `initialize()` time — a mismatch causes every email-wallet
   * trade to fail with `OriginMismatch`.  These **must** match the frontend
   * origin exactly in production; the localhost defaults are safe only for
   * local development.
   */
  emailWalletRpId: string;
  emailWalletOrigin: string;
  vaultContract: string | undefined;
  /**
   * Feeds `MarketFactoryService` creates markets for. Not auto-discovered
   * from Pyth's catalog: `@pythnetwork/pyth-lazer-sdk` *does* ship a
   * `getSymbols()` metadata lookup (correcting an earlier, incomplete read
   * of this SDK — it exists, confirmed straight from
   * `dist/esm/client.mjs`), but it's an authenticated call gated on
   * `PYTH_LAZER_TOKEN`, the same optional/paid credential settlement itself
   * degrades gracefully without — not something worth hard-depending on for
   * "what feeds exist." So this stays "no human clicks a button," not
   * "automatically finds every tradeable asset": a maintained list, not a
   * live discovery feed. See `polaris-contracts/README.md`'s vault section
   * for how this fits into market creation.
   *
   * `feedId` is the small-integer Pyth Lazer id (`XLM_USD_FEED_ID`'s scheme
   * — what `settle()` subscribes to and what gets stored per market).
   * `hermesFeedId` is the *separate* 32-byte-hex id Pyth's Hermes HTTP API
   * uses (same distinction `PriceController` already documents) — read once
   * per catalog entry to pick a fresh strike price at creation time
   * (`MarketFactoryService`) and, independently, as a settlement-time
   * cross-check against the Lazer-signed price (`MarketService.trySettle`,
   * `settleOracleToleranceBps` below) — the *strike*-price lookup has no
   * on-chain equivalent to compare against; the *settlement* one does, via
   * `OracleService.waitForUpdate`'s `parsed: true` decode of the same
   * `leEcdsa` message.
   */
  feedCatalog: { feedId: number; hermesFeedId: string; symbol: string }[];
  /**
   * How far apart (in bps) the Lazer-signed settlement price and Hermes'
   * independently-fetched current price are allowed to be before
   * `trySettle` refuses to trust the payload and falls back to `cancel`
   * instead — defense in depth on top of the on-chain signature
   * verification, not a replacement for it. Deliberately loose (150 = 1.5%
   * default): both ultimately source from Pyth, so this is catching a gross
   * divergence (a stale/wrong feed, a parse bug), not adjudicating normal
   * cross-path noise between two aggregations of the same publisher
   * network — a tight tolerance would turn a safety net into a new way to
   * needlessly stall a healthy settlement.
   */
  settleOracleToleranceBps: number;
  /**
   * `Market.reflector` — the on-chain second-oracle enforcement `settle()`
   * itself now performs (see `polaris-contracts/README.md`'s "On-chain
   * second-oracle: Reflector Network"), distinct from
   * `settleOracleToleranceBps` above (that's the *earlier, off-chain*
   * Lazer-vs-Hermes advisory check, still separately in place). These four
   * become `initialize`'s 12th parameter for every newly-deployed market.
   */
  reflectorContract: string | undefined;
  reflectorAsset: string;
  reflectorMaxStalenessSecs: string;
  reflectorToleranceBps: number;
  marketFactoryIntervalSecs: number;
  marketFactoryExpirySecs: number;
  marketFactoryGracePeriodSecs: number;
  marketFactoryBaseFeeBps: number;
  /** How often `OddsSnapshotService` records each open market's odds — the resolution of the frontend's "Chg" column. */
  oddsSnapshotIntervalSecs: number;
  /** The lookback window `GET /markets/:id/price`'s `yesBpsChange` is computed against — see `OddsSnapshotRepository.closestBefore`. */
  oddsChangeWindowSecs: number;
  marketFactoryMinFeeBps: number;
  marketFactoryInitialLiquidityStroops: string;
  /**
   * `contracts/perpetual`'s `price_oracle` bundle requires *both* the
   * Reflector and RedStone legs whenever it's configured at all (see
   * `polaris-contracts/README.md`'s "A third oracle: RedStone") —
   * RedStone has no testnet deployment, so `mockRedstoneContract` points
   * at `polaris-mock-redstone` (also see that README) as its stand-in.
   * `perpetualPriceOracle` stays `undefined` (and every perpetual this
   * backend deploys keeps `price_oracle: None`, as before) unless *all*
   * of `lazerContract`/`reflectorContract`/`mockRedstoneContract` are
   * configured — no half-wired bundle gets passed to `initialize`.
   */
  mockRedstoneContract: string | undefined;
  redstoneMaxStalenessSecs: string;
  redstoneToleranceBps: number;
  /** Warn when the oracle or deployer hot-wallet XLM balance falls below this — in stroops. Requires `NATIVE_XLM_SAC` to be set; silently skipped otherwise. */
  oracleMinBalanceStroops: string;
}

import { randomBytes } from 'node:crypto';

/**
 * Dev-only fallback so the process can boot without every secret set —
 * generated fresh each boot, which means any data encrypted/signed with it
 * (custodial private keys, session tokens) becomes unrecoverable/invalid
 * across a restart. Loud on purpose: this must never be what production
 * actually runs on.
 */
function devFallbackSecret(envVar: string, byteLength: number): string {
  const fromEnv = process.env[envVar];
  if (fromEnv) return fromEnv;
  // eslint-disable-next-line no-console
  console.warn(
    `[config] ${envVar} not set — generating a random one for this process only. ` +
      `Custodial email wallets will be unrecoverable after a restart until this is set. Do not run production like this.`,
  );
  return randomBytes(byteLength).toString('hex');
}

/**
 * Every numeric setting used to be `Number(process.env.X ?? default)`,
 * which silently turns a typo'd value (`"five"`, `"300s"`) into `NaN`.
 * `NaN` then flows into safety checks with surprising results —
 * `recent.length >= NaN` is always false (rate limiters stop limiting),
 * `setInterval(fn, NaN)` fires roughly every 1ms — with no boot-time
 * signal. This throws instead, naming the bad variable, and optionally
 * enforces a range/integer constraint.
 */
function requireNumber(
  name: string,
  defaultValue: number,
  opts: { min?: number; max?: number; integer?: boolean } = {},
): number {
  const raw = process.env[name];
  const value = raw === undefined || raw === '' ? defaultValue : Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`[config] ${name} must be a valid number, got ${JSON.stringify(raw)}`);
  }
  if (opts.integer && !Number.isInteger(value)) {
    throw new Error(`[config] ${name} must be an integer, got ${raw}`);
  }
  if (opts.min !== undefined && value < opts.min) {
    throw new Error(`[config] ${name} must be >= ${opts.min}, got ${value}`);
  }
  if (opts.max !== undefined && value > opts.max) {
    throw new Error(`[config] ${name} must be <= ${opts.max}, got ${value}`);
  }
  return value;
}

const HEX_32_BYTES = /^[0-9a-fA-F]{64}$/;

const ALLOWED_EMAIL_PROVIDERS = ['console', 'resend'] as const;

/**
 * Normalises and validates `EMAIL_PROVIDER`. An unrecognised value used to
 * silently fall back to the console sender (which only logs the OTP), so a
 * typo in production meant nobody ever received a login email. Fail at boot
 * instead, naming the allowed values. `resend` additionally requires
 * `RESEND_API_KEY`.
 */
export function parseEmailProvider(
  raw: string | undefined,
  resendApiKey: string | undefined,
): 'console' | 'resend' {
  const normalised = (raw ?? 'console').trim().toLowerCase();
  if (!(ALLOWED_EMAIL_PROVIDERS as readonly string[]).includes(normalised)) {
    throw new Error(
      `[config] EMAIL_PROVIDER must be one of ${ALLOWED_EMAIL_PROVIDERS.join(', ')}, got ${JSON.stringify(raw)}`,
    );
  }
  if (normalised === 'resend' && !resendApiKey?.trim()) {
    throw new Error('[config] EMAIL_PROVIDER=resend requires RESEND_API_KEY to be set');
  }
  return normalised as 'console' | 'resend';
}

/**
 * Parses `EMAIL_WALLET_ENC_KEYS` (`kid=hex,kid2=hex2`) into a key ring. Each
 * key must be 64 hex chars (32 bytes); a malformed entry throws at boot rather
 * than surfacing as an opaque decrypt failure later.
 */
function parseEmailWalletEncKeys(raw: string | undefined): Record<string, string> {
  const keys: Record<string, string> = {};
  if (!raw) return keys;
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) {
      throw new Error(`[config] EMAIL_WALLET_ENC_KEYS entry must be "kid=hex", got ${JSON.stringify(trimmed)}`);
    }
    const kid = trimmed.slice(0, eq).trim();
    const hex = trimmed.slice(eq + 1).trim();
    if (!kid) {
      throw new Error(`[config] EMAIL_WALLET_ENC_KEYS entry is missing a key id: ${JSON.stringify(trimmed)}`);
    }
    if (keys[kid]) {
      throw new Error(`[config] EMAIL_WALLET_ENC_KEYS has a duplicate key id ${JSON.stringify(kid)}`);
    }
    keys[kid] = requireHex32Bytes(`EMAIL_WALLET_ENC_KEYS[${kid}]`, hex);
  }
  return keys;
}

const VALID_SAME_SITE = ['none', 'lax', 'strict'] as const;
type SameSiteValue = (typeof VALID_SAME_SITE)[number];

/**
 * `COOKIE_SAMESITE` used to be cast straight to `'none' | 'lax'` with no
 * check, so a typo like `nnone` only surfaced as an Express
 * `option sameSite is invalid` throw inside the login handler — *after* the
 * OTP had already been consumed. Validate up front, case-insensitively.
 */
function requireSameSite(name: string, raw: string | undefined, defaultValue: SameSiteValue): SameSiteValue {
  if (raw === undefined || raw === '') return defaultValue;
  const normalized = raw.trim().toLowerCase();
  if (!(VALID_SAME_SITE as readonly string[]).includes(normalized)) {
    throw new Error(
      `[config] ${name} must be one of ${VALID_SAME_SITE.join(', ')} (case-insensitive), got ${JSON.stringify(raw)}`,
    );
  }
  return normalized as SameSiteValue;
}

const NON_NEGATIVE_INTEGER_STRING = /^\d+$/;

/**
 * Validates an env var that must be a non-negative integer string (e.g.
 * stroop amounts, which can exceed `Number.MAX_SAFE_INTEGER` and so are kept
 * as strings). Throws naming the bad variable rather than letting a typo
 * flow into on-chain comparisons.
 */
function requireNonNegativeIntegerString(name: string, defaultValue: string): string {
  const raw = process.env[name];
  const value = raw === undefined || raw === '' ? defaultValue : raw;
  if (!NON_NEGATIVE_INTEGER_STRING.test(value)) {
    throw new Error(`[config] ${name} must be a non-negative integer string, got ${JSON.stringify(raw)}`);
  }
  return value;
}

/**
 * `emailWalletEncKeyHex` is passed straight into
 * `Buffer.from(keyHex, 'hex')` in `email-crypto.ts`, which silently
 * truncates at the first non-hex character rather than throwing — a
 * mis-pasted key would otherwise only surface as an opaque
 * `Invalid key length` error on the first email login, long after
 * deploy succeeded. Require exactly 64 hex chars (32 bytes) up front.
 */
function requireHex32Bytes(name: string, value: string): string {
  if (!HEX_32_BYTES.test(value)) {
    throw new Error(`[config] ${name} must be 64 hex characters (32 bytes), got length ${value.length}`);
  }
  return value;
}

// XLM/USD's real Hermes registry id — confirmed live against
// `hermes.pyth.network`'s own `/v2/price_feeds?query=XLM` lookup and a real
// `/v2/updates/price/latest` read (not copied from memory/docs and hoped
// correct), unlike XLM_USD_FEED_ID's Lazer id above, which really is an
// unverified testnet placeholder since Lazer has no equivalent public
// lookup. Still: this only decides the *strike price* of an auto-created
// market, not settlement — a wrong id here fails the Hermes lookup loudly
// per-feed (see MarketFactoryService.run), it doesn't misprice anything
// silently.
const DEFAULT_FEED_CATALOG: { feedId: number; hermesFeedId: string; symbol: string }[] = [
  { feedId: 100, hermesFeedId: '0xb7a8eba68a997cd0210c2e1e4ee811ad2d174b3611c22d9ebf16f4cb7e9ba850', symbol: 'XLM/USD' },
];

/** Parses `FEED_CATALOG` (a JSON array of `{feedId, hermesFeedId, symbol}`) — falls back to the single feed this build has always used rather than throwing, since a malformed env var shouldn't stop the whole process from booting. */
export function parseFeedCatalog(raw: string | undefined): { feedId: number; hermesFeedId: string; symbol: string }[] {
  if (!raw) return DEFAULT_FEED_CATALOG;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // eslint-disable-next-line no-console
    console.warn('[config] FEED_CATALOG is not valid JSON — falling back to the default XLM/USD-only catalog.');
    return DEFAULT_FEED_CATALOG;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    // eslint-disable-next-line no-console
    console.warn('[config] FEED_CATALOG must be a non-empty JSON array — falling back to the default XLM/USD-only catalog.');
    return DEFAULT_FEED_CATALOG;
  }
  const catalog: { feedId: number; hermesFeedId: string; symbol: string }[] = [];
  for (const entry of parsed) {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      typeof (entry as Record<string, unknown>).feedId !== 'number' ||
      typeof (entry as Record<string, unknown>).hermesFeedId !== 'string' ||
      typeof (entry as Record<string, unknown>).symbol !== 'string'
    ) {
      // eslint-disable-next-line no-console
      console.warn('[config] FEED_CATALOG entry is missing a numeric `feedId` or string `hermesFeedId`/`symbol` — falling back to the default XLM/USD-only catalog.');
      return DEFAULT_FEED_CATALOG;
    }
    catalog.push({
      feedId: (entry as { feedId: number }).feedId,
      hermesFeedId: (entry as { hermesFeedId: string }).hermesFeedId,
      symbol: (entry as { symbol: string }).symbol,
    });
  }
  return catalog;
}

const isProduction = process.env.NODE_ENV === 'production';

/**
 * Catches the "deploys fine, funds wallets fine, then every email trade
 * fails with OriginMismatch" footgun: `emailWalletOrigin` must exactly
 * match the smart-wallet factory's pinned origin on-chain, and
 * `emailWalletEncKeyHex`/`sessionJwtSecret` must not be left on their
 * dev-only random fallback. Dev/test behavior (warnings only) is
 * unchanged — this only throws when NODE_ENV=production.
 */
function assertProductionReady(cfg: {
  emailWalletOrigin: string;
  corsOrigins: string[];
  emailWalletEncKeyWasFallback: boolean;
  sessionJwtSecretWasFallback: boolean;
}): void {
  if (!isProduction) return;
  const problems: string[] = [];
  if (cfg.emailWalletOrigin.startsWith('http://localhost')) {
    problems.push('EMAIL_WALLET_ORIGIN is still set to a localhost default');
  }
  if (cfg.emailWalletEncKeyWasFallback) {
    problems.push('EMAIL_WALLET_ENC_KEY is unset — production must not run on a random per-boot key');
  }
  if (cfg.sessionJwtSecretWasFallback) {
    problems.push('SESSION_JWT_SECRET is unset — production must not run on a random per-boot secret');
  }
  if (cfg.corsOrigins.length === 0) {
    problems.push('CORS_ORIGINS is empty');
  }
  if (problems.length > 0) {
    throw new Error(`[config] refusing to boot in production:\n${problems.map((p) => ` - ${p}`).join('\n')}`);
  }
}

export default (): AppConfig => {
  const emailWalletEncKeyWasFallback = !process.env.EMAIL_WALLET_ENC_KEY;
  const sessionJwtSecretWasFallback = !process.env.SESSION_JWT_SECRET;
  const corsOrigins = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  const emailWalletOrigin = process.env.EMAIL_WALLET_ORIGIN ?? 'http://localhost:3000';
  const resendApiKey = process.env.RESEND_API_KEY;
  const emailProvider = parseEmailProvider(process.env.EMAIL_PROVIDER, resendApiKey);
  const emailWalletEncKeys = parseEmailWalletEncKeys(process.env.EMAIL_WALLET_ENC_KEYS);
  const emailWalletEncKeyActive = process.env.EMAIL_WALLET_ENC_KEY_ACTIVE?.trim() || undefined;
  if (emailWalletEncKeyActive && !emailWalletEncKeys[emailWalletEncKeyActive]) {
    throw new Error(
      `[config] EMAIL_WALLET_ENC_KEY_ACTIVE=${JSON.stringify(emailWalletEncKeyActive)} is not present in EMAIL_WALLET_ENC_KEYS`,
    );
  }

  // Cross-site (frontend on a different domain, e.g. Vercel) cookies need
  // SameSite=None+Secure; same-site dev (localhost:3000 -> :3001) works
  // fine with Lax and doesn't need Secure over plain http. Defaults off
  // NODE_ENV so a production deploy without it set doesn't silently ship
  // dev cookie flags; COOKIE_SECURE/COOKIE_SAMESITE override explicitly.
  const cookieSecure = process.env.COOKIE_SECURE
    ? process.env.COOKIE_SECURE === 'true'
    : process.env.NODE_ENV === 'production';
  const cookieSameSite = requireSameSite(
    'COOKIE_SAMESITE',
    process.env.COOKIE_SAMESITE,
    process.env.NODE_ENV === 'production' ? 'none' : 'lax',
  );
  if (cookieSameSite === 'none' && !cookieSecure) {
    throw new Error(
      '[config] COOKIE_SAMESITE=none requires COOKIE_SECURE=true — browsers silently drop SameSite=None cookies without Secure, so login would "succeed" but no session cookie would be stored',
    );
  }

  assertProductionReady({
    emailWalletOrigin,
    corsOrigins,
    emailWalletEncKeyWasFallback,
    sessionJwtSecretWasFallback,
  });

  return {
  port: requireNumber('PORT', 3000, { min: 1, max: 65535, integer: true }),
  oracleSecretKey: process.env.ORACLE_SECRET_KEY ?? '',
  deployerSecretKey: process.env.DEPLOYER_SECRET_KEY,
  adminApiKey: process.env.ADMIN_API_KEY ?? '',
  pythLazerToken: process.env.PYTH_LAZER_TOKEN,
  pythLazerWsUrl: process.env.PYTH_LAZER_WS_URL ?? 'wss://pyth-lazer.dourolabs.app/v1/stream',
  pythHermesUrl: process.env.PYTH_HERMES_URL ?? 'https://hermes.pyth.network',
  corsOrigins,
  stellarRpcUrl: process.env.STELLAR_RPC_URL ?? 'https://soroban-testnet.stellar.org',
  stellarNetworkPassphrase:
    process.env.STELLAR_NETWORK_PASSPHRASE ?? 'Test SDF Network ; September 2015',
  stellarNetwork: process.env.STELLAR_NETWORK ?? 'testnet',
  marketWasmHash: process.env.MARKET_WASM_HASH,
  perpetualWasmHash: process.env.PERPETUAL_WASM_HASH,
  lazerContract: process.env.LAZER_CONTRACT,
  nativeXlmSac: process.env.NATIVE_XLM_SAC,
  smartWalletFactoryContract: process.env.SMART_WALLET_FACTORY_CONTRACT,
  smartWalletWasmHash: process.env.SMART_WALLET_WASM_HASH,
  treasuryAddress: process.env.TREASURY_ADDRESS,
  // Placeholder testnet feed id — production must use Pyth's real
  // registered Lazer feed id for XLM/USD (see contracts README).
  xlmUsdFeedId: requireNumber('XLM_USD_FEED_ID', 100, { integer: true, min: 0 }),
  marketsDbFile: process.env.MARKETS_DB_FILE ?? './data/markets.db',
  friendbotUrl: process.env.FRIENDBOT_URL ?? 'https://friendbot.stellar.org',
  faucetAmountStroops: process.env.FAUCET_AMOUNT_STROOPS ?? '5000000000', // 500 XLM
  faucetMaxPerHour: requireNumber('FAUCET_MAX_PER_HOUR', 3, { min: 0 }),
  walletDeployMaxPerHour: requireNumber('WALLET_DEPLOY_MAX_PER_HOUR', 5, { min: 0 }),
  settleFreshnessWindowSecs: requireNumber('SETTLE_FRESHNESS_WINDOW_SECS', 300, { min: 0 }),
  settleTimeoutMs: requireNumber('SETTLE_TIMEOUT_MS', 30000, { min: 1 }),
  settleRetryAttempts: requireNumber('SETTLE_RETRY_ATTEMPTS', 3, { min: 1, integer: true }),
  settleRetryDelayMs: requireNumber('SETTLE_RETRY_DELAY_MS', 75000, { min: 0 }),
  reconcileReadAttempts: requireNumber('RECONCILE_READ_ATTEMPTS', 3, { min: 1, integer: true }),
  ledgerLagBufferMs: requireNumber('LEDGER_LAG_BUFFER_MS', 8000, { min: 0 }),
  // 32 bytes hex = AES-256-GCM key, encrypting custodial private keys at rest.
  emailWalletEncKeyHex: process.env.EMAIL_WALLET_ENC_KEY
    ? requireHex32Bytes('EMAIL_WALLET_ENC_KEY', process.env.EMAIL_WALLET_ENC_KEY)
    : devFallbackSecret('EMAIL_WALLET_ENC_KEY', 32),
  emailWalletEncKeys,
  emailWalletEncKeyActive,
  sessionJwtSecret: devFallbackSecret('SESSION_JWT_SECRET', 32),
  // 7 days (down from 30) — sessions are revocable via `session_version`
  // (see email-auth.service.ts), but a shorter default still bounds the
  // blast radius of a leaked token. Routed through requireNumber so a typo
  // like `30d` fails at boot instead of becoming NaN and breaking login
  // after the OTP is consumed.
  sessionTtlSecs: requireNumber('SESSION_TTL_SECS', 60 * 60 * 24 * 7, { min: 60, integer: true }),
  cookieSecure,
  cookieSameSite,
  // 'console' (default, logs the code — no real delivery) or 'resend'.
  emailProvider,
  resendApiKey,
  emailFrom: process.env.EMAIL_FROM ?? 'Polaris <login@polaris.app>',
  emailTradeMaxPerMinute: requireNumber('EMAIL_TRADE_MAX_PER_MINUTE', 10, { min: 0, integer: true }),
  emailCodeTtlSecs: requireNumber('EMAIL_CODE_TTL_SECS', 600, { min: 1 }), // 10 minutes
  emailCodeMaxAttempts: requireNumber('EMAIL_CODE_MAX_ATTEMPTS', 5, { min: 1, integer: true }),
  emailCodeResendCooldownSecs: requireNumber('EMAIL_CODE_RESEND_COOLDOWN_SECS', 60, { min: 0 }),
  emailWalletRpId: process.env.EMAIL_WALLET_RP_ID ?? 'localhost',
  emailWalletOrigin,
  vaultContract: process.env.VAULT_CONTRACT,
  feedCatalog: parseFeedCatalog(process.env.FEED_CATALOG),
  settleOracleToleranceBps: requireNumber('SETTLE_ORACLE_TOLERANCE_BPS', 150, { min: 0 }),
  reflectorContract: process.env.REFLECTOR_CONTRACT,
  reflectorAsset: process.env.REFLECTOR_ASSET ?? 'XLM',
  // Comfortably above the real Reflector testnet oracle's own resolution()
  // (300s, confirmed live) — initialize() itself also validates this
  // on-chain against whatever the configured instance actually reports.
  reflectorMaxStalenessSecs: process.env.REFLECTOR_MAX_STALENESS_SECS ?? '600',
  reflectorToleranceBps: requireNumber('REFLECTOR_TOLERANCE_BPS', 150, { min: 0 }),
  // 5 min: this is now a safety net for a missed 'finalized' event (see
  // MarketFactoryService), not the primary creation trigger — the common
  // case is a cheap hasOpenMarket check with no network calls, and staying
  // well under marketFactoryGracePeriodSecs (1h default) bounds how long a
  // crash right after expiry could leave a feed dark.
  marketFactoryIntervalSecs: requireNumber('MARKET_FACTORY_INTERVAL_SECS', 5 * 60, { min: 1 }),
  oddsSnapshotIntervalSecs: requireNumber('ODDS_SNAPSHOT_INTERVAL_SECS', 5 * 60, { min: 1 }),
  oddsChangeWindowSecs: requireNumber('ODDS_CHANGE_WINDOW_SECS', 60 * 60, { min: 1 }),
  marketFactoryExpirySecs: requireNumber('MARKET_FACTORY_EXPIRY_SECS', 24 * 60 * 60, { min: 1 }), // 24 hours
  marketFactoryGracePeriodSecs: requireNumber('MARKET_FACTORY_GRACE_PERIOD_SECS', 3600, { min: 0 }),
  marketFactoryBaseFeeBps: requireNumber('MARKET_FACTORY_BASE_FEE_BPS', 100, { min: 0 }),
  marketFactoryMinFeeBps: requireNumber('MARKET_FACTORY_MIN_FEE_BPS', 20, { min: 0 }),
  marketFactoryInitialLiquidityStroops: process.env.MARKET_FACTORY_INITIAL_LIQUIDITY_STROOPS ?? '1000000000', // 100 XLM
  mockRedstoneContract: process.env.MOCK_REDSTONE_CONTRACT,
  redstoneMaxStalenessSecs: process.env.REDSTONE_MAX_STALENESS_SECS ?? '600',
  redstoneToleranceBps: requireNumber('REDSTONE_TOLERANCE_BPS', 150, { min: 0 }),
  oracleMinBalanceStroops: requireNonNegativeIntegerString('ORACLE_MIN_BALANCE_STROOPS', '0'),
  };
};
