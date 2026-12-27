import { IsOptional, IsString, Matches } from 'class-validator';

/** 65-byte uncompressed secp256r1 SEC1 public key, hex-encoded (130 hex chars). */
export const PUBLIC_KEY_HEX = /^04[0-9a-fA-F]{128}$/;
/** Unpadded base64url of 16 to 1023 bytes, the sizes WebAuthn allows for a credential id. */
export const CREDENTIAL_ID = /^[A-Za-z0-9_-]{22,1364}$/;

export class DeployWalletDto {
  @IsString()
  @Matches(PUBLIC_KEY_HEX, {
    message: 'publicKeyHex must be a 65-byte (130 hex char) uncompressed SEC1 point starting with 04',
  })
  publicKeyHex!: string;

  /** Stored so the wallet can be found again from the passkey alone; see `PasskeyWalletRepository`. Optional: older clients don't send it. */
  @IsOptional()
  @IsString()
  @Matches(CREDENTIAL_ID, { message: 'credentialId must be an unpadded base64url WebAuthn credential id' })
  credentialId?: string;
}
