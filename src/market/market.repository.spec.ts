import { Test } from '@nestjs/testing';
import { DatabaseCloser } from './database.provider';
import { MarketRepository } from './market.repository';
import { AdminActivityRepository } from './admin-activity.repository';

describe('shared DATABASE handle shutdown', () => {
  it('is closed only by DatabaseCloser when the app closes', async () => {
    const closeSpy = jest.fn();
    const db = { close: closeSpy } as any;

    const moduleRef = await Test.createTestingModule({
      providers: [
        { provide: 'DATABASE', useValue: db },
        { provide: DatabaseCloser, useFactory: () => new DatabaseCloser(db) },
        {
          provide: MarketRepository,
          useFactory: () => new MarketRepository(db),
        },
        {
          provide: AdminActivityRepository,
          useFactory: () => new AdminActivityRepository(db),
        },
      ],
    }).compile();

    const app = moduleRef.createNestApplication();
    await app.init();
    await app.close();

    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});
