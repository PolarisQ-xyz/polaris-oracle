import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Account, Contract, Keypair, rpc, scValToNative, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { contract as StellarContract } from '@stellar/stellar-sdk';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { marketSpec, perpetualSpec, factorySpec, vaultSpec, mockRedstoneSpec } from './contracts';
import { priceToStrikeCents } from './pyth-price';
import { createRpcServer } from './rpc-server';
import { sendingServer, TransactionRejectedError } from './sending-server';
import { withSourceAccount } from './source-account-lock';
import type { OnChainMarket } from './market.types';
import type { OnChainPerpetual } from './perpetual.types';

const execFileAsync = promisify(execFile);

const CLI_RETRY_ATTEMPTS = 3;
const CLI_RETRY_DELAY_MS = 2000;
const RPC_RETRY_ATTEMPTS = 3;
const RPC_RETRY_DELAY_MS = 1000;
/** Gives the deployed contract a moment to propagate before `initialize` looks for it — see `deployMarket`. */
const DEPLOY_TO_INIT_DELAY_MS = 1500;
/** `contract.Client` transactions expire 5 minutes after they are built; the extra covers clock skew and ledger lag. */
const TX_VALIDITY_MS = 7 * 60 * 1000;
/** A hung CLI process would otherwise hold its feed, and the source account, forever. */
const CLI_TIMEOUT_MS = 120_000;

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

