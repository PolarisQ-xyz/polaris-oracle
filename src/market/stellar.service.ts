import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Keypair, rpc, type Transaction } from '@stellar/stellar-sdk';
import { contract as StellarContract } from '@stellar/stellar-sdk';
import { xdr } from '@stellar/stellar-sdk';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { marketSpec, perpetualSpec, factorySpec, vaultSpec, mockRedstoneSpec } from './contracts';
import type { OnChainMarket } from './market.types';
import type { OnChainPerpetual } from './perpetual.types';
import { sanitizeCliError, extractContractId, parseReflectorPrice } from './stellar-cli-utils';

const execFileAsync = promisify(execFile);

/** Hard cap on a single `stellar` CLI process; a hung network read is killed instead of blocking forever. */
/** Bounded poll for a freshly deployed contract to become visible before `initialize`. */
const CONTRACT_VISIBLE_TIMEOUT_MS = 30_000;
const CONTRACT_VISIBLE_POLL_MS = 1000;

const CLI_TIMEOUT_MS = Number(process.env.STELLAR_CLI_TIMEOUT_MS) || 120_000;

const CLI_RETRY_ATTEMPTS = 3;
const CLI_RETRY_DELAY_MS = 2000;
const RPC_RETRY_ATTEMPTS = 3;
const RPC_RETRY_DELAY_MS = 1000;

/**
 * `stellar` CLI failures seen live on testnet, from back-to-back calls
 * sharing one source account, turned out to come in more shapes than any
 * fixed allowlist of error strings could keep up with: `Contract not found`
 * and `HostError: Error(Storage, MissingValue)` are the *same* RPC-hasn't-
 * caught-up-to-the-deploy-yet race, worded differently; `TxBadSeq` is two
 * CLI processes racing on the account's sequence number; `client error
 * (SendRequest)` and a plain `transaction submission timeout` are the RPC
 * connection itself hiccuping. All of these resolved on retry.
 *
 * The one thing that must NOT be retried is a genuine rejection from the
 * *contract's own logic* (`HostError: Error(Contract, #N)` — bad strike
 * price, insufficient balance, an already-finalized market, ...): that
 * fails identically every time, so retrying it only wastes the attempt
 * budget before failing anyway with extra delay. Given how varied the
 * transient shapes have proven to be, retrying everything except a
 * confirmed contract-level rejection is the more defensible default than
 * chasing each new transient wording as it turns up.
 */
