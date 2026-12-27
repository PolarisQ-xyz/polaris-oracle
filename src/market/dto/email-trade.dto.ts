import { IsIn, IsObject, IsOptional, IsString, IsUUID, Length } from 'class-validator';
import { SPONSORABLE_FUNCTIONS } from '../wire-args';
import { CONTRACT_KINDS, type ContractKind } from './prepare-auth.dto';

export class EmailTradeDto {
  @IsString()
  @Length(56, 56)
  contractId!: string;

  @IsIn(SPONSORABLE_FUNCTIONS)
  function!: string;

  @IsObject()
  args!: Record<string, string | number>;

  @IsOptional()
  @IsIn(CONTRACT_KINDS)
  contractKind?: ContractKind;

  /** New for every trade the user makes. A repeat means the same request was re-sent, so it must not trade again. */
  @IsOptional()
  @IsUUID()
  requestId?: string;
}
