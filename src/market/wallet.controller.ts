import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { StrKey } from '@stellar/stellar-sdk';
import { clientIp } from '../client-ip';
import { SlidingWindowLimiter } from '../sliding-window-limiter';
import { StellarService } from './stellar.service';
import { AuthRelayService } from './auth-relay.service';
import { WalletDeployRateLimiter } from './wallet-deploy-rate-limiter.service';
import { AdminActivityRepository, type WalletActionFunction } from './admin-activity.repository';
import { feeBearingAmount } from './wire-args';
import { CREDENTIAL_ID, DeployWalletDto, PUBLIC_KEY_HEX } from './dto/deploy-wallet.dto';
import { PasskeyWalletRepository } from './passkey-wallet.repository';
import { PerpetualRepository } from './perpetual.repository';
import { PrepareAuthDto } from './dto/prepare-auth.dto';
import { SubmitAuthDto } from './dto/submit-auth.dto';

/**
 * Passkey smart-wallet endpoints: gasless deploy (this process pays), and
 * the two-step sponsored-transaction relay (`prepare` / `submit`) described
 * in `AuthRelayService`.
 */
@Controller('wallets')
export class WalletController {
  private readonly logger = new Logger(WalletController.name);
  /** `prepare` costs a few RPC reads; `submit` also spends this server's XLM on fees. `deploy` shares prepare's budget for the reads it does before its own, much lower, limit. */
  private readonly prepareLimiter: SlidingWindowLimiter;
  private readonly submitLimiter: SlidingWindowLimiter;

  constructor(
    private readonly stellar: StellarService,
    private readonly relay: AuthRelayService,
    private readonly config: ConfigService,
    private readonly deployRateLimiter: WalletDeployRateLimiter,
    private readonly activity: AdminActivityRepository,
    private readonly passkeys: PasskeyWalletRepository,
    private readonly perpetuals: PerpetualRepository,
  ) {
    this.prepareLimiter = new SlidingWindowLimiter(config.get<number>('relayPrepareMaxPerMinute')!, 60_000);
    this.submitLimiter = new SlidingWindowLimiter(config.get<number>('relaySubmitMaxPerMinute')!, 60_000);
  }

  /**
   * The address a passkey with this public key resolves to, whether or not
   * it's been deployed yet — the "portable identity" lookup: a caller can
   * check this before deciding whether to prompt registration or just sign
   * a bettor in. Free (a simulated read), not a transaction.
   */
  @Get('resolve')
  async resolve(@Query('publicKeyHex') publicKeyHex: string) {
    const factoryId = this.config.get<string>('smartWalletFactoryContract');
    if (typeof publicKeyHex !== 'string' || !PUBLIC_KEY_HEX.test(publicKeyHex)) {
      throw new BadRequestException('publicKeyHex query param must be an uncompressed secp256r1 public key in hex');
    }
    if (!factoryId) {
      throw new BadRequestException('SMART_WALLET_FACTORY_CONTRACT must be configured to resolve wallets');
    }
    const address = await this.stellar.resolveWallet(factoryId, Buffer.from(publicKeyHex, 'hex'));
    return { address };
  }

  /**
   * Spendable native-XLM balance, in stroops, for any wallet address —
   * passkey or email-custodial, same shape either way since both are
   * ordinary smart-wallet contract instances. Powers the header's balance
   * display next to a signed-in wallet; free (a simulated SEP-41 `balance`
   * read), not a transaction.
   */
  @Get('balance')
  async balance(@Query('address') address: string) {
    if (typeof address !== 'string' || !(StrKey.isValidContract(address) || StrKey.isValidEd25519PublicKey(address))) {
      throw new BadRequestException('address query param must be a valid Stellar address');
    }
    const nativeXlmSac = this.config.get<string>('nativeXlmSac');
    if (!nativeXlmSac) {
      throw new BadRequestException('NATIVE_XLM_SAC must be configured to read wallet balances');
    }
    const balanceStroops = await this.stellar.tokenBalance(nativeXlmSac, address);
    return { balanceStroops: balanceStroops.toString() };
  }

  /** Finds a wallet from its passkey alone. The caller must verify a fresh assertion against `publicKeyHex` before trusting `address`; see `PasskeyWalletRepository`. */
  @Get('by-credential')
  byCredential(@Query('credentialId') credentialId: string) {
    if (typeof credentialId !== 'string' || !CREDENTIAL_ID.test(credentialId)) {
      throw new BadRequestException('credentialId query param must be an unpadded base64url WebAuthn credential id');
    }
    const row = this.passkeys.get(credentialId);
    if (!row) throw new NotFoundException('no wallet is known for this passkey');
    return { address: row.address, publicKeyHex: row.public_key_hex };
  }