const PERMANENT_CONTRACT_ERROR = /Error\(Contract,/;

export function isTransientStellarCliError(message: string): boolean {
  return !PERMANENT_CONTRACT_ERROR.test(message);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Picks the CLI's own `❌ error: ...` summary line out of multi-line stderr.
 * The ❌ line is not necessarily last — a trailing diagnostic event dump can
 * follow it — so this searches all lines rather than taking the last one.
 * Falls back to the first line when no ❌ marker is present.
 * Exported so specs can test the three cases: ❌ found, no ❌, single-line.
 */
export function summaryLine(message: string): string {
  const lines = message.trim().split('\n');
  return lines.find((line) => line.includes('❌')) ?? lines[0];
}

export interface CreateMarketParams {
  strikePriceCents: bigint;
  expiry: bigint;
  gracePeriodSecs: bigint;
  lazerContract: string;
  feedId: number;
  baseFeeBps: number;
  minFeeBps: number;
  treasury: string;
  initialLiquidityStroops: bigint;
  collateralAsset: string;
  /** On-chain second-oracle settings — `initialize`'s 12th param, see `polaris-contracts/README.md`'s "On-chain second-oracle: Reflector Network". */
  reflectorContract: string;
  reflectorAsset: string;
  reflectorMaxStalenessSecs: bigint;
  reflectorToleranceBps: number;
}

/** See `configuration.ts`'s `mockRedstoneContract` doc comment for why both legs are required together. */
export interface PerpetualPriceOracleParams {
  lazerContract: string;
  feedId: number;
  reflectorContract: string;
  reflectorAsset: string;
  reflectorMaxStalenessSecs: bigint;
  reflectorToleranceBps: number;
  redstoneContract: string;
  /** RedStone's real wrapper keys XLM under `Asset::Stellar(<native XLM SAC>)`, not `Asset::Other` like Reflector — see `polaris-contracts/README.md`'s "A third oracle: RedStone". The mock reuses this same encoding for fidelity, even though it doesn't actually gate on the asset value. */
  nativeXlmSac: string;
  redstoneMaxStalenessSecs: bigint;
  redstoneToleranceBps: number;
}

export interface CreatePerpetualParams {
  baseFeeBps: number;
  minFeeBps: number;
  treasury: string;
  initialLiquidityStroops: bigint;
  collateralAsset: string;
  /** `undefined` → `price_oracle: None`, same as every perpetual this backend deployed before this existed. */
  priceOracle?: PerpetualPriceOracleParams;
}

/** The `--price_oracle` CLI arg for `deployPerpetual`'s `initialize` call — a JSON-encoded `Some(PriceOracleConfig)`. `reflector_decimals_at_init`/`redstone_decimals_at_init` are placeholders (`initialize` overwrites them with a live `decimals()` reading from each oracle regardless — see `PriceOracleConfig`'s doc comment in `polaris-contracts`). */
export function buildPriceOracleArg(params: PerpetualPriceOracleParams): string {
  return JSON.stringify({
    lazer_contract: params.lazerContract,
    feed_id: params.feedId,
    reflector: {
      contract: params.reflectorContract,
      asset: { Other: params.reflectorAsset },
      max_staleness_secs: Number(params.reflectorMaxStalenessSecs),
      tolerance_bps: params.reflectorToleranceBps,
    },
    reflector_decimals_at_init: 0,
    redstone: {
      contract: params.redstoneContract,
      asset: { Stellar: params.nativeXlmSac },
      max_staleness_secs: Number(params.redstoneMaxStalenessSecs),
      tolerance_bps: params.redstoneToleranceBps,
    },
    redstone_decimals_at_init: 0,
  });
}

/**
 * The `--reflector` CLI arg for `deployMarket`'s `initialize` call — a
 * JSON-encoded `OracleFeedConfig` struct (renamed from `ReflectorConfig`
 * once RedStone joined as a second corroborating leg using the same
 * shape — see `polaris-contracts/README.md`'s "A third oracle: RedStone").
 * `max_staleness_secs` must be a bare JSON number, not a quoted string,
 * confirmed live: the CLI's struct-arg parser rejected `"600"` with
 * "unknown variant `600`". Safe to convert the bigint directly here — this
 * field is always a small staleness window in seconds, nowhere near JS's
 * safe-integer ceiling, unlike the bigints passed as CLI *scalar* flags
 * elsewhere in `deployMarket`, which correctly stay strings.
 *
 * `asset` is `{ Other: "XLM" }`, not the bare string `"XLM"` this used to
 * be — `OracleFeedConfig.asset` became the `Asset` enum
 * (`Stellar(Address) | Other(Symbol)`) once RedStone needed to key XLM
 * under `Asset::Stellar(<SAC address>)` instead of Reflector's
 * `Asset::Other("XLM")`. This build stays `Other`-only (Reflector is the
 * only leg actually configured today), same "XLM-only" limitation as
 * before, just expressed through the richer type.
 */
export function buildReflectorConfigArg(
  params: Pick<CreateMarketParams, 'reflectorContract' | 'reflectorAsset' | 'reflectorMaxStalenessSecs' | 'reflectorToleranceBps'>,
): string {
  return JSON.stringify({
    contract: params.reflectorContract,
    asset: { Other: params.reflectorAsset },
    max_staleness_secs: Number(params.reflectorMaxStalenessSecs),
    tolerance_bps: params.reflectorToleranceBps,
  });
}

/**
 * Typed method shapes for each deployed contract's `contract.Client`,
 * hand-written against the real Rust signatures in `polaris-contracts`
 * (cross-checked against each `pub fn` there, not guessed) — matches the
 * SDK's own generated-client convention: each method takes one args object
 * (named per the Rust parameter names) and returns
 * `Promise<AssembledTransaction<T>>`/`Promise<SentTransaction<T>>`, where
 * `T` is `Result<U>` for a Rust fn declared `-> Result<U, Error>` (needs
 * `.unwrap()`, throws on `Err`) or plain `U` for one that isn't.
 *
 * Only the methods this backend actually calls through `StellarService`
 * are listed — `buy`/`sell`/`split`/`merge`/`transfer`/`redeem` go through
 * the sponsored-relay path (`wire-args.ts`'s generic, contract-agnostic
 * `xdr.ScVal` builder) instead, never through a typed method here.
 *
 * This is the one place per contract that needs to trust the SDK's runtime
 * dispatch matches what's declared here — `buildClient` below does the
 * corresponding cast exactly once per contract, so every call site after
 * that point is a real, checked method call instead of an `any`.
 */
interface MarketContractMethods {
  get_market(): Promise<StellarContract.AssembledTransaction<StellarContract.Result<RawOnChainMarket>>>;
  get_position(args: { addr: string }): Promise<StellarContract.AssembledTransaction<[bigint, bigint]>>;
  get_price(): Promise<StellarContract.AssembledTransaction<StellarContract.Result<[number, number]>>>;
  get_fee(): Promise<StellarContract.AssembledTransaction<StellarContract.Result<number>>>;
  settle(args: { payload: Buffer }): Promise<StellarContract.AssembledTransaction<StellarContract.Result<void>>>;
  settle_via_reflector(): Promise<StellarContract.AssembledTransaction<StellarContract.Result<void>>>;
  cancel(): Promise<StellarContract.AssembledTransaction<StellarContract.Result<void>>>;
}

interface PerpetualContractMethods {
  get_market(): Promise<StellarContract.AssembledTransaction<StellarContract.Result<RawOnChainPerpetual>>>;
  get_position(args: { addr: string }): Promise<StellarContract.AssembledTransaction<[bigint, bigint]>>;
  get_price(): Promise<StellarContract.AssembledTransaction<StellarContract.Result<[number, number]>>>;
  get_fee(): Promise<StellarContract.AssembledTransaction<StellarContract.Result<number>>>;
  terminate(args: { admin: string }): Promise<StellarContract.AssembledTransaction<StellarContract.Result<void>>>;
  record_price_checkpoint(args: {
    payload: Buffer;
  }): Promise<StellarContract.AssembledTransaction<StellarContract.Result<void>>>;
}

/** The mock's own `set_price` has no `#[contracterror]` enum at all (see its doc comment in `polaris-contracts`) — a plain `()` return, not `Result<(), Error>`, unlike every real contract's writes above. */
interface MockRedstoneContractMethods {
  set_price(args: { price: bigint; timestamp: bigint }): Promise<StellarContract.AssembledTransaction<void>>;
}

interface FactoryContractMethods {
  deploy(args: { public_key: Buffer }): Promise<StellarContract.AssembledTransaction<StellarContract.Result<string>>>;
  initialize(args: {
    admin: string;
    wasm_hash: Buffer;
    origin: Buffer;
  }): Promise<StellarContract.AssembledTransaction<StellarContract.Result<void>>>;
  resolve(args: { public_key: Buffer }): Promise<StellarContract.AssembledTransaction<string>>;
}

interface VaultContractMethods {
  get_balance(): Promise<StellarContract.AssembledTransaction<StellarContract.Result<bigint>>>;
  get_total_deposited(): Promise<StellarContract.AssembledTransaction<StellarContract.Result<bigint>>>;
  withdraw(args: {
    admin: string;
    to: string;
    amount: bigint;
  }): Promise<StellarContract.AssembledTransaction<StellarContract.Result<void>>>;
  redeem_from_market(args: {
    admin: string;
    market: string;
  }): Promise<StellarContract.AssembledTransaction<StellarContract.Result<void>>>;
}

/**
 * All Stellar/Soroban I/O lives here: reads (via RPC simulation, no fee, no
 * signature), oracle-authorized writes (settle/cancel/wallet deploy, signed
 * by this process's own keypair via `contract.Client`), market deployment
 * (shells out to the Stellar CLI — see the class doc below for why that one
 * path is deliberately not reimplemented in-process), and Friendbot-backed
 * test account funding.
 *
 * This service's keypair only ever pays transaction fees and, for
 * `deployWallet`, funds a new smart wallet's initial liquidity-free
 * deployment — it has no privileged role over any user's funds. `settle`
 * and `cancel` are permissionless on-chain (see the contracts repo); this
 * service calling them is an automation convenience, not a trust
 * requirement.
 */
@Injectable()
export class StellarService implements OnModuleInit {
  private readonly logger = new Logger(StellarService.name);

  /**
   * Extracts the tx hash from a `signAndSend()` result, preferring the
   * send response's hash and falling back to the get-response's txHash.
   * Never falls back to `''`: an empty string is indistinguishable from a
   * real hash once persisted (skips activity logging, breaks explorer
   * links, looks like data loss) — if neither field is present, that's a
   * genuine anomaly worth surfacing loudly rather than silently papering
   * over.
   */
  private txHashOf(sent: { sendTransactionResponse?: { hash?: string }; getTransactionResponse?: { txHash?: string } }): string {
    const hash = sent.sendTransactionResponse?.hash ?? sent.getTransactionResponse?.txHash;
    if (!hash) {
      this.logger.warn('signAndSend succeeded but no tx hash was present on either response');
      throw new Error('no tx hash available on successful transaction');
    }
    return hash;
  }
  readonly server: rpc.Server;
  private readonly keypair: Keypair;
  private readonly secretKey: string;
  /**
   * Deploy-time identity, separate from `keypair` (settle/cancel/vault
   * calls/wallet deploys — everything that stays online and signs
   * continuously). `DEPLOYER_SECRET_KEY` is optional and falls back to the
   * same key as everything else if unset, same graceful-degrade shape as
   * every other optional config here. Splitting these out is uniquely
   * low-risk for this contract specifically: `Market.admin` (set once at
   * `initialize()`) is never checked again by any other entrypoint —
   * `split`/`merge`/`buy`/`sell`/`transfer`/`redeem` all require the
   * *caller's* own auth, `settle`/`cancel` are fully permissionless — so a
   * deploy-only key plays no ongoing role after the one `initialize()` call
   * it signs. Real (if modest) benefit: if the always-hot settlement key is
   * ever compromised, it can't be used to deploy new markets claiming this
   * system's trusted admin identity.
   */
  private readonly deployerKeypair: Keypair;
  private readonly deployerSecretKey: string;
  /** Name of the local `stellar` CLI identity the deploy secret is registered under — see `ensureDeployerCliIdentity`. Never passed to a child process via argv. */
  private readonly deployerCliIdentity = 'polaris-oracle-deployer';
  private deployerCliIdentityReady: Promise<void> | null = null;
  readonly networkPassphrase: string;
  readonly rpcUrl: string;
  /** Serializes sequence-number-sensitive submits per signing account — see account-lock.ts's doc comment. */
  private readonly accountLock: AsyncLock;
  private readonly deployerAccountLock: AsyncLock;
  /**
   * Cache of `contract.Client` instances built via `Client.from` (which
   * fetches the contract's spec over RPC). Keyed by `contractId`; the value
   * is the in-flight or resolved promise so concurrent callers share one
   * fetch. A rejected promise is evicted so a transient failure can be
   * retried on the next call.
   */
  private readonly contractClients = new Map<string, Promise<StellarContract.Client>>();

  constructor(private readonly config: ConfigService) {
    const secret = this.config.get<string>('oracleSecretKey');
    if (!secret) {
      throw new Error('ORACLE_SECRET_KEY is required to start polaris-oracle');
    }
    this.secretKey = secret;
    this.keypair = Keypair.fromSecret(secret);
    const deployerSecret = this.config.get<string>('deployerSecretKey') ?? secret;
    this.deployerSecretKey = deployerSecret;
    this.deployerKeypair = Keypair.fromSecret(deployerSecret);
    this.networkPassphrase = this.config.get<string>('stellarNetworkPassphrase')!;
    this.rpcUrl = this.config.get<string>('stellarRpcUrl')!;
    this.server = new rpc.Server(this.rpcUrl, { allowHttp: this.rpcUrl.startsWith('http://') });
    this.accountLock = getAccountLock(this.secretKey);
    this.deployerAccountLock = getAccountLock(this.deployerSecretKey);
  }

  /**
   * `stellarRpcUrl`, `stellarNetworkPassphrase` and `stellarNetwork` are
   * three independent env vars with testnet defaults — nothing previously
   * checked that the configured passphrase actually matches the RPC it
   * points at. Pointing at mainnet RPC with the default testnet passphrase
   * (or vice versa) only used to surface as signature/txBadAuth failures
   * on the first write, well after boot succeeded. Fail fast instead.
   */
  async onModuleInit(): Promise<void> {
    const { passphrase } = await this.server.getNetwork();
    if (passphrase !== this.networkPassphrase) {
      throw new Error(
        `[StellarService] configured STELLAR_NETWORK_PASSPHRASE ("${this.networkPassphrase}") does not match ` +
          `the network passphrase reported by ${this.rpcUrl} ("${passphrase}")`,
      );
    }
    this.logger.log(`Connected to Stellar network "${this.networkPassphrase}" via ${this.rpcUrl}`);
  }

  get oraclePublicKey(): string {
    return this.keypair.publicKey();
  }

  /** Signs `tx` in place as the sponsor/fee-payer (the oracle keypair) — used by `AuthRelayService`. */
  signAsSponsor(tx: Transaction): void {
    tx.sign(this.keypair);
  }

  get deployerPublicKey(): string {
    return this.deployerKeypair.publicKey();
  }

  /** New — `rpc.Server.getHealth()` is never called anywhere else in this codebase. Powers the admin dashboard's Blockchain/network-health view. `GetHealthResponse` already carries `latestLedger`, so one RPC round trip is enough — no separate `getLatestLedger()` call needed. */
  async getNetworkHealth(): Promise<{
    status: string;
    latestLedger: number;
    oldestLedger: number;
    ledgerRetentionWindow: number;
  }> {
    const health = await this.server.getHealth();
    return {
      status: health.status,
      latestLedger: health.latestLedger,
      oldestLedger: health.oldestLedger,
      ledgerRetentionWindow: health.ledgerRetentionWindow,
    };
  }

  /**
   * Native XLM balance of an account in stroops, via `rpc.Server.getAccount()`
   * (issue #163).  Returns `null` when the account is not found on the
   * network — a new deployer key that has never been funded will return null
   * rather than throw, so the caller can present a warning without crashing.
   * Any other failure (timeout, 5xx, DNS) is rethrown: reporting an RPC
   * outage as "unfunded" would send an operator chasing the wrong problem.
   */
  async getAccountXlmBalanceStroops(publicKey: string): Promise<bigint | null> {
    let account: Awaited<ReturnType<rpc.Server['getAccount']>>;
    try {
      account = await this.server.getAccount(publicKey);
    } catch (err) {
      if (isAccountNotFoundError(err)) return null;
      throw err;
    }
    const nativeBalance = account.balances.find(
      (b: { asset_type: string }) => b.asset_type === 'native',
    ) as { asset_type: 'native'; balance: string } | undefined;
    if (!nativeBalance) return null;
    return xlmToStroops(nativeBalance.balance);
  }

  /**
   * One client builder for every contract this service talks to, instead
   * of a near-identical copy per contract (five of them used to exist here,
   * differing only in which `Spec` was passed — plus a sixth inline copy in
   * `terminatePerpetual`, differing only in which keypair signs). `signer`
   * defaults to the always-hot `keypair` (settle/cancel/vault calls/wallet
   * deploys); `terminatePerpetual` is the one caller that passes
   * `deployerKeypair` instead, mirroring `deployMarket`'s own admin-identity
   * split.
   *
   * The cast is the one necessary "trust the SDK/spec" assertion this file
   * needs — `contract.Client`'s plain constructor (built from a pre-parsed
   * `Spec`, not the async `fromWasm<T>`/`fromWasmHash<T>` factories) has no
   * typed variant, so this is where that gap gets bridged, once, instead of
   * at every call site.
   */
  private buildClient<T>(spec: StellarContract.Spec, contractId: string, signer: Keypair = this.keypair) {
    return new StellarContract.Client(spec, {
      contractId,
      networkPassphrase: this.networkPassphrase,
      rpcUrl: this.rpcUrl,
      allowHttp: this.rpcUrl.startsWith('http://'),
      publicKey: signer.publicKey(),
      signTransaction: signer as unknown as StellarContract.ClientOptions['signTransaction'],
      server: this.server,
    }) as unknown as StellarContract.Client & T;
  }

  private marketClient(contractId: string) {
    return this.buildClient<MarketContractMethods>(marketSpec, contractId);
  }

  private perpetualClient(contractId: string) {
    return this.buildClient<PerpetualContractMethods>(perpetualSpec, contractId);
  }

  private mockRedstoneClient(contractId: string) {
    return this.buildClient<MockRedstoneContractMethods>(mockRedstoneSpec, contractId);
  }

  private factoryClient(contractId: string) {
    return this.buildClient<FactoryContractMethods>(factorySpec, contractId);
  }

  private vaultClient(contractId: string) {
    return this.buildClient<VaultContractMethods>(vaultSpec, contractId);
  }

  /**
   * Returns a `contract.Client` for `contractId`, building it via
   * `StellarContract.Client.from` at most once per process. Used for
   * contracts with no locally-vendored spec (SAC, Reflector), where
   * `Client.from` fetches the spec over RPC — caching avoids paying that
   * round trip on every request.
   */
  private getContractClient(contractId: string): Promise<StellarContract.Client> {
    const cached = this.contractClients.get(contractId);
    if (cached) return cached;
    const pending = StellarContract.Client.from({
      contractId,
      networkPassphrase: this.networkPassphrase,
      rpcUrl: this.rpcUrl,
      allowHttp: this.rpcUrl.startsWith('http://'),
      publicKey: this.keypair.publicKey(),
    }).catch((err) => {
      // Evict so a transient failure doesn't poison the cache forever.
      if (this.contractClients.get(contractId) === pending) {
        this.contractClients.delete(contractId);
      }
      throw err;
    });
    this.contractClients.set(contractId, pending);
    return pending;
  }

  /**
   * Every `contract.Client` method does an account-fetch + simulate step
   * before anything is signed or sent — confirmed live on testnet that this
   * step alone can fail transiently (`Account not found: G...` for an
   * account that demonstrably exists and was used seconds before and
   * after), the same class of RPC flakiness `execStellarCli` already
   * retries past for the CLI path, just never covered here. Safe to retry
   * unconditionally, unlike the CLI path's permanent/transient
   * classification: nothing has been submitted yet at this point, so a
   * retry can't double-submit anything, and a genuine contract-level
   * rejection can't surface here at all — that only appears via `.unwrap()`
   * on an already-successfully-returned `tx.result`, called separately
   * *after* this resolves, never wrapped by it. Deliberately does NOT wrap
   * `tx.signAndSend()` — retrying a send that may have actually landed
   * despite reporting failure is a different, harder problem
   * (`reconcileWithChain` is how `MarketService` already handles that for
   * settle/cancel specifically; blindly retrying here could double-submit).
   */
  private async withRpcRetry<T>(fn: () => Promise<T>, label?: string): Promise<T> {
    let lastErr: unknown;
    const prefix = label ? `[${label}] ` : '';
    for (let attempt = 1; attempt <= RPC_RETRY_ATTEMPTS; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        if (attempt === RPC_RETRY_ATTEMPTS) throw err;
        this.logger.warn(
          `${prefix}RPC call failed transiently (attempt ${attempt}/${RPC_RETRY_ATTEMPTS}), retrying: ${(err as Error).message}`,
        );
        await sleep(RPC_RETRY_DELAY_MS);
      }
    }
    throw lastErr;
  }

  // ---------- reads (simulated, no fee, no signature) ----------

  /** Full normalized on-chain market state —  via RPC with retry; bigints stringified and status enum unwrapped via . */
  async getMarketState(contractId: string): Promise<OnChainMarket> {
    const client = this.marketClient(contractId);
    const tx = await this.withRpcRetry(() => client.get_market(), `get_market(${contractId})`);
    return normalizeMarket(tx.result.unwrap());
  }

  /** YES/NO share balances (stroops) held by  in  —  via RPC with retry; returns raw bigints (not normalized). */
  async getPosition(contractId: string, address: string): Promise<[bigint, bigint]> {
    const client = this.marketClient(contractId);
    const tx = await this.withRpcRetry(() => client.get_position({ addr: address }), `get_position(${contractId})`);
    return tx.result;
  }

  /** Current YES/NO prices (bps, 0–10000) from the market AMM —  via RPC with retry; both legs unwrapped from the contract Result. */
  async getPrice(contractId: string): Promise<{ yesBps: number; noBps: number }> {
    const client = this.marketClient(contractId);
    const tx = await this.withRpcRetry(() => client.get_price(), `get_price(${contractId})`);
    const [yesBps, noBps] = tx.result.unwrap();
    return { yesBps, noBps };
  }

  /** Current effective swap fee (bps) per the market's volume-scaled fee curve — see `get_fee` in the contract. */
  async getFee(contractId: string): Promise<number> {
    const client = this.marketClient(contractId);
    const tx = await this.withRpcRetry(() => client.get_fee(), `get_fee(${contractId})`);
    return tx.result.unwrap();
  }

  // ---------- perpetual reads (simulated, no fee, no signature) ----------

  /** Full normalized on-chain perpetual state —  via RPC with retry; mirrors  but for the perpetual contract spec. */
  async getPerpetualState(contractId: string): Promise<OnChainPerpetual> {
    const client = this.perpetualClient(contractId);
    const tx = await this.withRpcRetry(() => client.get_market(), `get_market/perpetual(${contractId})`);
    return normalizePerpetual(tx.result.unwrap());
  }

  /** YES/NO share balances (stroops) held by  in a perpetual contract —  via RPC with retry; raw bigints, not normalized. */
  async getPerpetualPosition(contractId: string, address: string): Promise<[bigint, bigint]> {
    const client = this.perpetualClient(contractId);
    const tx = await this.withRpcRetry(() => client.get_position({ addr: address }), `get_position/perpetual(${contractId})`);
    return tx.result;
  }

  /** Current YES/NO prices (bps) from a perpetual contract AMM —  via RPC with retry; both legs unwrapped from the contract Result. */
  async getPerpetualPrice(contractId: string): Promise<{ yesBps: number; noBps: number }> {
    const client = this.perpetualClient(contractId);
    const tx = await this.withRpcRetry(() => client.get_price(), `get_price/perpetual(${contractId})`);
    const [yesBps, noBps] = tx.result.unwrap();
    return { yesBps, noBps };
  }

  /** Current effective swap fee (bps) per the perpetual contract volume-scaled fee curve —  via RPC with retry; mirrors  for markets. */
  async getPerpetualFee(contractId: string): Promise<number> {
    const client = this.perpetualClient(contractId);
    const tx = await this.withRpcRetry(() => client.get_fee(), `get_fee/perpetual(${contractId})`);
    return tx.result.unwrap();
  }

  /**
   * Admin-gated wind-down — see `polaris-contracts/README.md`'s "The
   * perpetual contract" for why this needs no price/oracle at all, unlike
   * `settle`. `initialize`'s `admin` is always `deployerPublicKey` (see
   * `deployPerpetual`), so this signs with `deployerKeypair`, mirroring
   * `deployMarket`'s own admin-identity split — matches on-chain
   * `require_auth()` against whichever key actually holds that role.
   */
  async terminatePerpetual(contractId: string): Promise<string> {
    return this.deployerAccountLock.run(async () => {
      const client = this.buildClient<PerpetualContractMethods>(perpetualSpec, contractId, this.deployerKeypair);
      const tx = await this.withRpcRetry(() => client.terminate({ admin: this.deployerKeypair.publicKey() }));
      const sent = await tx.signAndSend();
      return this.txHashOf(sent);
    });
  }

  /**
   * Pokes `polaris-mock-redstone` (see `polaris-contracts/README.md`) with
   * a fresh price before a checkpoint attempt — unlike Reflector's real
   * testnet oracle (which updates itself on its own ~300s cadence), this
   * mock only ever returns whatever was last set, so whoever exercises
   * `record_price_checkpoint` owns keeping it fresh. `decimals` must match
   * whatever the mock's own `decimals()` currently reports (defaults to 8,
   * matching the real RedStone wrapper's live-confirmed value — see that
   * README section) — a mismatch here doesn't corrupt anything on-chain
   * (the contract always re-reads `decimals()` itself), it would just make
   * the *price value* wrong by a power of 10, which the divergence check
   * against Lazer would then correctly reject.
   */
  async refreshMockRedstonePrice(contractId: string, priceCents: bigint, decimals = 8): Promise<string> {
    return this.accountLock.run(async () => {
      const client = this.mockRedstoneClient(contractId);
      const price = priceCents * 10n ** BigInt(decimals - 2);
      const timestamp = BigInt(Math.floor(Date.now() / 1000));
      const tx = await this.withRpcRetry(() => client.set_price({ price, timestamp }));
      const sent = await tx.signAndSend();
      return this.txHashOf(sent);
    });
  }

  /** Permissionless at the contract level (see `record_price_checkpoint`'s own doc comment in `polaris-contracts`) — signed here by this process's own keypair purely because *some* account has to pay the fee, same as `settle`/`cancel`. */
  async recordPriceCheckpoint(contractId: string, payload: Buffer): Promise<string> {
    return this.accountLock.run(async () => {
      const client = this.perpetualClient(contractId);
      const tx = await this.withRpcRetry(() => client.record_price_checkpoint({ payload }));
      const sent = await tx.signAndSend();
      return this.txHashOf(sent);
    });
  }

  // ---------- oracle-authorized writes ----------
  //
  // Every write that signs with this process's own keypair against its
  // single source account is wrapped in `accountLock.run` (see
  // account-lock.ts): settle, settleViaReflector, cancel, vaultWithdraw,
  // vaultRedeemFromMarket, deployWallet, initializeFactory,
  // recordPriceCheckpoint and refreshMockRedstonePrice. (`terminatePerpetual`
  // signs with `deployerKeypair` instead and is wrapped in
  // `deployerAccountLock.run`.) `signAndSend` internally fetches the
  // account's current sequence number before submitting — two of these
  // running concurrently (e.g. an admin-triggered settle while a scheduled
  // retry is also submitting) would otherwise race to read the same
  // sequence number and one submit fails with `tx_bad_seq`.

  async settle(contractId: string, payload: Buffer): Promise<string> {
    return this.accountLock.run(async () => {
      const client = this.marketClient(contractId);
      const tx = await this.withRpcRetry(() => client.settle({ payload }), `settle(${contractId})`);
      const sent = await tx.signAndSend();
      return this.txHashOf(sent);
    });
  }

  /**
   * `contracts/market`'s second settlement path — no Lazer payload, finalizes
   * against Reflector's live on-chain price alone (unanimous with RedStone
   * too, if configured). Added when Pyth's public Lazer access moved behind
   * a paid subscription (see `MarketService.trySettle`'s doc comment for
   * where this is actually called from). Only exists on markets deployed
   * from the wasm shipped alongside this change or later — a market
   * created from an older wasm has no `settle_via_reflector` function at
   * all, and this call fails with a plain "function not found" rather than
   * a typed contract error; `MarketService` treats that the same as any
   * other settle failure (falls through to the cancel fallback).
   */
  async settleViaReflector(contractId: string): Promise<string> {
    return this.accountLock.run(async () => {
      const client = this.marketClient(contractId);
      const tx = await this.withRpcRetry(() => client.settle_via_reflector(), `settle_via_reflector(${contractId})`);
      const sent = await tx.signAndSend();
      return this.txHashOf(sent);
    });
  }

  async cancel(contractId: string): Promise<string> {
    return this.accountLock.run(async () => {
      const client = this.marketClient(contractId);
      const tx = await this.withRpcRetry(() => client.cancel(), `cancel(${contractId})`);
      const sent = await tx.signAndSend();
      return this.txHashOf(sent);
    });
  }

  /**
   * Deploys a new smart-wallet instance for `publicKey` via the (already
   * deployed and configured) factory contract, with this process paying the
   * fee — so a brand-new user can get a working Soroban address before they
   * hold a single stroop. Returns the wallet's contract address, decoded
   * straight from the factory call's result.
   *
   * No wasm hash passed here — `deploy` takes only `public_key` now. It
   * used to accept a caller-chosen wasm hash too, which was a real,
   * confirmed-exploitable address-hijack vector (see
   * `polaris-contracts/README.md`'s "Factory wasm pinning" section): the
   * factory now always deploys its own pinned wallet code, set once via
   * `initializeFactory` below.
   */
  async deployWallet(factoryContractId: string, publicKey: Buffer): Promise<string> {
    return this.accountLock.run(async () => {
      const client = this.factoryClient(factoryContractId);
      const tx = await this.withRpcRetry(() => client.deploy({ public_key: publicKey }));
      const sent = await tx.signAndSend();
      return sent.result.unwrap();
    });
  }

  /**
   * One-time factory setup pinning which wallet wasm `deploy` will ever
   * run, and which WebAuthn relying-party `origin` every wallet it deploys
   * will be bound to — must be called once after deploying a fresh
   * `smart-wallet-factory` instance, before `deployWallet` will do
   * anything. `admin` here is only the authority to set this once; it has
   * no ongoing role over deployed wallets. See
   * `polaris-contracts/README.md`'s smart-wallet section for why `origin`
   * is fixed at factory setup rather than a per-deploy parameter.
   */
  async initializeFactory(factoryContractId: string, walletWasmHash: Buffer, origin: Buffer): Promise<string> {
    return this.accountLock.run(async () => {
      const client = this.factoryClient(factoryContractId);
      const tx = await this.withRpcRetry(() =>
        client.initialize({ admin: this.oraclePublicKey, wasm_hash: walletWasmHash, origin }),
      );
      const sent = await tx.signAndSend();
      sent.result.unwrap();
      return this.txHashOf(sent);
    });
  }

  /**
   * The address `deployWallet` would produce for `publicKey`, computed by
   * the factory contract's own `resolve` view — a free simulated read, no
   * transaction, no fee — without deploying anything. This is what makes a
   * passkey a portable identity: any caller can check whether a wallet
   * already exists for a given public key before prompting a "create
   * wallet" flow, using the exact on-chain address-derivation formula
   * rather than a reimplementation of it.
   */
  async resolveWallet(factoryContractId: string, publicKey: Buffer): Promise<string> {
    const client = this.factoryClient(factoryContractId);
    const tx = await this.withRpcRetry('resolve', factoryContractId, () => client.resolve({ public_key: publicKey }));
    return tx.result;
  }

  // ---------- capital-efficiency vault ----------
  //
  // See `polaris-contracts/README.md`'s "The capital-efficiency vault" for
  // the full design. This backend only ever withdraws from it (to seed a
  // new market's initial_liquidity) and reads its balance — deposits and
  // admin setup (`initialize`) are operator actions taken directly via the
  // Stellar CLI, not something the app itself does on anyone's behalf.

  /** Available capital, in stroops — checked before `MarketFactoryService` withdraws to seed a new market, so an underfunded vault fails loudly instead of a partial/confusing on-chain error. */
  async vaultBalance(vaultContractId: string): Promise<bigint> {
    const client = this.vaultClient(vaultContractId);
    const tx = await this.withRpcRetry('get_balance', vaultContractId, () => client.get_balance());
    return tx.result.unwrap();
  }

  /** Lifetime deposits, in stroops — always `>= vaultBalance` (this v1 vault has no LP-share accounting yet, see the contract's own doc comment). Powers the admin dashboard's Treasury view. */
  async vaultTotalDeposited(vaultContractId: string): Promise<bigint> {
    const client = this.vaultClient(vaultContractId);
    const tx = await this.withRpcRetry('get_total_deposited', vaultContractId, () => client.get_total_deposited());
    return tx.result.unwrap();
  }

  // ---------- SEP-41 token balances ----------
  //
  // Unlike every other client above, a SAC (Stellar Asset Contract — e.g.
  // the native XLM token) has no locally-vendored WASM/spec to build a
  // typed client from: it's a built-in, not something `polaris-contracts`
  // compiles. `contract.Client.from` fetches the SAC's standard spec
  // straight off the ledger instead, so this is the one client builder in
  // this file that isn't backed by `buildClient`.

  /**
   * A wallet's spendable collateral balance, in stroops — what the
   * frontend shows next to a signed-in wallet's address, and what
   * `email-auth.service.ts`'s best-effort faucet funding is trying to make
   * nonzero on first login. Read-only SEP-41 `balance(id)`; no signer
   * needed, `oraclePublicKey` is only the simulation's source account.
   */
  async tokenBalance(tokenContractId: string, holderAddress: string): Promise<bigint> {
    const client = await this.getContractClient(tokenContractId);
    const tx = await this.withRpcRetry('balance', tokenContractId, () =>
      (client as unknown as SacBalanceClient).balance({
        id: holderAddress,
      }),
    );
    return tx.result;
  }

  /** Moves `amount` stroops from the vault to this process's own account, to fund a new market's `initial_liquidity` — the same account `deployMarket` already transfers that liquidity from. */
  async vaultWithdraw(vaultContractId: string, amount: bigint): Promise<string> {
    return this.accountLock.run(async () => {
      const client = this.vaultClient(vaultContractId);
      const tx = await this.withRpcRetry(() =>
        client.withdraw({
          admin: this.oraclePublicKey,
          to: this.oraclePublicKey,
          amount,
        }),
      );
      const sent = await tx.signAndSend();
      sent.result.unwrap();
      return this.txHashOf(sent);
    });
  }

  /** Moves a finalized market's remaining payout back into the vault's shared custody — the counterpart `MarketFactoryService` never called after seeding a market via `vaultWithdraw`, leaving payouts stuck outside the vault indefinitely. */
  async vaultRedeemFromMarket(vaultContractId: string, marketContractId: string): Promise<string> {
    return this.accountLock.run(async () => {
      const client = this.vaultClient(vaultContractId);
      const tx = await this.withRpcRetry(() =>
        client.redeem_from_market({
          admin: this.oraclePublicKey,
          market: marketContractId,
        }),
      );
      const sent = await tx.signAndSend();
      sent.result.unwrap();
      return this.txHashOf(sent);
    });
  }

  // ---------- market deployment (Stellar CLI) ----------
  //
  // Every other write in this service goes through `contract.Client`,
  // in-process, over RPC. Market *deployment* is the one exception, kept as
  // a CLI shell-out (`stellar contract deploy` + `invoke initialize`)
  // deliberately: computing a freshly-created contract's address correctly
  // from raw `createCustomContract`/upload operations, with no live network
  // in this build environment to verify the derivation against, is a
  // meaningfully riskier reimplementation than calling the CLI tool that
  // the whole ecosystem already relies on to get this right. Everything
  // downstream of a market existing (buy/sell/settle/cancel/redeem) is
  // exercised in-process and unit-tested; this one path trades a small
  // amount of deploy-time robustness (see the contracts repo's Fly.io
  // gotchas: `libdbus-1-3`) for correctness confidence on the piece most
  // likely to silently misbehave if hand-rolled blind.
  //
  // `--source` is passed the *named* CLI identity `deployerCliIdentity`
  // (`polaris-oracle-deployer`), never the raw secret — the secret is
  // registered with the CLI once per process by `ensureDeployerCliIdentity`
  // (see its doc comment), which writes it to the child's stdin rather than
  // argv. Uses `deployerSecretKey`/`deployerPublicKey`, not the main oracle
  // key — `initialize`'s `admin` parameter is set to the *deployer's*
  // public address below, and `admin.require_auth()` needs whichever key
  // signs this transaction to match it. See the field doc comment on
  // `deployerKeypair` for why this split is safe and worth having.
  async deployMarket(params: CreateMarketParams): Promise<{ contractId: string; initTxHash: string }> {
    return this.deployAndInitialize(
      'market',
      'wasm/polaris_market.wasm',
      '--source',
      this.deployerCliIdentity,
      '--network',
      network,
      '--rpc-url',
      this.rpcUrl,
      '--network-passphrase',
      this.networkPassphrase,
    ]);
    const contractId = extractContractId(deploy.stdout);
    this.logger.log(`deployed market contract ${contractId}`);

    // The freshly deployed contract isn't always visible to the RPC node
    // `initialize` immediately queries next — a bare wait here cuts down how
    // often the retry below is actually needed, rather than relying on it
    // to paper over an avoidable race every time.
    await this.waitForContractVisible(contractId);

    const initArgs = [
      'contract',
      'invoke',
      '--id',
      contractId,
      '--source',
      this.deployerCliIdentity,
      '--network',
      network,
      '--rpc-url',
      this.rpcUrl,
      '--network-passphrase',
      this.networkPassphrase,
      '--',
      'initialize',
      '--admin',
      this.deployerPublicKey,
      '--collateral',
      params.collateralAsset,
      '--strike_price',
      params.strikePriceCents.toString(),
      '--expiry',
      params.expiry.toString(),
      '--grace_period',
      params.gracePeriodSecs.toString(),
      '--lazer_contract',
      params.lazerContract,
      '--feed_id',
      params.feedId.toString(),
      '--base_fee_bps',
      params.baseFeeBps.toString(),
      '--min_fee_bps',
      params.minFeeBps.toString(),
      '--treasury',
      params.treasury,
      '--initial_liquidity',
      params.initialLiquidityStroops.toString(),
      '--reflector',
      buildReflectorConfigArg(params),
      // `initialize`'s 13th param, `Option<OracleFeedConfig>` — RedStone
      // has no testnet deployment (see polaris-contracts/README.md's "A
      // third oracle: RedStone"), so this stays unconditionally `None`.
      // `null` confirmed live as the CLI's encoding for an omitted
      // optional struct arg (its own error message for a missing field
      // elsewhere literally suggests this: "For optional values, use null
      // for none or the expected value type").
      '--redstone',
      'null',
    ];

    try {
      const invoke = await this.execStellarCli(initArgs);
      return { contractId, initTxHash: invoke.stdout.trim() };
    } catch (err) {
      // Confirmed live: the CLI's own submission can succeed on-chain while
      // still reporting a client-side failure (its result-polling hit a
      // hiccup and, per the doc comment on PERMANENT_CONTRACT_ERROR, a
      // second internal attempt then simulates against the now-initialized
      // contract and reports the *simulation's* rejection instead) — the
      // exact same "crash between on-chain success and this backend
      // recording it" shape as MarketService.reconcileWithChain, just for
      // deploy instead of settle/cancel. Without this check, a genuinely
      // successful deploy would be reported as a failure and — for
      // MarketFactoryService specifically — the vault capital that already
      // funded this real, open market would never get an entry in
      // MarketRepository, so it would never get settlement timers armed.
      if (!StellarService.isAlreadyInitializedError(err)) throw err; // not AlreadyInitialized (#2)
      const state = await this.getMarketState(contractId);
      if (state.status !== 'Open') throw err; // genuinely uninitialized/broken — the AlreadyInitialized report was accurate, not a false negative
      this.logger.warn(
        `initialize on ${contractId} reported AlreadyInitialized but the contract is Open on-chain — treating as already succeeded, not a failure (no initTxHash available for this reconciled path)`,
      );
      return { contractId, initTxHash: '' };
    }
  }

  /**
   * Reads Reflector Network's own current price directly on-chain,
   * bypassing Pyth's Hermes HTTP API entirely. Added after Hermes' public
   * `hermes.pyth.network` started rejecting every `/v2/updates/price/latest`
   * request with a bare 401, for every feed and every endpoint variant
   * tried — confirmed live, from multiple networks, that this is a global
   * change on Pyth's hosted instance and not something wrong with this
   * backend's own request (see `MarketFactoryService.createMarketFor`'s
   * doc comment for where this is used as the fallback). Reflector is
   * already a trusted, no-API-key dependency for on-chain settlement
   * corroboration, so it doubles as the off-chain strike-price source too
   * rather than wiring in a third provider just for this. Uses the same
   * CLI shell-out this class already uses for deploys (see `deployMarket`'s
   * doc comment for why that path isn't reimplemented via `contract.Client`
   * — the same reasoning applies here: no local wasm for an external
   * contract to build a typed `contract.Spec` from, and the CLI's own
   * `--asset`/JSON argument encoding is already proven correct against
   * this exact contract elsewhere in this codebase).
   */
  async getReflectorPriceCents(reflectorContract: string, asset: string): Promise<bigint> {
    // Read-only simulation via contract.Client (like tokenBalance): no CLI
    // process and no secret — oraclePublicKey is only the simulation source.
    const client = (await this.getContractClient(reflectorContract)) as unknown as {
      lastprice(args: { asset: { tag: 'Other'; values: [string] } }): Promise<StellarContract.AssembledTransaction<{ price: bigint; timestamp: bigint } | undefined | null>>;
      decimals(): Promise<StellarContract.AssembledTransaction<number>>;
    };
    const [priceTx, decimalsTx] = await Promise.all([
      this.withRpcRetry(() => client.lastprice({ asset: { tag: 'Other', values: [asset] } })),
      this.withRpcRetry(() => client.decimals()),
    ]);
    return parseReflectorPrice(priceTx.result, decimalsTx.result, asset);
  }

  /**
   * Same deploy-then-initialize CLI shell-out as `deployMarket`, for
   * `polaris-perpetual` — no strike/expiry/grace_period/feed_id (none
   * exist on this contract). `price_oracle` is set from `params.priceOracle`
   * when provided (a Lazer+Reflector[+RedStone] bundle — see
   * `polaris-contracts/README.md`'s "A third oracle: RedStone"); it defaults
   * to `null` (i.e. `price_oracle: None`) when omitted, as before this was
   * wired. `record_price_checkpoint` is consequently not exposed anywhere in
   * this backend either — see `PerpetualController`.
   */
  async deployPerpetual(params: CreatePerpetualParams): Promise<{ contractId: string; initTxHash: string }> {
    return this.deployAndInitialize(
      'perpetual',
      'wasm/polaris_perpetual.wasm',
      [
        'initialize',
        '--admin',
        this.deployerPublicKey,
        '--collateral',
        params.collateralAsset,
        '--base_fee_bps',
        params.baseFeeBps.toString(),
        '--min_fee_bps',
        params.minFeeBps.toString(),
        '--treasury',
        params.treasury,
        '--initial_liquidity',
        params.initialLiquidityStroops.toString(),
        '--price_oracle',
        params.priceOracle ? buildPriceOracleArg(params.priceOracle) : 'null',
      ],
      (id) => this.getPerpetualState(id),
    );
  }

  /**
   * Shared tail of `deployMarket` / `deployPerpetual`: `contract deploy`,
   * contract-id extraction, the propagation wait, `initialize`, and the
   * AlreadyInitialized reconciliation. `initArgs` is everything after the
   * `--` (the function name and its params); `readState` is the contract's
   * own state reader, used only to confirm an AlreadyInitialized report.
   */
  private async deployAndInitialize(
    label: 'market' | 'perpetual',
    wasmPath: string,
    initArgs: string[],
    readState: (contractId: string) => Promise<{ status: string }>,
  ): Promise<{ contractId: string; initTxHash: string }> {
    await this.ensureDeployerCliIdentity();
    const network = this.config.get<string>('stellarNetwork')!;
    const deploy = await this.execStellarCli([
      'contract',
      'deploy',
      '--wasm',
      wasmPath,
      '--source',
      this.deployerCliIdentity,
      '--network',
      network,
      '--rpc-url',
      this.rpcUrl,
      '--network-passphrase',
      this.networkPassphrase,
    ]);
    const contractId = extractContractId(deploy.stdout);
    this.logger.log(`deployed ${label} contract ${contractId}`);

    await this.waitForContractVisible(contractId);

    const invokeArgs = [
      'contract',
      'invoke',
      '--id',
      contractId,
      '--source',
      this.deployerCliIdentity,
      '--network',
      network,
      '--rpc-url',
      this.rpcUrl,
      '--network-passphrase',
      this.networkPassphrase,
      '--',
      ...initArgs,
    ];

    try {
      const invoke = await this.execStellarCli(invokeArgs);
      return { contractId, initTxHash: invoke.stdout.trim() };
    } catch (err) {
      // Confirmed live: the CLI's own submission can succeed on-chain while
      // still reporting a client-side failure (its result-polling hit a
      // hiccup and, per the doc comment on PERMANENT_CONTRACT_ERROR, a
      // second internal attempt then simulates against the now-initialized
      // contract and reports the *simulation's* rejection instead) — the
      // exact same "crash between on-chain success and this backend
      // recording it" shape as MarketService.reconcileWithChain, just for
      // deploy instead of settle/cancel. Without this check, a genuinely
      // successful deploy would be reported as a failure and — for
      // MarketFactoryService specifically — the vault capital that already
      // funded this real, open market would never get an entry in
      // MarketRepository, so it would never get settlement timers armed.
      const message = (err as { stderr?: string; message: string }).stderr ?? (err as Error).message;
      if (!/Error\(Contract, #2\)/.test(message)) throw err; // #2 = AlreadyInitialized, see the contract's Error enum
      const state = await readState(contractId);
      if (state.status !== 'Open') throw err; // genuinely uninitialized/broken — the AlreadyInitialized report was accurate, not a false negative
      this.logger.warn(
        `initialize on ${contractId} reported AlreadyInitialized but the contract is Open on-chain — treating as already succeeded, not a failure (no initTxHash available for this reconciled path)`,
      );
      return { contractId, initTxHash: '' };
    }
  }

  /**
   * Registers `deployerSecretKey` with the local `stellar` CLI under the
   * named identity `deployerCliIdentity`, so `--source polaris-oracle-deployer`
   * resolves in a fresh container (the runtime image starts with an empty
   * CLI config as the `node` user). Memoised in `deployerCliIdentityReady`
   * so it runs at most once per process; a failed registration clears the
   * memo so a later deploy can retry.
   *
   * The secret is written to the child's stdin (`stellar keys add <name>
   * --secret-key` prompts for it) and never appears in argv. The thrown
   * error is sanitized so the secret cannot leak through it.
   */
  private ensureDeployerCliIdentity(): Promise<void> {
    if (!this.deployerCliIdentityReady) {
      this.deployerCliIdentityReady = this.registerDeployerCliIdentity().catch((err) => {
        this.deployerCliIdentityReady = null;
        throw err;
      });
    }
    return this.deployerCliIdentityReady;
  }

  private async registerDeployerCliIdentity(): Promise<void> {
    const args = ['keys', 'add', this.deployerCliIdentity, '--secret-key'];
    try {
      await new Promise<void>((resolve, reject) => {
        const child = execFile(
          'stellar',
          args,
          { timeout: CLI_TIMEOUT_MS, killSignal: 'SIGKILL' },
          (err, _stdout, stderr) => {
            if (err) {
              const message = (stderr && stderr.trim()) || err.message;
              reject(new Error(message));
              return;
            }
            resolve();
          },
        );
        child.stdin?.end(`${this.deployerSecretKey}\n`);
      });
    } catch (err) {
      const message = sanitizeCliError(
        (err as { stderr?: string; message: string }).stderr ?? (err as Error).message,
        [this.deployerSecretKey],
      );
      throw new Error(
        `[StellarService] failed to register deployer CLI identity "${this.deployerCliIdentity}": ${summaryLine(message)}`,
      );
    }
  }

  /** Runs a `stellar` CLI call, retrying past the transient failures identified by `isTransientStellarCliError`. Permanent errors (classified by `PERMANENT_CONTRACT_ERROR`) fail immediately — retrying a genuine error (bad params, insufficient balance) would just waste time before failing anyway. */
  private async execStellarCli(
    args: string[],
    attempts = CLI_RETRY_ATTEMPTS,
  ): Promise<{ stdout: string; stderr: string }> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return await execFileAsync('stellar', args, { timeout: CLI_TIMEOUT_MS, killSignal: 'SIGKILL' });
      } catch (err) {
        lastErr = err;
        const timedOut = (err as { killed?: boolean }).killed === true;
        const message = timedOut
          ? `stellar CLI timed out after ${CLI_TIMEOUT_MS}ms`
          : ((err as { stderr?: string; message: string }).stderr ?? (err as Error).message);
        if (timedOut && attempt === attempts) throw sanitizeCliError(new Error(message));
        if (attempt === attempts || (!timedOut && !isTransientStellarCliError(message))) {
          throw sanitizeCliError(err);
        }
        this.logger.warn(
          `stellar CLI call failed transiently (attempt ${attempt}/${attempts}), retrying: ${summaryLine(message)}`,
        );
        await sleep(CLI_RETRY_DELAY_MS);
      }
    }
    throw sanitizeCliError(lastErr);
  }

  /** Polls the RPC for the contract instance entry until visible (up to 30s), so `initialize` doesn't race deploy propagation. */
  private async waitForContractVisible(contractId: string): Promise<void> {
    const deadline = Date.now() + CONTRACT_VISIBLE_TIMEOUT_MS;
    for (;;) {
      try {
        await this.server.getContractData(contractId, xdr.ScVal.scvLedgerKeyContractInstance());
        return;
      } catch {
        // not found yet (or transient RPC error): keep polling until the deadline
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `deployed contract ${contractId} not visible on the RPC after ${CONTRACT_VISIBLE_TIMEOUT_MS}ms; it is deployed but uninitialized and must be recovered manually`,
        );
      }
      await sleep(CONTRACT_VISIBLE_POLL_MS);
    }
  }
}