/** The CLI's own `❌ error: ...` line if there is one — its stderr is otherwise multiple `ℹ️` progress lines followed by that summary, not necessarily last (a trailing diagnostic event dump can follow it). Falls back to the first line for a message with no such marker. */
function summaryLine(message: string): string {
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
    market_id: string;
  }): Promise<StellarContract.AssembledTransaction<StellarContract.Result<bigint>>>;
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
export class StellarService {
  private readonly logger = new Logger(StellarService.name);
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
  readonly networkPassphrase: string;
  readonly rpcUrl: string;
  private readonly maxInclusionFee: number;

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
    this.maxInclusionFee = this.config.get<number>('maxInclusionFeeStroops')!;
    this.server = createRpcServer(this.rpcUrl);
  }

  get oraclePublicKey(): string {
    return this.keypair.publicKey();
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
   * One client builder for every contract this service talks to, instead
   * of a near-identical copy per contract (five of them used to exist here,
   * differing only in which `Spec` was passed — plus a sixth inline copy in
   * `terminatePerpetual`, differing only in which keypair signs). `signer`
   * defaults to the always-hot `keypair` (settle/cancel/vault calls/wallet
   * deploys); `terminatePerpetual` is the one caller that passes
   * `deployerKeypair` instead, mirroring `deployMarket`'s own admin-identity
   * split.
   *
   * `signer: null` is for reads. Without an account the SDK skips fetching
   * its sequence number, which a simulation doesn't use: one network call
   * instead of two, so half the chances to fail when the RPC is struggling.
   *
   * The cast is the one necessary "trust the SDK/spec" assertion this file
   * needs — `contract.Client`'s plain constructor (built from a pre-parsed
   * `Spec`, not the async `fromWasm<T>`/`fromWasmHash<T>` factories) has no
   * typed variant, so this is where that gap gets bridged, once, instead of
   * at every call site.
   */
  private buildClient<T>(spec: StellarContract.Spec, contractId: string, signer: Keypair | null = this.keypair) {
    // Not in the SDK's type for client options, but it passes them all on to each call.
    const callDefaults: StellarContract.MethodOptions = { fee: String(this.maxInclusionFee) };
    return new StellarContract.Client(spec, {
      contractId,
      networkPassphrase: this.networkPassphrase,
      rpcUrl: this.rpcUrl,
      allowHttp: this.rpcUrl.startsWith('http://'),
      publicKey: signer?.publicKey(),
      signTransaction: (signer ?? undefined) as unknown as StellarContract.ClientOptions['signTransaction'],
      server: sendingServer(this.server),
      ...callDefaults,
    }) as unknown as StellarContract.Client & T;
  }

  private marketClient(contractId: string, signer?: null) {
    return this.buildClient<MarketContractMethods>(marketSpec, contractId, signer);
  }

  private perpetualClient(contractId: string, signer?: null) {
    return this.buildClient<PerpetualContractMethods>(perpetualSpec, contractId, signer);
  }

  private mockRedstoneClient(contractId: string) {
    return this.buildClient<MockRedstoneContractMethods>(mockRedstoneSpec, contractId);
  }

  private factoryClient(contractId: string, signer?: null) {
    return this.buildClient<FactoryContractMethods>(factorySpec, contractId, signer);
  }

  private vaultClient(contractId: string, signer?: null) {
    return this.buildClient<VaultContractMethods>(vaultSpec, contractId, signer);
  }

  /**
   * Every `contract.Client` method does an account-fetch + simulate step
   * before anything is signed or sent — confirmed live on testnet that this
   * step alone can fail transiently (the SDK reports any failed account
   * fetch, a timeout included, as `Account not found: G...`), the same class of RPC flakiness `execStellarCli` already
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
  private async withRpcRetry<T>(label: string, contractId: string, fn: () => Promise<T>): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= RPC_RETRY_ATTEMPTS; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        const msg = `RPC call failed [${label} @ ${contractId}] (attempt ${attempt}/${RPC_RETRY_ATTEMPTS}): ${(err as Error).message}`;
        if (attempt === RPC_RETRY_ATTEMPTS) {
          this.logger.error(msg);
          throw err;
        }
        this.logger.warn(`${msg}, retrying`);
        await sleep(RPC_RETRY_DELAY_MS);
      }
    }
    throw lastErr;
  }

  /**
   * Build + simulate (retried) then sign + send (never retried, see
   * `withRpcRetry`), holding the source account's lock throughout so the
   * sequence number read while building is still the next one when sending.
   * `onSigned` gets the transaction hash before it is sent, so a caller that
   * persists it can always find out later what happened, even if the send
   * itself times out after the network accepted it. Throws
   * `TransactionRejectedError` if the transaction certainly had no effect;
   * the SDK itself returns normally when one ends as FAILED.
   */
  private send<T>(
    label: string,
    contractId: string,
    signer: Keypair,
    build: () => Promise<StellarContract.AssembledTransaction<T>>,
    onSigned?: (txHash: string) => void,
  ): Promise<StellarContract.SentTransaction<T>> {
    return withSourceAccount(signer.publicKey(), async () => {
      const tx = await this.withRpcRetry(label, contractId, build);
      try {
        let sent: StellarContract.SentTransaction<T>;
        if (onSigned) {
          await tx.sign();
          onSigned(tx.signed!.hash().toString('hex'));
          sent = await tx.send();
        } else {
          sent = await tx.signAndSend();
        }
        if (sent.getTransactionResponse?.status === rpc.Api.GetTransactionStatus.FAILED) {
          throw new TransactionRejectedError(
            `${label} on ${contractId} failed on-chain (tx ${sent.sendTransactionResponse?.hash})`,
          );
        }
        return sent;
      } catch (err) {
        if (err instanceof StellarContract.SentTransaction.Errors.SendFailed) {
          throw new TransactionRejectedError(`${label} on ${contractId} was refused by the network: ${err.message}`);
        }
        throw err;
      }
    });
  }

  // ---------- reads (simulated, no fee, no signature) ----------

  async getMarketState(contractId: string): Promise<OnChainMarket> {
    const client = this.marketClient(contractId, null);
    const tx = await this.withRpcRetry('get_market', contractId, () => client.get_market());
    return normalizeMarket(tx.result.unwrap());
  }

  async getPosition(contractId: string, address: string): Promise<[bigint, bigint]> {
    const client = this.marketClient(contractId, null);
    const tx = await this.withRpcRetry('get_position', contractId, () => client.get_position({ addr: address }));
    return tx.result;
  }

  async getPrice(contractId: string): Promise<{ yesBps: number; noBps: number }> {
    const client = this.marketClient(contractId, null);
    const tx = await this.withRpcRetry('get_price', contractId, () => client.get_price());
    const [yesBps, noBps] = tx.result.unwrap();
    return { yesBps, noBps };
  }

  /** Current effective swap fee (bps) per the market's volume-scaled fee curve — see `get_fee` in the contract. */
  async getFee(contractId: string): Promise<number> {
    const client = this.marketClient(contractId, null);
    const tx = await this.withRpcRetry('get_fee', contractId, () => client.get_fee());
    return tx.result.unwrap();
  }

  // ---------- perpetual reads (simulated, no fee, no signature) ----------

  async getPerpetualState(contractId: string): Promise<OnChainPerpetual> {
    const client = this.perpetualClient(contractId, null);
    const tx = await this.withRpcRetry('get_market', contractId, () => client.get_market());
    return normalizePerpetual(tx.result.unwrap());
  }

  async getPerpetualPosition(contractId: string, address: string): Promise<[bigint, bigint]> {
    const client = this.perpetualClient(contractId, null);
    const tx = await this.withRpcRetry('get_position', contractId, () => client.get_position({ addr: address }));
    return tx.result;
  }

  async getPerpetualPrice(contractId: string): Promise<{ yesBps: number; noBps: number }> {
    const client = this.perpetualClient(contractId, null);
    const tx = await this.withRpcRetry('get_price', contractId, () => client.get_price());
    const [yesBps, noBps] = tx.result.unwrap();
    return { yesBps, noBps };
  }

  async getPerpetualFee(contractId: string): Promise<number> {
    const client = this.perpetualClient(contractId, null);
    const tx = await this.withRpcRetry('get_fee', contractId, () => client.get_fee());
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
    const client = this.buildClient<PerpetualContractMethods>(perpetualSpec, contractId, this.deployerKeypair);
    const sent = await this.send('terminate', contractId, this.deployerKeypair, () =>
      client.terminate({ admin: this.deployerKeypair.publicKey() }),
    );
    return sent.sendTransactionResponse?.hash ?? sent.getTransactionResponse?.txHash ?? '';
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
    const client = this.mockRedstoneClient(contractId);
    const price = priceCents * 10n ** BigInt(decimals - 2);
    const timestamp = BigInt(Math.floor(Date.now() / 1000));
    const sent = await this.send('set_price', contractId, this.keypair, () => client.set_price({ price, timestamp }));
    return sent.sendTransactionResponse?.hash ?? sent.getTransactionResponse?.txHash ?? '';
  }

  /** Permissionless at the contract level (see `record_price_checkpoint`'s own doc comment in `polaris-contracts`) — signed here by this process's own keypair purely because *some* account has to pay the fee, same as `settle`/`cancel`. */
  async recordPriceCheckpoint(contractId: string, payload: Buffer): Promise<string> {
    const client = this.perpetualClient(contractId);
    const sent = await this.send('record_price_checkpoint', contractId, this.keypair, () => client.record_price_checkpoint({ payload }));
    return sent.sendTransactionResponse?.hash ?? sent.getTransactionResponse?.txHash ?? '';
  }

  // ---------- oracle-authorized writes ----------

  async settle(contractId: string, payload: Buffer): Promise<string> {
    const client = this.marketClient(contractId);
    const sent = await this.send('settle', contractId, this.keypair, () => client.settle({ payload }));
    return sent.sendTransactionResponse?.hash ?? sent.getTransactionResponse?.txHash ?? '';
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
    const client = this.marketClient(contractId);
    const sent = await this.send('settle_via_reflector', contractId, this.keypair, () => client.settle_via_reflector());
    return sent.sendTransactionResponse?.hash ?? sent.getTransactionResponse?.txHash ?? '';
  }

  async cancel(contractId: string): Promise<string> {
    const client = this.marketClient(contractId);
    const sent = await this.send('cancel', contractId, this.keypair, () => client.cancel());
    return sent.sendTransactionResponse?.hash ?? sent.getTransactionResponse?.txHash ?? '';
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
    const client = this.factoryClient(factoryContractId);
    const sent = await this.send('deploy', factoryContractId, this.keypair, () => client.deploy({ public_key: publicKey }));
    return sent.result.unwrap();
  }

  /** The deployed wallet for `publicKey`, or `undefined` if it doesn't exist on-chain yet. */
  async findWallet(factoryContractId: string, publicKey: Buffer): Promise<string | undefined> {
    const address = await this.resolveWallet(factoryContractId, publicKey);
    const { entries } = await this.withRpcRetry('getLedgerEntries', address, () =>
      this.server.getLedgerEntries(new Contract(address).getFootprint()),
    );
    return entries.length > 0 ? address : undefined;
  }

  /**
   * `deployWallet`, but a repeat for the same key returns the existing
   * wallet. The factory traps on a second deploy, and a first attempt can
   * land on-chain while its caller sees a timeout, so a failure is only
   * real if the wallet still isn't there afterwards.
   */
  async ensureWallet(factoryContractId: string, publicKey: Buffer): Promise<string> {
    try {
      return await this.deployWallet(factoryContractId, publicKey);
    } catch (err) {
      const existing = await this.findWallet(factoryContractId, publicKey).catch(() => undefined);
      if (existing) return existing;
      throw err;
    }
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
    const client = this.factoryClient(factoryContractId);
    const sent = await this.send('initialize', factoryContractId, this.keypair, () =>
      client.initialize({ admin: this.oraclePublicKey, wasm_hash: walletWasmHash, origin }),
    );
    sent.result.unwrap();
    return sent.sendTransactionResponse?.hash ?? sent.getTransactionResponse?.txHash ?? '';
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
    const client = this.factoryClient(factoryContractId, null);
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
    const client = this.vaultClient(vaultContractId, null);
    const tx = await this.withRpcRetry('get_balance', vaultContractId, () => client.get_balance());
    return tx.result.unwrap();
  }

  /** Lifetime deposits, in stroops — always `>= vaultBalance` (this v1 vault has no LP-share accounting yet, see the contract's own doc comment). Powers the admin dashboard's Treasury view. */
  async vaultTotalDeposited(vaultContractId: string): Promise<bigint> {
    const client = this.vaultClient(vaultContractId, null);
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

  private readonly tokenClients = new Map<string, Promise<StellarContract.Client>>();

  /** Kept per token: its spec never changes, and fetching it again would double the cost of every balance read. A failed fetch isn't kept. */
  private tokenClient(tokenContractId: string): Promise<StellarContract.Client> {
    const cached = this.tokenClients.get(tokenContractId);
    if (cached) return cached;
    const client = this.withRpcRetry('spec', tokenContractId, () =>
      StellarContract.Client.from({
        contractId: tokenContractId,
        networkPassphrase: this.networkPassphrase,
        rpcUrl: this.rpcUrl,
        allowHttp: this.rpcUrl.startsWith('http://'),
        server: this.server,
      }),
    );
    this.tokenClients.set(tokenContractId, client);
    client.catch(() => this.tokenClients.delete(tokenContractId));
    return client;
  }

  /**
   * A wallet's spendable collateral balance, in stroops — what the
   * frontend shows next to a signed-in wallet's address, and what
   * `email-auth.service.ts`'s best-effort faucet funding is trying to make
   * nonzero on first login. Read-only SEP-41 `balance(id)`, so no
   * account is involved (see `buildClient`).
   */
  async tokenBalance(tokenContractId: string, holderAddress: string): Promise<bigint> {
    const client = await this.tokenClient(tokenContractId);
    const tx = await this.withRpcRetry('balance', tokenContractId, () =>
      (client as unknown as { balance(args: { id: string }): Promise<StellarContract.AssembledTransaction<bigint>> }).balance({
        id: holderAddress,
      }),
    );
    return tx.result;
  }

  /**
   * Moves `amount` stroops from the vault to the deployer account, which is
   * the account `deployMarket`'s `initialize` pulls `initial_liquidity`
   * from (the same as the oracle account unless `DEPLOYER_SECRET_KEY` is
   * set). `onSigned` lets the caller persist the hash before anything is
   * sent, so a timeout or crash can be resolved later with
   * `transactionOutcome` instead of withdrawing again.
   */
  async vaultWithdraw(vaultContractId: string, amount: bigint, onSigned?: (txHash: string) => void): Promise<string> {
    const client = this.vaultClient(vaultContractId);
    const sent = await this.send(
      'withdraw',
      vaultContractId,
      this.keypair,
      () => client.withdraw({ admin: this.oraclePublicKey, to: this.deployerPublicKey, amount }),
      onSigned,
    );
    sent.result.unwrap();
    return sent.sendTransactionResponse?.hash ?? sent.getTransactionResponse?.txHash ?? '';
  }

  /**
   * Has the vault redeem its own shares in a finalized market, crediting the
   * payout to the vault's balance. The vault only allows its admin (this
   * process's key) to call it. Safe to repeat: the market zeroes the shares
   * on the first call and rejects the next with `NothingToRedeem`.
   */
  async vaultRedeemFromMarket(
    vaultContractId: string,
    marketContractId: string,
    onSigned?: (txHash: string) => void,
  ): Promise<{ txHash: string; amountStroops: bigint }> {
    const client = this.vaultClient(vaultContractId);
    const sent = await this.send(
      'redeem_from_market',
      vaultContractId,
      this.keypair,
      () => client.redeem_from_market({ admin: this.oraclePublicKey, market_id: marketContractId }),
      onSigned,
    );
    const amountStroops = sent.result.unwrap();
    return { txHash: sent.sendTransactionResponse?.hash ?? sent.getTransactionResponse?.txHash ?? '', amountStroops };
  }

  /**
   * What became of a transaction signed at `signedAtMs`. `pending`: it could
   * still land. `unknown`: it is too old for the RPC node's history to say.
   */
  async transactionOutcome(txHash: string, signedAtMs: number): Promise<'success' | 'failed' | 'pending' | 'unknown'> {
    const res = await this.server.getTransaction(txHash);
    if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) return 'success';
    if (res.status === rpc.Api.GetTransactionStatus.FAILED) return 'failed';
    if (Date.now() - signedAtMs <= TX_VALIDITY_MS) return 'pending';
    return res.oldestLedgerCloseTime * 1000 < signedAtMs ? 'failed' : 'unknown';
  }

  /** Whether `initialize` ever succeeded on a deployed market. Throws if the chain can't be read, so "can't tell" is never mistaken for "no". */
  async isMarketInitialized(contractId: string): Promise<boolean> {
    const client = this.marketClient(contractId, null);
    const tx = await this.withRpcRetry('get_market', contractId, () => client.get_market());
    return tx.result.isOk();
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
  // `--source` is passed the raw secret directly (the CLI accepts a secret
  // key or seed phrase as an alternative to a named identity). Uses
  // `deployerSecretKey`/`deployerPublicKey`, not the main oracle key —
  // `initialize`'s `admin` parameter is set to the *deployer's* public
  // address below, and `admin.require_auth()` needs whichever key signs
  // this transaction to match it. See the field doc comment on
  // `deployerKeypair` for why this split is safe and worth having.
  async deployMarket(
    params: CreateMarketParams,
    /** Called with the new contract's id before `initialize` funds it, so the caller can find it again if anything after this fails. */
    onDeployed?: (contractId: string) => void,
  ): Promise<{ contractId: string; initTxHash: string }> {
    const network = this.config.get<string>('stellarNetwork')!;
    const deploy = await this.execStellarCli([
      'contract',
      'deploy',
      '--wasm',
      'wasm/polaris_market.wasm',
      '--source',
      this.deployerSecretKey,
      '--network',
      network,
      '--rpc-url',
      this.rpcUrl,
      '--network-passphrase',
      this.networkPassphrase,
    ]);
    const contractId = deploy.stdout.trim().split('\n').pop()!.trim();
    this.logger.log(`deployed market contract ${contractId}`);
    onDeployed?.(contractId);

    // The freshly deployed contract isn't always visible to the RPC node
    // `initialize` immediately queries next — a bare wait here cuts down how
    // often the retry below is actually needed, rather than relying on it
    // to paper over an avoidable race every time.
    await sleep(DEPLOY_TO_INIT_DELAY_MS);

    const initArgs = [
      'contract',
      'invoke',
      '--id',
      contractId,
      '--source',
      this.deployerSecretKey,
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
      const message = (err as Error).message;
      if (!/Error\(Contract, #2\)/.test(message)) throw err; // #2 = AlreadyInitialized, see contracts/market's Error enum
      const state = await this.getMarketState(contractId);
      if (state.status !== 'Open') throw err; // genuinely uninitialized/broken — the AlreadyInitialized report was accurate, not a false negative
      this.logger.warn(
        `initialize on ${contractId} reported AlreadyInitialized but the contract is Open on-chain — treating as already succeeded, not a failure (no initTxHash available for this reconciled path)`,
      );
      return { contractId, initTxHash: '' };
    }
  }

  /** Reflector's latest price for display, in dollars, with when it was observed (unix seconds). */
  async getReflectorPrice(reflectorContract: string, asset: string): Promise<{ usd: string; at: number }> {
    const read = async (method: string, ...args: xdr.ScVal[]): Promise<unknown> => {
      // Simulation only, so the source account and its sequence number don't matter.
      const tx = new TransactionBuilder(new Account(this.keypair.publicKey(), '0'), {
        fee: '100',
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(new Contract(reflectorContract).call(method, ...args))
        .setTimeout(60)
        .build();
      const sim = await this.withRpcRetry(method, reflectorContract, () => this.server.simulateTransaction(tx));
      if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new Error(`Reflector ${method} failed`);
      return scValToNative(sim.result.retval);
    };
    const [data, decimals] = await Promise.all([
      read('lastprice', xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Other'), xdr.ScVal.scvSymbol(asset)])),
      read('decimals'),
    ]);
    if (!data) throw new Error(`Reflector returned no price for asset ${asset}`);
    const { price, timestamp } = data as { price: bigint; timestamp: bigint };
    // Every digit: a rounded price can sit on the other side of the line that decides a market.
    const digits = price.toString().padStart(Number(decimals) + 1, '0');
    const cut = digits.length - Number(decimals);
    return { usd: `${digits.slice(0, cut)}.${digits.slice(cut)}`, at: Number(timestamp) };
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
  async getReflectorStrikeCents(reflectorContract: string, asset: string): Promise<bigint> {
    const network = this.config.get<string>('stellarNetwork')!;
    const baseArgs = [
      'contract',
      'invoke',
      '--id',
      reflectorContract,
      '--source',
      this.deployerSecretKey,
      '--network',
      network,
      '--rpc-url',
      this.rpcUrl,
      '--network-passphrase',
      this.networkPassphrase,
      '--',
    ];
    const [priceRes, decimalsRes] = await Promise.all([
      this.execStellarCli([...baseArgs, 'lastprice', '--asset', JSON.stringify({ Other: asset })]),
      this.execStellarCli([...baseArgs, 'decimals']),
    ]);
    const priceData = JSON.parse(priceRes.stdout.trim()) as { price: string; timestamp: number } | null;
    if (!priceData) throw new Error(`Reflector returned no price for asset ${asset}`);
    const decimals = Number(decimalsRes.stdout.trim());
    // Same {price, expo} shape Hermes uses —
    // Reflector's price is priceData.price * 10^-decimals, i.e. expo = -decimals.
    return priceToStrikeCents(priceData.price, -decimals);
  }

  /**
   * Same deploy-then-initialize CLI shell-out as `deployMarket`, for
   * `polaris-perpetual` — no strike/expiry/grace_period/feed_id (none
   * exist on this contract), and `price_oracle` is unconditionally `None`:
   * this backend doesn't wire a real Lazer+Reflector[+RedStone] bundle
   * into perpetual deployment yet (that's a separate follow-up — see
   * `polaris-contracts/README.md`'s "A third oracle: RedStone", which is
   * mainnet-only regardless). `record_price_checkpoint` is consequently
   * not exposed anywhere in this backend either — see `PerpetualController`.
   */
  async deployPerpetual(params: CreatePerpetualParams): Promise<{ contractId: string; initTxHash: string }> {
    const network = this.config.get<string>('stellarNetwork')!;
    const deploy = await this.execStellarCli([
      'contract',
      'deploy',
      '--wasm',
      'wasm/polaris_perpetual.wasm',
      '--source',
      this.deployerSecretKey,
      '--network',
      network,
      '--rpc-url',
      this.rpcUrl,
      '--network-passphrase',
      this.networkPassphrase,
    ]);
    const contractId = deploy.stdout.trim().split('\n').pop()!.trim();
    this.logger.log(`deployed perpetual contract ${contractId}`);

    await sleep(DEPLOY_TO_INIT_DELAY_MS);

    const initArgs = [
      'contract',
      'invoke',
      '--id',
      contractId,
      '--source',
      this.deployerSecretKey,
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
    ];

    try {
      const invoke = await this.execStellarCli(initArgs);
      return { contractId, initTxHash: invoke.stdout.trim() };
    } catch (err) {
      // Same AlreadyInitialized reconciliation as `deployMarket` — see its
      // own comment for the full "CLI can report failure on a call that
      // actually succeeded on-chain" reasoning.
      const message = (err as Error).message;
      if (!/Error\(Contract, #2\)/.test(message)) throw err; // #2 = AlreadyInitialized, see contracts/perpetual's Error enum
      const state = await this.getPerpetualState(contractId);
      if (state.status !== 'Open') throw err;
      this.logger.warn(
        `initialize on ${contractId} reported AlreadyInitialized but the contract is Open on-chain — treating as already succeeded, not a failure (no initTxHash available for this reconciled path)`,
      );
      return { contractId, initTxHash: '' };
    }
  }

  /**
   * Runs a `stellar` CLI call, retrying past transient failures (see
   * `isTransientStellarCliError`). Holds the deployer account's lock per
   * attempt, because the CLI picks its own sequence number. Errors are
   * rebuilt without the command line: Node puts the full argument list,
   * `--source` included, into the message, and callers log it.
   */
  private async execStellarCli(
    args: string[],
    attempts = CLI_RETRY_ATTEMPTS,
  ): Promise<{ stdout: string; stderr: string }> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await withSourceAccount(this.deployerPublicKey, () =>
          execFileAsync('stellar', args, {
            timeout: CLI_TIMEOUT_MS,
            env: { ...process.env, STELLAR_INCLUSION_FEE: String(this.maxInclusionFee) },
          }),
        );
      } catch (err) {
        const message = this.redact(cliErrorText(err));
        if (attempt >= attempts || !isTransientStellarCliError(message)) {
          // eslint-disable-next-line preserve-caught-error -- the original carries the command line this is meant to drop
          throw new Error(`stellar CLI failed: ${message}`);
        }
        this.logger.warn(
          `stellar CLI call failed transiently (attempt ${attempt}/${attempts}), retrying: ${summaryLine(message)}`,
        );
        await sleep(CLI_RETRY_DELAY_MS);
      }
    }
  }

  private redact(text: string): string {
    return text.replaceAll(this.deployerSecretKey, '[redacted]').replaceAll(this.secretKey, '[redacted]');
  }
}

/** The CLI's own output if it wrote any, else what kind of failure it was. Never Node's message, which contains the arguments. */
function cliErrorText(err: unknown): string {
  const e = err as { stderr?: string; code?: string | number; killed?: boolean };
  if (e.stderr?.trim()) return e.stderr;
  if (e.killed) return `timed out after ${CLI_TIMEOUT_MS / 1000}s`;
  return `exited with ${e.code ?? 'unknown error'} and no output`;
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
