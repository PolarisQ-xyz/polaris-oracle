import { IsString, Matches } from 'class-validator';
import { StrKey } from '@stellar/stellar-sdk';

export class RetryRedeemDto {
  @IsString()
  @Matches(/^C[A-Z2-7]{55}$/, {
    message: 'marketContractId must be a valid contract StrKey',
  })
  marketContractId!: string;

  static isValidContractId(value: unknown): value is string {
    return typeof value === 'string' && StrKey.isValidContract(value);
  }
}