/**
 * The exact shape `contract.Spec` decodes the Rust `Market` struct into:
 * verified against `spec.js`'s `structToNative`/`unionToNative` (exact
 * Rust field names, no case conversion; the `MarketStatus` union as
 * `{ tag: 'Open' }` rather than a bare string) rather than assumed —
 * see `normalizeMarket` below for the translation to the REST-facing shape.
 */
interface RawOnChainMarket {
  admin: string;
  collateral: string;
  strike_price: bigint;
  expiry: bigint;
  grace_period: bigint;
  lazer_contract: string;
  feed_id: number;
  base_fee_bps: number;
  min_fee_bps: number;
  treasury: string;
  status: { tag: 'Open' | 'ResolvedYes' | 'ResolvedNo' | 'Cancelled' };
  final_price: bigint;
  pool_yes: bigint;
  pool_no: bigint;
  total_supply: bigint;
  initial_liquidity: bigint;
}

/** Raw `contract.Spec`-decoded `Perpetual` — see `RawOnChainMarket`'s doc comment for why this isn't assumed to line up with `OnChainPerpetual`'s field names/casing without an explicit translation. */
interface RawOnChainPerpetual {
  admin: string;
  collateral: string;
  base_fee_bps: number;
  min_fee_bps: number;
  treasury: string;
  status: { tag: 'Open' | 'Terminated' };
  pool_yes: bigint;
  pool_no: bigint;
  total_supply: bigint;
  initial_liquidity: bigint;
  last_price_cents: bigint;
  last_price_at: bigint;
}

