import { IsInt, IsNumberString, Matches, Max, Min } from 'class-validator';

/** No `strikePriceCents`/`expiry`/`gracePeriodSecs` — none exist on `polaris-perpetual`. See `CreateMarketDto` for the fee/liquidity fields' shared meaning. */
export class CreatePerpetualDto {
  @IsInt()
  @Min(0)
  @Max(1000)
  baseFeeBps!: number;

  @IsInt()
  @Min(0)
  @Max(1000)
  minFeeBps!: number;

  @IsNumberString()
  @Matches(/^[1-9]\d*$/, { message: 'initialLiquidityStroops must be a positive integer string' })
  initialLiquidityStroops!: string;
}
