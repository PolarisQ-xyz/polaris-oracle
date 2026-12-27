import { Controller, Get, Header } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HealthService, type HealthReport } from './health.service';

@Controller()
export class StatusController {
  constructor(
    private readonly health: HealthService,
    private readonly config: ConfigService,
  ) {}

  /** Always 200 while the process can answer: `degraded` is for people and monitors, not a reason for Fly to take the machine out of service. */
  @Get('health')
  @Header('Cache-Control', 'no-store')
  getHealth(): Promise<HealthReport> {
    return this.health.check();
  }

  /** What the frontend needs to know before showing sign-in options. */
  @Get('config/public')
  publicConfig() {
    return {
      network: this.config.get<string>('stellarNetwork')!,
      emailLoginEnabled: this.config.get<boolean>('emailLoginEnabled')!,
    };
  }
}
