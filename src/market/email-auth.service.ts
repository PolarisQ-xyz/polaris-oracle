import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import * as jwt from 'jsonwebtoken';
import { StellarService } from './stellar.service';
import { AuthRelayService } from './auth-relay.service';
import { FaucetService } from './faucet.service';
import { EmailAuthRepository } from './email-auth.repository';
import { EMAIL_SENDER, type EmailSender } from './email-sender';
import { encryptAtRest, decryptAtRest } from './email-crypto';
import { generateP256Keypair, signChallengeWithEmailWallet } from './email-wallet-signer';
import type { WireArgs } from './wire-args';
import type { ContractKind } from './dto/prepare-auth.dto';

export class EmailAuthError extends Error {}

interface SessionClaims {
  email: string;
  address: string;
  sessionVersion: number;
}

/** Session JWTs are signed and verified with exactly this algorithm, issuer, and audience pinned — without pinning, `jwt.verify` accepts any algorithm/issuer/audience the token itself claims, which is how "alg: none" and cross-service token-confusion attacks happen. */
const SESSION_JWT_ALGORITHM = 'HS256' as const;
const SESSION_JWT_ISSUER = 'polaris-oracle';
const SESSION_JWT_AUDIENCE = 'polaris-oracle-session';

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

  constructor(
    private readonly config: ConfigService,
    private readonly repo: EmailAuthRepository,
    private readonly stellar: StellarService,
    private readonly relay: AuthRelayService,
    private readonly faucet: FaucetService,
    @Inject(EMAIL_SENDER) private readonly sender: EmailSender,
  ) {}

  /**
   * Sends a one-time 6-digit OTP to `email` for sign-in. Enforces a per-email
   * cooldown (config: `emailCodeResendCooldownSecs`) to prevent spam. The code
   * is stored as a SHA-256 hash — never the plaintext — with a TTL set by
   * `emailCodeTtlSecs`. Always resolves (void) so callers can't tell whether
   * the address exists in the system.
   */
  async requestCode(email: string): Promise<void> {
    const normalized = canonicalizeEmail(email);
    const existing = this.repo.getCode(normalized);
    const cooldownMs = this.config.get<number>('emailCodeResendCooldownSecs')! * 1000;
    if (existing && Date.now() - existing.created_at < cooldownMs) {
      const waitSecs = Math.ceil((cooldownMs - (Date.now() - existing.created_at)) / 1000);
      throw new EmailAuthError(`Please wait ${waitSecs}s before requesting another code.`);
    }
    // Resending must not reset the guess counter: attempts persist across
    // resends (see EmailAuthRepository#saveCode), so a locked-out code stays
    // locked until it naturally expires instead of an attacker refreshing
    // the attempt budget by just asking for a new code.
    const maxAttempts = this.config.get<number>('emailCodeMaxAttempts')!;
    if (existing && existing.attempts >= maxAttempts && Date.now() <= existing.expires_at) {
      const waitSecs = Math.ceil((existing.expires_at - Date.now()) / 1000);
      throw new EmailAuthError(`Too many incorrect attempts. Try again in ${waitSecs}s.`);
    }

    const code = randomInt(100_000, 1_000_000).toString();
    const codeHash = hashCode(code);
    const ttlMs = this.config.get<number>('emailCodeTtlSecs')! * 1000;
    this.repo.saveCode(normalized, codeHash, Date.now() + ttlMs);

    await this.sender.send(
      normalized,
      'Your Polaris sign-in code',
      `Your sign-in code is ${code}. It expires in ${Math.round(ttlMs / 60_000)} minutes. If you didn't request this, ignore this email.`,
    );
  }

  /** Verifies the code, creating (once) and returning the email's custodial wallet, plus a signed session token to hand back as a cookie. */
  async verifyCode(email: string, code: string): Promise<{ address: string; sessionToken: string }> {
    const normalized = canonicalizeEmail(email);
    const row = this.repo.getCode(normalized);
    if (!row) {
      throw new EmailAuthError('No code was requested for this email, or it already expired. Request a new one.');
    }
    if (Date.now() > row.expires_at) {
      // Expiry is checked before attempts so a locked-out row is cleared once
      // its TTL passes instead of rejecting forever: the lockout is
      // time-bounded, and the next requestCode issues a fresh attempts=0 row.
      this.repo.deleteCode(normalized);
      throw new EmailAuthError('This code expired. Request a new one.');
    }
    const maxAttempts = this.config.get<number>('emailCodeMaxAttempts')!;
    if (row.attempts >= maxAttempts) {
      // Do NOT delete the row here: deleting it would let a caller simply
      // call requestCode again to get a fresh attempts=0 row immediately,
      // defeating the lockout. The row (and its attempts count) is left in
      // place until it naturally expires.
      throw new EmailAuthError('Too many incorrect attempts. Request a new code once this one expires.');
    }
    if (!timingSafeEqual(Buffer.from(hashCode(code)), Buffer.from(row.code_hash))) {
      this.repo.incrementAttempts(normalized);
      throw new EmailAuthError('Incorrect code.');
    }

    // Do NOT consume the code before the wallet exists: `getOrCreateWallet`
    // makes an on-chain `deployWallet` call on first login, and a transient
    // RPC failure there would otherwise burn a correctly-typed code and force
    // the user through a new email plus the resend cooldown. The code is
    // consumed only once the wallet and session are in place.
    const address = await this.getOrCreateWallet(normalized);
    const sessionToken = this.issueSessionToken(normalized, address);
    const consumed = this.repo.consumeCode(normalized);
    if (!consumed) {
      throw new EmailAuthError('This code has already been used. Request a new one.');
    }
    return { address, sessionToken };
  }

  /** Returns the session's `{ email, address }` if `token` is a valid, unexpired session — `null` otherwise (expired, tampered, revoked, or absent). */
  verifySession(token: string | undefined): SessionClaims | null {
    if (!token) return null;
    try {
      const claims = jwt.verify(token, this.config.get<string>('sessionJwtSecret')!, {
        algorithms: [SESSION_JWT_ALGORITHM],
        issuer: SESSION_JWT_ISSUER,
        audience: SESSION_JWT_AUDIENCE,
      }) as SessionClaims;
      const walletRow = this.repo.getWallet(claims.email);
      if (!walletRow) return null;
      const currentVersion = walletRow.session_version ?? 0;
      if (currentVersion !== claims.sessionVersion) return null;
      return { email: claims.email, address: claims.address, sessionVersion: claims.sessionVersion };
    } catch {
      return null;
    }
  }

  /** Revokes every existing session for `email` by bumping its session version — tokens minted before the bump fail `verifySession`. */
  logoutEverywhere(email: string): void {
    this.repo.bumpSessionVersion(canonicalizeEmail(email));
  }

  /** Signs and submits a sponsored contract call on behalf of `email`'s custodial wallet — the email-login equivalent of the frontend's `callAsWallet` + a browser passkey prompt, minus the browser. */
  async signAndSubmitTrade(
    email: string,
    contractId: string,
    functionName: string,
    args: WireArgs,
    contractKind?: ContractKind,
  ): Promise<{ txHash: string; walletAddress: string }> {
    const walletRow = this.repo.getWallet(canonicalizeEmail(email));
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

  /**
   * Re-authenticated key export — returns the custodial p

/* … truncated 4597 chars — edit only what you need near the top … */