  /** Every market and perpetual this wallet has traded through the relay, so a returning user's positions can be found without browser state. */
  @Get('activity')
  walletActivity(@Query('address') address: string) {
    if (typeof address !== 'string' || !StrKey.isValidContract(address)) {
      throw new BadRequestException('address query param must be a wallet contract address');
    }
    return {
      contracts: this.activity.getContractsForWallet(address).map((contractId) => ({
        contractId,
        contractKind: this.perpetuals.getById(contractId) ? 'perpetual' : 'market',
      })),
    };
  }

  /** Idempotent: a wallet that already exists is returned without deploying or counting against the deploy limit, so retries and existing users recording their `credentialId` are free. */
  @Post('deploy')
  async deploy(@Req() req: Request, @Body() dto: DeployWalletDto) {
    const ip = clientIp(req);
    this.limit(this.prepareLimiter, ip);
    const factoryId = this.config.get<string>('smartWalletFactoryContract');
    if (!factoryId) {
      throw new BadRequestException('SMART_WALLET_FACTORY_CONTRACT must be configured to deploy wallets');
    }
    const publicKeyHex = dto.publicKeyHex.toLowerCase();
    const known = dto.credentialId ? this.passkeys.get(dto.credentialId) : undefined;
    if (known && known.public_key_hex !== publicKeyHex) throw credentialConflict();

    const publicKey = Buffer.from(publicKeyHex, 'hex');
    // Unreadable is treated as "not there": `ensureWallet` checks again.
    let address = await this.stellar.findWallet(factoryId, publicKey).catch(() => undefined);
    if (!address) {
      if (!this.deployRateLimiter.tryConsume(ip)) {
        throw new HttpException(
          'Too many new wallets have been created recently. Please try again in an hour.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      address = await this.stellar.ensureWallet(factoryId, publicKey);
    }
    // Can still lose to a concurrent request that bound the credential to another key.
    if (dto.credentialId && !this.passkeys.save(dto.credentialId, publicKeyHex, address)) throw credentialConflict();
    return { address };
  }

  @Post('tx/prepare')
  async prepare(@Req() req: Request, @Body() dto: PrepareAuthDto) {
    this.limit(this.prepareLimiter, clientIp(req));
    return this.relay.prepare(dto.walletAddress, dto.contractId, dto.function, dto.args, dto.contractKind);
  }

  @Post('tx/submit')
  async submit(@Req() req: Request, @Body() dto: SubmitAuthDto) {
    this.limit(this.submitLimiter, clientIp(req));
    const result = await this.relay.submit(
      dto.contractId,
      dto.function,
      dto.args,
      dto.entryXdr,
      dto.validUntilLedgerSeq,
      {
        authenticatorDataHex: dto.assertion.authenticatorDataHex,
        clientDataJsonBase64: dto.assertion.clientDataJsonBase64,
        signatureHex: dto.assertion.signatureHex,
      },
      dto.contractKind,
    );
    // Best-effort admin-dashboard logging, after the on-chain result is
    // already confirmed — never let this affect the real response. See
    // AdminActivityRepository's doc comment: a read-side cache, not a
    // second source of truth, so a failure here is just a dropped
    // dashboard row, not something worth failing the request over.
    try {
      const feeBps = ['buy', 'sell'].includes(dto.function)
        ? await (dto.contractKind === 'perpetual'
            ? this.stellar.getPerpetualFee(dto.contractId)
            : this.stellar.getFee(dto.contractId)
          ).catch(() => undefined) // the row matters more than its fee: `/wallets/activity` is built from it
        : undefined;
      this.activity.recordWalletAction({
        contractId: dto.contractId,
        walletAddress: result.walletAddress,
        functionName: dto.function as WalletActionFunction,
        collateralAmount: feeBearingAmount(dto.function, dto.args),
        feeBps,
        txHash: result.txHash,
        source: 'passkey',
      });
    } catch (err) {
      this.logger.warn(`failed to record admin-activity row for tx ${result.txHash}: ${(err as Error).message}`);
    }
    return { txHash: result.txHash };
  }

  private limit(limiter: SlidingWindowLimiter, ip: string): void {
    if (!limiter.tryConsume(ip)) {
      throw new HttpException('Too many requests. Please wait a minute and try again.', HttpStatus.TOO_MANY_REQUESTS);
    }
  }
}

function credentialConflict(): ConflictException {
  return new ConflictException('this passkey is already registered to a different wallet key');
}
