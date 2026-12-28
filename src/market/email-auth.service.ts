import { GatewayTimeoutException, HttpException, HttpStatus, Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import * as jwt from 'jsonwebtoken';
import { StellarService } from './stellar.service';
import { AuthRelayService, type SubmitResult } from './auth-relay.service';
import { FaucetService } from './faucet.service';
import { EmailAuthRepository } from './email-auth.repository';
import { EMAIL_SENDER, EmailDeliveryUnknownError, type EmailSender } from './email-sender';
import { encryptAtRest, decryptAtRest } from './email-crypto';
import { generateP256Keypair, signChallengeWithEmailWallet } from './email-wallet-signer';
import { SlidingWindowLimiter } from '../sliding-window-limiter';
import type { WireArgs } from './wire-args';
import type { ContractKind } from './dto/prepare-auth.dto';

const HOUR_MS = 60 * 60 * 1000;

/** How many recent trades keep their result in memory, for a re-sent request to be answered with. */
const MAX_REMEMBERED_TRADES = 1_000;

export class EmailAuthError extends Error {}

interface SessionClaims {
  email: string;
  address: string;
}

/**
 * Email fallback for the passkey-only login flow — see `polaris-frontend`'s
 * `wallet-provider.tsx` doc comment for why this exists: passkeys need a
 * real platform authenticator, which some browsers/embedded webviews don't
 * have. This path trades that hardware requirement for a custodial
 * keypair: `verifyCode` generates a real secp256r1 keypair server-side,
 * deploys it through the exact same `smart-wallet-factory` a passkey
 * wallet uses, and stores the private key encrypted at rest — the wallet
 * itself can't tell the difference from an on-chain point of view. Trading
 * afterward re-derives a WebAuthn-shaped assertion server-side
 * (`email-wallet-signer.ts`) instead of prompting a browser ceremony, so
 * every other piece of this system (the market contract, `AuthRelayService`,
 * the frontend's trade flow once it has an address) needs zero changes.
 */
@Injectable()
export class EmailAuthService {
  private readonly logger = new Logger(EmailAuthService.name);
  private readonly codesPerAddress: SlidingWindowLimiter;
  private readonly codesPerClient: SlidingWindowLimiter;
  private readonly codesTotal: SlidingWindowLimiter;
  private readonly trades: SlidingWindowLimiter;
  private readonly tradeResults = new Map<string, Promise<SubmitResult>>();
  /** Wallet creations under way, so two sign-ins for one new email share a wallet instead of racing to make two. */
  private readonly creating = new Map<string, Promise<string>>();

  constructor(
    private readonly config: ConfigService,
    private readonly repo: EmailAuthRepository,
    private readonly stellar: StellarService,
    private readonly relay: AuthRelayService,
    private readonly faucet: FaucetService,
    @Inject(EMAIL_SENDER) private readonly sender: EmailSender,
  ) {
    this.codesPerAddress = new SlidingWindowLimiter(config.get<number>('emailCodeMaxPerHourPerAddress')!, HOUR_MS);
    this.codesPerClient = new SlidingWindowLimiter(config.get<number>('emailCodeMaxPerHourPerClient')!, HOUR_MS);
    this.codesTotal = new SlidingWindowLimiter(config.get<number>('emailCodeGlobalMaxPerHour')!, HOUR_MS);
    this.trades = new SlidingWindowLimiter(config.get<number>('relaySubmitMaxPerMinute')!, 60_000);
  }

  private assertEnabled(): void {
    if (!this.config.get<boolean>('emailLoginEnabled')) {
      throw new ServiceUnavailableException('Email sign-in is not available right now. Please use a passkey instead.');
    }
  }

  /**
   * `client` is the caller's IP address: browsers call this one directly,
   * not through the frontend's proxy like the other email routes. Without a
   * limit on it, one script could use up everybody's codes for the hour.
   */
  async requestCode(email: string, client: string): Promise<void> {
    this.assertEnabled();
    const normalized = email.trim().toLowerCase();
    const existing = this.repo.getCode(normalized);
    const cooldownMs = this.config.get<number>('emailCodeResendCooldownSecs')! * 1000;
    if (existing && Date.now() - existing.created_at < cooldownMs) {
      const waitSecs = Math.ceil((cooldownMs - (Date.now() - existing.created_at)) / 1000);
      throw new EmailAuthError(`Please wait ${waitSecs}s before requesting another code.`);
    }

    if (this.codesPerAddress.isExhausted(normalized)) {
      throw new HttpException('Too many codes requested for this email. Try again in an hour.', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (!this.codesPerClient.tryConsume(client)) {
      throw new HttpException('Too many sign-in codes requested. Please try again in an hour.', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (!this.codesTotal.tryConsume('all')) {
      this.logger.error('global login code limit reached (EMAIL_CODE_GLOBAL_MAX_PER_HOUR)');
      throw new HttpException('Too many sign-in requests right now. Please try again later.', HttpStatus.TOO_MANY_REQUESTS);
    }
    this.codesPerAddress.tryConsume(normalized);

    const code = randomInt(100_000, 1_000_000).toString();
    const codeHash = hashCode(code);
    const ttlMs = this.config.get<number>('emailCodeTtlSecs')! * 1000;
    this.repo.saveCode(normalized, codeHash, Date.now() + ttlMs);

    try {
      await this.sender.send(
        normalized,
        'Your Polaris sign-in code',
        `Your sign-in code is ${code}. It expires in ${Math.round(ttlMs / 60_000)} minutes. If you didn't request this, ignore this email.`,
      );
    } catch (err) {
      if (err instanceof EmailDeliveryUnknownError) {
        // It may well arrive, so its code must work. If not, the user can
        // ask for another after the cooldown.
        this.logger.warn(`a login code may not have been delivered: ${err.message}`);
        return;
      }
      // The saved code is also what the resend cooldown is measured from.
      this.repo.deleteCodeIfHash(normalized, codeHash);
      this.logger.error(`sending a login code failed: ${(err as Error).message}`);
      throw new ServiceUnavailableException("We couldn't send your sign-in code. Please try again.");
    }
  }

  /** Verifies the code, creating (once) and returning the email's custodial wallet, plus a signed session token to hand back as a cookie. */
  async verifyCode(email: string, code: string): Promise<{ address: string; sessionToken: string }> {
    this.assertEnabled();
    const normalized = email.trim().toLowerCase();
    const row = this.repo.getCode(normalized);
    if (!row) {
      throw new EmailAuthError('No code was requested for this email, or it already expired. Request a new one.');
    }
    const maxAttempts = this.config.get<number>('emailCodeMaxAttempts')!;
    if (row.attempts >= maxAttempts) {
      this.repo.deleteCode(normalized);
      throw new EmailAuthError('Too many incorrect attempts. Request a new code.');
    }
    if (Date.now() > row.expires_at) {
      this.repo.deleteCode(normalized);
      throw new EmailAuthError('This code expired. Request a new one.');
    }
    if (!timingSafeEqual(Buffer.from(hashCode(code)), Buffer.from(row.code_hash))) {
      this.repo.incrementAttempts(normalized);
      throw new EmailAuthError('Incorrect code.');
    }
    this.repo.deleteCode(normalized);

    const address = await this.getOrCreateWallet(normalized);
    const sessionToken = this.issueSessionToken(normalized, address);
    return { address, sessionToken };
  }

  /** Returns the session's `{ email, address }` if `token` is a valid, unexpired session — `null` otherwise (expired, tampered, or absent). */
  verifySession(token: string | undefined): SessionClaims | null {
    if (!token) return null;
    try {
      const claims = jwt.verify(token, this.config.get<string>('sessionJwtSecret')!) as SessionClaims;
      return { email: claims.email, address: claims.address };
    } catch {
      return null;
    }
  }

  /**
   * Runs a trade at most once per `requestId`. Browsers and proxies can
   * silently re-send a POST whose connection dropped, and here one request is
   * a whole trade. A repeat gets the first one's outcome, or a 504 ("may have
   * gone through") if that was lost to a restart.
   */
  async trade(
    email: string,
    requestId: string | undefined,
    contractId: string,
    functionName: string,
    args: WireArgs,
    contractKind?: ContractKind,
  ): Promise<SubmitResult> {
    const id = requestId?.toLowerCase();
    const key = `${email} ${id}`;
    const earlier = id ? this.tradeResults.get(key) : undefined;
    if (earlier) return earlier;

    if (!this.trades.tryConsume(email)) {
      throw new HttpException('Too many trades in a short time. Please wait a minute and try again.', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (id && !this.repo.claimTradeRequest(email, id)) {
      throw new GatewayTimeoutException('This trade was already sent and may have gone through. Check your position before trying again.');
    }

    const result = this.signAndSubmitTrade(email, contractId, functionName, args, contractKind);
    if (id) {
      this.tradeResults.set(key, result);
      if (this.tradeResults.size > MAX_REMEMBERED_TRADES) {
        this.tradeResults.delete(this.tradeResults.keys().next().value!);
      }
    }
    return result;
  }

  /** Signs and submits a sponsored contract call on behalf of `email`'s custodial wallet — the email-login equivalent of the frontend's `callAsWallet` + a browser passkey prompt, minus the browser. */
  private async signAndSubmitTrade(
    email: string,
    contractId: string,
    functionName: string,
    args: WireArgs,
    contractKind?: ContractKind,
  ): Promise<SubmitResult> {
    const walletRow = this.repo.getWallet(email);
    if (!walletRow) {
      throw new EmailAuthError('No wallet found for this session — sign in again.');
    }
    const privateKey = decryptAtRest(walletRow.encrypted_private_key, this.config.get<string>('emailWalletEncKeyHex')!);

    const prepared = await this.relay.prepare(walletRow.address, contractId, functionName, args, contractKind);
    const assertion = signChallengeWithEmailWallet(
      privateKey,
      Buffer.from(prepared.signaturePayloadHex, 'hex'),
      this.config.get<string>('emailWalletRpId')!,
      this.config.get<string>('emailWalletOrigin')!,
    );
    return this.relay.submit(
      contractId,
      functionName,
      args,
      prepared.entryXdr,
      prepared.validUntilLedgerSeq,
      assertion,
      contractKind,
    );
  }

  private getOrCreateWallet(email: string): Promise<string> {
    const existing = this.repo.getWallet(email);
    if (existing) return Promise.resolve(existing.address);

    let creation = this.creating.get(email);
    if (!creation) {
      creation = this.createWallet(email).finally(() => this.creating.delete(email));
      this.creating.set(email, creation);
    }
    return creation;
  }

  private async createWallet(email: string): Promise<string> {
    const factoryId = this.config.get<string>('smartWalletFactoryContract');
    if (!factoryId) {
      throw new EmailAuthError('Email wallets are not configured on this server yet.');
    }

    // Resume with the key from an attempt that didn't finish: its wallet may
    // already exist on-chain, and `ensureWallet` returns it if so.
    let publicKeyHex = this.repo.getPendingKey(email)?.public_key_hex;
    if (!publicKeyHex) {
      const { privateKey, publicKey } = generateP256Keypair();
      publicKeyHex = publicKey.toString('hex');
      this.repo.savePendingKey(
        email,
        publicKeyHex,
        encryptAtRest(privateKey, this.config.get<string>('emailWalletEncKeyHex')!),
      );
    }

    let address: string;
    try {
      address = await this.stellar.ensureWallet(factoryId, Buffer.from(publicKeyHex, 'hex'));
    } catch (err) {
      this.logger.error(`deploying an email wallet failed: ${(err as Error).message}`);
      throw new ServiceUnavailableException("We couldn't set up your wallet. Please request a new code and try again.");
    }
    this.repo.completeWallet(email, address);
    this.logger.log(`deployed custodial wallet ${address} for a new email login`);

    // Best-effort: a fresh wallet holds 0 XLM and the market's `buy` pulls
    // collateral straight from it, so without this every first-time email
    // login could deploy fine and then fail its very first trade on an
    // opaque "insufficient balance" simulation error. Never block login on
    // Friendbot being slow/down — an unfunded wallet is recoverable (retry,
    // or the manual `/markets/faucet` endpoint); a login that 500s because
    // a testnet faucet hiccuped is a worse failure mode.
    if (this.faucet.tryConsume(address)) {
      try {
        await this.faucet.fund(address);
      } catch (err) {
        this.logger.warn(`faucet funding failed for new email wallet ${address}: ${(err as Error).message}`);
      }
    }
    return address;
  }

  private issueSessionToken(email: string, address: string): string {
    const ttlSecs = this.config.get<number>('sessionTtlSecs')!;
    return jwt.sign({ email, address } satisfies SessionClaims, this.config.get<string>('sessionJwtSecret')!, {
      expiresIn: ttlSecs,
    });
  }
}

function hashCode(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}
