import { IsString, Matches } from 'class-validator';

export class ExportKeyDto {
  @IsString()
  @Matches(/^\d{6}$/, { message: 'code must be a 6-digit string' })
  code: string;
}