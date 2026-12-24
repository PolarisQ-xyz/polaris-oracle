import { Controller, Get, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import configuration from './config/configuration';
import { MarketModule } from './market/market.module';

interface UptimeSample {
  timestamp: string;
  healthy: boolean;
}

const UPTIME_WINDOW_MS = 24 * 60 * 60 * 1000;
const uptimeSamples: UptimeSample[] = [];

function recordHealthSample(healthy: boolean): void {
  const now = Date.now();
  uptimeSamples.push({ timestamp: new Date(now).toISOString(), healthy });
  const cutoff = now - UPTIME_WINDOW_MS;
  while (uptimeSamples.length > 0 && Date.parse(uptimeSamples[0].timestamp) < cutoff) {
    uptimeSamples.shift();
  }
}

@Controller('status')
export class StatusController {
  @Get()
  getStatus() {
    const healthy = true;
    recordHealthSample(healthy);

    const total = uptimeSamples.length;
    const healthyCount = uptimeSamples.filter((sample) => sample.healthy).length;
    const uptimePercentage = total === 0 ? 100 : (healthyCount / total) * 100;

    return {
      status: healthy ? 'ok' : 'degraded',
      healthy,
      timestamp: new Date().toISOString(),
      uptime: {
        window: '24h',
        percentage: Number(uptimePercentage.toFixed(2)),
        samples: total,
        history: uptimeSamples,
      },
    };
  }
}

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [configuration] }),
    MarketModule,
  ],
  controllers: [StatusController],
})
export class AppModule {}
