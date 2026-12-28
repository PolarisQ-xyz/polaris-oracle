import {
  BadRequestException,
  GatewayTimeoutException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import {
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  authorizeEntry,
  buildAuthorizationEntryPreimage,
  hash,
  inspectAuthEntry,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import type { contract } from '@stellar/stellar-sdk';
import { marketSpec, perpetualSpec } from './contracts';
import { buildSponsoredCallArgs, type WireArgs } from './wire-args';
import type { ContractKind } from './dto/prepare-auth.dto';
import { MarketRepository } from './market.repository';
import { PerpetualRepository } from './perpetual.repository';
import { friendlySimulationError, isUsedNonce } from './relay-errors';
import { createRpcServer } from './rpc-server';
import { sendingServer } from './sending-server';
import { SourceAccountBusyError, withSourceAccount } from './source-account-lock';

/** Long enough for a few queued transactions, short enough that the user's signature (~10 minutes) is still good. */
const SPONSOR_MAX_WAIT_MS = 60_000;
const NOT_SENT = 'The network is busy and your transaction was not sent. Please try again.';
const READ_ATTEMPTS = 3;
const READ_RETRY_DELAY_MS = 500;
/** How many recent submits are remembered, to answer a re-sent one with the first one's result. */
const MAX_REMEMBERED_SUBMITS = 1_000;

/** Sent, but not confirmed in time. It may still land, so this must not read as a failure to retry. */
export class UnconfirmedTransactionException extends GatewayTimeoutException {
  constructor(
    readonly txHash: string,
    readonly walletAddress: string,
  ) {
    super(`Your transaction was sent but is not confirmed yet. Check your positions before trying again. (tx ${txHash})`);
  }
}

export interface SubmitResult {
  txHash: string;
  walletAddress: string;
}

/** `polaris-market`/`polaris-perpetual` share every sponsorable function's
 * name and shape (see `polaris-contracts/README.md`'s "The perpetual
 * contract") — the only thing that differs per contract kind is which
 * compiled spec `buildSponsoredCallArgs` encodes `wireArgs` against. */
function specFor(kind: ContractKind | undefined): contract.Spec {
  return kind === 'perpetual' ? perpetualSpec : marketSpec;
}

export interface PrepareAuthResult {
  entryXdr: string;
  signaturePayloadHex: string;
  validUntilLedgerSeq: number;
}

export interface WebAuthnAssertion {
  authenticatorDataHex: string;
  clientDataJsonBase64: string;
  /** Raw 64-byte r‖s ECDSA signature, DER-decoded and low-S normalized client-side. */
  signatureHex: string;
}

/**
 * Sponsors transactions authorized by a passkey smart-wallet address instead
 * of a classic keypair: this process pays the fee (its own keypair signs the
 * transaction *envelope*, a normal Stellar source-account signature), while
 * the wallet's own Soroban authorization entry is signed by the user's
 * passkey in the browser.
 *
 * Necessarily two HTTP round-trips, because "signing" here means a Face
 * ID/Touch ID prompt in the user's browser — there's no synchronous
 * in-process callback to hand a signer, unlike a normal `Keypair`:
 *
 * 1. `prepare()` — builds the call, simulates it (letting the host
 *    auto-record which addresses need to authorize what), and returns the
 *    32-byte hash the passkey needs to sign plus the exact (unsigned)
 *    authorization entry XDR that hash was derived from.
 * 2. `submit()` — takes that same entry XDR back (unchanged — its nonce and
 *    invocation tree must match exactly what was hashed in step 1) plus the
 *    resulting WebAuthn assertion, attaches it as the entry's signature via
 *    `authorizeEntry`, rebuilds the operation with that entry attached from
 *    the start (rather than mutating a parsed transaction's internals,
 *    which the SDK does not document as safe), and submits.
 *
 * Caveat: this is structurally complete and follows the SDK's documented
 * `authorizeEntry`/custom-account pattern, but has not been exercised
 * against a live Soroban RPC endpoint in this build environment — there is
 * no network access here to do so. Treat it as unverified until run against
 * testnet.
 */
@Injectable()
export class AuthRelayService {
  private readonly logger = new Logger(AuthRelayService.name);
  private readonly server: rpc.Server;
  private readonly submits = new Map<string, Promise<SubmitResult>>();
  /** Wallets with a trade under way. */
  private readonly trading = new Set<string>();
  private readonly keypair: Keypair;
  private readonly networkPassphrase: string;

  constructor(
    private readonly config: ConfigService,
    private readonly markets: MarketRepository,
    private readonly perpetuals: PerpetualRepository,
  ) {
    const secret = this.config.get<string>('oracleSecretKey');
    if (!secret) {
      throw new Error('ORACLE_SECRET_KEY is required to start polaris-oracle');
    }
    this.keypair = Keypair.fromSecret(secret);
    this.networkPassphrase = this.config.get<string>('stellarNetworkPassphrase') ?? Networks.TESTNET;
    const rpcUrl = this.config.get<string>('stellarRpcUrl')!;
    this.server = createRpcServer(rpcUrl);
  }

  /**
   * Only markets and perpetuals this oracle tracks may be called through the
   * relay. Without this, `contractId` is whatever the client sends: an email
   * wallet (signed server-side) could be made to call `transfer` on the
   * native XLM contract, and the sponsor would pay fees for any contract.
   * The function-name allowlist alone (`SPONSORABLE_FUNCTIONS`) doesn't help,
   * because `transfer` is a valid name on token contracts too.
   */
  assertSponsorableContract(contractId: string, contractKind?: ContractKind): void {
    // Either repository counts, regardless of `contractKind`: older frontend
    // builds don't always send the kind, and a kind/contract mismatch only
    // makes simulation fail, which is harmless. What matters is that the
    // contract is one of ours.
    const tracked = this.markets.getById(contractId) ?? this.perpetuals.getById(contractId);
    if (!tracked) {
      this.logger.warn(`refused to relay a call to untracked contract ${contractId} (kind: ${contractKind ?? 'unset'})`);
      throw new BadRequestException(`${contractId} is not a market or perpetual tracked by this server`);
    }
  }

  async prepare(
    walletAddress: string,
    contractId: string,
    functionName: string,
    wireArgs: WireArgs,
    contractKind?: ContractKind,
  ): Promise<PrepareAuthResult> {
    this.assertSponsorableContract(contractId, contractKind);
    const scArgs = buildSponsoredCallArgs(specFor(contractKind), functionName, walletAddress, wireArgs);
    const op = new Contract(contractId).call(functionName, ...scArgs);

    const tx = await this.buildTx(op, 120);
    const sim = await this.read('simulate', () => this.server.simulateTransaction(tx));
    if (rpc.Api.isSimulationError(sim)) {
      throw this.simulationFailure(sim, contractId, functionName, walletAddress);
    }
    if (!rpc.Api.isSimulationSuccess(sim)) {
      this.logger.warn(`${functionName} on ${contractId}: simulation returned neither success nor error`);
      throw new BadRequestException('The network could not process this transaction. Please try again.');
    }

    const entries = sim.result?.auth ?? [];
    const match = entries.find((e) => {
      const info = inspectAuthEntry(e);
      return info.address === walletAddress;
    });
    if (!match) {
      throw new BadRequestException(
        `no authorization entry for ${walletAddress} was recorded for ${functionName} — check the arg that should carry this address`,
      );
    }

    const latestLedger = await this.read('getLatestLedger', () => this.server.getLatestLedger());
    const validUntilLedgerSeq = latestLedger.sequence + 120; // ~10 minutes at 5s/ledger

    const preimage = buildAuthorizationEntryPreimage(match, validUntilLedgerSeq, this.networkPassphrase);
    const signaturePayload = hash(preimage.toXDR());

    return {
      entryXdr: match.toXDR('base64'),
      signaturePayloadHex: signaturePayload.toString('hex'),
      validUntilLedgerSeq,
    };
  }

  /**
   * `client` is whoever should share one place in the queue for the sponsor
   * account, normally an IP address; see `withSourceAccount`.
   *
   * Browsers and proxies can silently re-send a POST whose connection
   * dropped. The signed entry's nonce already stops a second trade; this
   * makes the repeat's answer truthful too, by giving it the first one's.
   */
  submit(
    contractId: string,
    functionName: string,
    wireArgs: WireArgs,
    entryXdr: string,
    validUntilLedgerSeq: number,
    assertion: WebAuthnAssertion,
    contractKind?: ContractKind,
    client?: string,
  ): Promise<SubmitResult> {
    const key = createHash('sha256')
      .update(JSON.stringify([contractId, functionName, wireArgs, entryXdr, validUntilLedgerSeq, assertion]))
      .digest('hex');
    const earlier = this.submits.get(key);
    if (earlier) return earlier;

    const result = this.submitOnce(contractId, functionName, wireArgs, entryXdr, validUntilLedgerSeq, assertion, contractKind, client);
    this.submits.set(key, result);
    if (this.submits.size > MAX_REMEMBERED_SUBMITS) this.submits.delete(this.submits.keys().next().value!);
    result.catch((err: unknown) => {
      // Nothing landed, so running it again is safe and may work.
      if (!(err instanceof GatewayTimeoutException)) this.submits.delete(key);
    });
    return result;
  }

  private async submitOnce(
    contractId: string,
    functionName: string,
    wireArgs: WireArgs,
    entryXdr: string,
    validUntilLedgerSeq: number,
    assertion: WebAuthnAssertion,
    contractKind: ContractKind | undefined,
    client: string | undefined,
  ): Promise<SubmitResult> {
    this.assertSponsorableContract(contractId, contractKind);
    let unsignedEntry: xdr.SorobanAuthorizationEntry;
    try {
      unsignedEntry = xdr.SorobanAuthorizationEntry.fromXDR(entryXdr, 'base64');
    } catch {
      throw new BadRequestException('entryXdr is not a valid authorization entry');
    }

    // Read the authorizing address back out of the entry itself rather than
    // trust a client-supplied field for it: the entry is what's actually
    // being signed and submitted, so it's the one value here that can't be
    // spoofed or drift out of sync with what the passkey approved.
    const walletAddress = inspectAuthEntry(unsignedEntry).address;
    if (!walletAddress) {
      throw new BadRequestException('entryXdr has no address credentials to authorize against');
    }

    const signatureScVal = buildWebAuthnSignatureScVal(assertion);
    const signedEntry = await authorizeEntry(
      unsignedEntry,
      async () => ({ signatureScVal }),
      validUntilLedgerSeq,
      this.networkPassphrase,
    );

    const scArgs = buildSponsoredCallArgs(specFor(contractKind), functionName, walletAddress, wireArgs);
    const op = new Contract(contractId).call(functionName, ...scArgs);
    op.body().invokeHostFunctionOp().auth([signedEntry]);

    // Simulated before queueing, so a bad signature or a trade that can't
    // succeed never takes a turn from anyone else.
    const draft = await this.buildTx(op, 60);
    const sim = await this.read('simulate', () => this.server.simulateTransaction(draft));
    if (rpc.Api.isSimulationError(sim)) {
      throw this.simulationFailure(sim, contractId, functionName, walletAddress);
    }

    // Only checked now that the simulation has verified the signature:
    // otherwise anyone could keep someone else's wallet busy.
    if (this.trading.has(walletAddress)) {
      throw new HttpException('Your previous trade is still going through. Please wait for it to finish.', HttpStatus.TOO_MANY_REQUESTS);
    }
    this.trading.add(walletAddress);

    // The sponsor account also settles markets, moves vault money and pays
    // for every other user's trade; see `withSourceAccount`.
    const label = `${functionName} on ${contractId}`;
    const txHash = await withSourceAccount(this.keypair.publicKey(), () => this.sponsorAndSend(op, sim, label, walletAddress), {
      maxWaitMs: SPONSOR_MAX_WAIT_MS,
      group: client ?? walletAddress,
    }).catch((err: unknown) => {
      if (err instanceof SourceAccountBusyError) {
        throw new ServiceUnavailableException(NOT_SENT);
      }
      throw err;
    }).finally(() => this.trading.delete(walletAddress));
    return { txHash, walletAddress };
  }

  /** For calls made before anything is sent, so they are safe to repeat and "not sent" is true if they keep failing. */
  private async read<T>(label: string, fn: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        this.logger.warn(`${label} failed (attempt ${attempt}/${READ_ATTEMPTS}): ${(err as Error).message}`);
        if (attempt === READ_ATTEMPTS) throw new ServiceUnavailableException(NOT_SENT);
        await new Promise((resolve) => setTimeout(resolve, READ_RETRY_DELAY_MS));
      }
    }
  }

  private async buildTx(op: xdr.Operation, timeoutSecs: number) {
    const sourceAccount = await this.read('getAccount', () => this.server.getAccount(this.keypair.publicKey()));
    return new TransactionBuilder(sourceAccount, {
      fee: String(this.config.get<number>('maxInclusionFeeStroops')!),
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(op)
      .setTimeout(timeoutSecs)
      .build();
  }

  private async sponsorAndSend(
    op: xdr.Operation,
    sim: rpc.Api.SimulateTransactionSuccessResponse,
    label: string,
    walletAddress: string,
  ): Promise<string> {
    // Built here, inside the lock, for a current sequence number. The
    // simulation doesn't depend on it, so it doesn't need repeating.
    const tx = rpc.assembleTransaction(await this.buildTx(op, 60), sim).build();
    tx.sign(this.keypair);

    const txHash = tx.hash().toString('hex');
    const sendRes = await sendingServer(this.server)
      .sendTransaction(tx)
      .catch((err: unknown) => {
        // No answer to any attempt, but one may still have arrived.
        this.logger.warn(`${label}: sending ${txHash} got no answer: ${(err as Error).message}`);
        return undefined;
      });
    if (sendRes?.status === 'ERROR' || sendRes?.status === 'TRY_AGAIN_LATER') {
      this.logger.error(
        `${label}: network answered ${sendRes.status}: ${JSON.stringify(sendRes.errorResult)}`,
      );
      throw new ServiceUnavailableException(NOT_SENT);
    }

    let finalRes: rpc.Api.GetTransactionResponse;
    try {
      finalRes = await this.pollTransaction(txHash);
    } catch (err) {
      this.logger.error(`${label}: ${(err as Error).message}`);
      throw new UnconfirmedTransactionException(txHash, walletAddress);
    }
    if (finalRes.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      this.logger.error(`${label}: transaction ${txHash} ended as ${finalRes.status}`);
      throw new BadRequestException(
        'Your transaction failed on the network and your funds have not moved. The price may have changed, please try again.',
      );
    }

    return txHash;
  }

  /** Whether an unconfirmed transaction went through after all. It can no longer land by the time this gives up. */
  async landedLate(txHash: string): Promise<boolean> {
    const res = await this.pollTransaction(txHash, 12, 10_000).catch(() => undefined);
    return res?.status === rpc.Api.GetTransactionStatus.SUCCESS;
  }

  /** Logs the raw host error and returns one written for the user. */
  private simulationFailure(
    sim: rpc.Api.SimulateTransactionErrorResponse,
    contractId: string,
    functionName: string,
    walletAddress: string,
  ): HttpException {
    this.logger.warn(`${functionName} on ${contractId} for ${walletAddress} failed simulation: ${sim.error}`);
    if (isUsedNonce(sim.error)) {
      return new GatewayTimeoutException('This trade was already sent and may have gone through. Check your positions before trying again.');
    }
    const spec = this.perpetuals.getById(contractId) ? perpetualSpec : marketSpec;
    return new BadRequestException(friendlySimulationError(sim, { contractId, walletAddress, spec }));
  }

  private async pollTransaction(txHash: string, attempts = 30, delayMs = 2000): Promise<rpc.Api.GetTransactionResponse> {
    for (let i = 0; i < attempts; i++) {
      // One failed poll says nothing about the transaction, so keep asking.
      const res = await this.server.getTransaction(txHash).catch(() => undefined);
      if (res && res.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) {
        return res;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    throw new Error(`transaction ${txHash} not confirmed after ${attempts} attempts`);
  }
}

/**
 * Builds the `Signature` struct ScVal (`{authenticator_data, client_data_json,
 * signature}`, field order/shape confirmed against the compiled smart-wallet
 * contract's own spec — see `contracts.ts` — rather than assumed) that
 * `authorizeEntry`'s `signatureScVal` callback result is written verbatim
 * into the credentials' signature field.
 */
function buildWebAuthnSignatureScVal(assertion: WebAuthnAssertion): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('authenticator_data'),
      val: xdr.ScVal.scvBytes(Buffer.from(assertion.authenticatorDataHex, 'hex')),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('client_data_json'),
      val: xdr.ScVal.scvBytes(Buffer.from(assertion.clientDataJsonBase64, 'base64')),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('signature'),
      val: xdr.ScVal.scvBytes(Buffer.from(assertion.signatureHex, 'hex')),
    }),
  ]);
}