/**
 * True only for the SDK's "account does not exist" shape — a `NotFoundError`
 * or an HTTP 404 — so `getAccountXlmBalanceStroops` can distinguish an
 * unfunded account from an RPC outage.
 */
function isAccountNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; status?: number; response?: { status?: number }; message?: string };
  if (e.name === 'NotFoundError') return true;
  if (e.status === 404 || e.response?.status === 404) return true;
  return typeof e.message === 'string' && /\b404\b|not found/i.test(e.message);
}

/**
 * Exact XLM-string → stroops conversion (7 decimal places), avoiding the
 * float rounding `parseFloat(balance) * 10_000_000` introduces.
 */
function xlmToStroops(balance: string): bigint {
  const trimmed = balance.trim();
  const negative = trimmed.startsWith('-');
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [wholePart, fracPart = ''] = unsigned.split('.');
  const whole = wholePart === '' ? '0' : wholePart;
  const frac = (fracPart + '0000000').slice(0, 7);
  const stroops = BigInt(whole) * 10_000_000n + BigInt(frac);
  return negative ? -stroops : stroops;
}

function normalizePerpetual(raw: RawOnChainPerpetual): OnChainPerpetual {
  return {
    admin: raw.admin,
    collateral: raw.collateral,
    baseFeeBps: raw.base_fee_bps,
    minFeeBps: raw.min_fee_bps,
    treasury: raw.treasury,
    status: raw.status.tag,
    poolYes: raw.pool_yes.toString(),
    poolNo: raw.pool_no.toString(),
    totalSupply: raw.total_supply.toString(),
    initialLiquidity: raw.initial_liquidity.toString(),
    lastPriceCents: raw.last_price_cents.toString(),
    lastPriceAt: raw.last_price_at.toString(),
  };
}

function normalizeMarket(raw: RawOnChainMarket): OnChainMarket {
  return {
    admin: raw.admin,
    collateral: raw.collateral,
    strikePrice: raw.strike_price.toString(),
    expiry: raw.expiry.toString(),
    gracePeriod: raw.grace_period.toString(),
    lazerContract: raw.lazer_contract,
    feedId: raw.feed_id,
    baseFeeBps: raw.base_fee_bps,
    minFeeBps: raw.min_fee_bps,
    treasury: raw.treasury,
    status: raw.status.tag,
    finalPrice: raw.final_price.toString(),
    poolYes: raw.pool_yes.toString(),
    poolNo: raw.pool_no.toString(),
    totalSupply: raw.total_supply.toString(),
    initialLiquidity: raw.initial_liquidity.toString(),
  };
}
