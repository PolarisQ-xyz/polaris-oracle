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
    const maxAttempts = this.config.get<number>('emailCodeMaxAttempts')!;
    if (row.attempts >= maxAttempts) {
      // Do NOT delete the row here: deleting it would let a caller simply
      // call requestCode again to get a fresh attempts=0 row immediately,
      // defeating the lockout. The row (and its attempts count) is left in
      // place until it naturally expires.
      throw new EmailAuthError('Too many incorrect attempts. Request a new code once this one expires.');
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
      const claims = jwt.verify(token, this.config.get<string>('sessionJwtSecret')!, {
        algorithms: [SESSION_JWT_ALGORITHM],
        issuer: SESSION_JWT_ISSUER,
        audience: SESSION_JWT_AUDIENCE,
      }) as SessionClaims;
      return { email: claims.email, address: claims.address };
    } catch {
      return null;
    }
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
   * Re-authenticated key export — returns the custodial private key so the
   * user can import it into a self-custody wallet (issue #183).
   *
   * Requires a fresh OTP verification first (the caller must have just
   * called `verifyCode` and hold a valid session). The key is returned as a
   * hex-encoded SEC1 DER private key (the same format `generateP256Keypair`
   * produces) so it can be imported into any secp256r1-capable wallet.
   *
   * Rate-limiting: at most 3 exports per hour per email (enforced in the
   * repository layer). Each export is audit-logged.
   */
  exportPrivateKey(email: string): { privateKeyHex: string; walletAddress: string } {
    // Canonicalize here too: sessions issued before the #119 canonicalization
    // carry the raw email (e.g. `jane.doe@gmail.com`), and the repository keys
    // wallets, export rate-limits and audit rows by the canonical form.
    const normalized = canonicalizeEmail(email);
    const walletRow = this.repo.getWallet(normalized);
    if (!walletRow) {
      throw new EmailAuthError('No wallet found for this email — sign in first.');
    }
    const recentExports = this.repo.countRecentKeyExports(normalized);
    if (recentExports >= 3) {
      throw new EmailAuthError('Too many key export requests — try again later.');
    }
    const privateKey = decryptAtRest(walletRow.encrypted_private_key, this.config.get<string>('emailWalletEncKeyHex')!);
    this.repo.recordKeyExport(normalized);
    return { privateKeyHex: privateKey.toString('hex'), walletAddress: walletRow.address };
  }

  private async getOrCreateWallet(email: string): Promise<string> {
    const normalized = canonicalizeEmail(email);
    const existing = this.repo.getWallet(normalized);
    if (existing) return existing.address;

    const { privateKey, publicKey } = generateP256Keypair();
    const factoryId = this.config.get<string>('smartWalletFactoryContract');
    if (!factoryId) {
      throw new EmailAuthError('Email wallets are not configured on this server yet.');
    }

    const address = await this.stellar.deployWallet(factoryId, publicKey);
    const encrypted = encryptAtRest(privateKey, this.config.get<string>('emailWalletEncKeyHex')!);
    this.repo.saveWallet(normalized, address, publicKey.toString('hex'), encrypted);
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

  /**
   * Signs and returns a JWT session token encoding `{ email, address }`.
   * TTL is set by config `sessionTtlSecs`; secret by `sessionJwtSecret`.
   * This token is handed back to the client as a cookie and verified by
   * `verifySession` on subsequent requests.
   */
  private issueSessionToken(email: string, address: string): string {
    const ttlSecs = this.config.get<number>('sessionTtlSecs')!;
    return jwt.sign({ email, address } satisfies SessionClaims, this.config.get<string>('sessionJwtSecret')!, {
      expiresIn: ttlSecs,
      algorithm: SESSION_JWT_ALGORITHM,
      issuer: SESSION_JWT_ISSUER,
      audience: SESSION_JWT_AUDIENCE,
    });
  }
}

function hashCode(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

/**
 * Collapses the login-identity variants most inboxes treat as the same
 * mailbox but a naive `trim().toLowerCase()` does not: plus-addressing
 * (`user+tag@gmail.com` → `user@gmail.com`) and, for the handful of
 * providers that ignore dots in the local part (gmail.com,
 * googlemail.com), dot variants (`u.s.er@gmail.com` → `user@gmail.com`).
 * Without this, one real inbox can mint an unbounded number of distinct
 * `normalized` keys — and thus unbounded faucet-funded custodial wallets —
 * by varying the plus-tag or dot placement while every code email still
 * lands in the same mailbox.
 */
function canonicalizeEmail(email: string): string {
  const lower = email.trim().toLowerCase();
  const at = lower.lastIndexOf('@');
  if (at === -1) return lower;
  let local = lower.slice(0, at);
  const domain = lower.slice(at + 1);
  const plusIdx = local.indexOf('+');
  if (plusIdx !== -1) local = local.slice(0, plusIdx);
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    local = local.replace(/\./g, '');
  }
  return `${local}@${domain}`;
}
