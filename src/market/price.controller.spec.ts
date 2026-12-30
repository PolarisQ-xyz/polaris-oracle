import { ConfigService } from '@nestjs/config';
import { PriceController } from './price.controller';

describe('GET /prices/spot', () => {
  const config = { get: (k: string) => ({ reflectorContract: 'CREF', reflectorAsset: 'XLM' })[k] } as unknown as ConfigService;

  it('reads the feed once for many visitors', async () => {
    const getReflectorPrice = jest.fn().mockResolvedValue({ usd: '0.1123', at: 1 });
    const controller = new PriceController(config, { getReflectorPrice } as any);
    expect(await Promise.all([controller.spot(), controller.spot()])).toEqual([{ usd: '0.1123', at: 1 }, { usd: '0.1123', at: 1 }]);
    expect(getReflectorPrice).toHaveBeenCalledTimes(1);
  });

  it('answers 503 when the feed is down, without asking it again for every visitor', async () => {
    jest.useFakeTimers();
    try {
      const getReflectorPrice = jest.fn().mockRejectedValueOnce(new Error('fetch failed')).mockResolvedValue({ usd: '0.1', at: 1 });
      const controller = new PriceController(config, { getReflectorPrice } as any);
      for (let i = 0; i < 50; i++) await expect(controller.spot()).rejects.toMatchObject({ status: 503 });
      expect(getReflectorPrice).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(11_000);
      await expect(controller.spot()).resolves.toMatchObject({ usd: '0.1' });
    } finally {
      jest.useRealTimers();
    }
  });
});
