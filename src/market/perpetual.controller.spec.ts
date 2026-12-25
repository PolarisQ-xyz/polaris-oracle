import { NotFoundException, ConflictException } from '@nestjs/common';
import { PerpetualController } from './perpetual.controller';

describe('PerpetualController.doCheckpoint', () => {
  let controller: PerpetualController;
  let perpetuals: { get: jest.Mock };
  let lazer: { waitForUpdate: jest.Mock };
  let refreshMockRedstonePrice: jest.Mock;
  let recordPriceCheckpoint: jest.Mock;

  beforeEach(() => {
    perpetuals = { get: jest.fn() };
    lazer = { waitForUpdate: jest.fn() };
    refreshMockRedstonePrice = jest.fn();
    recordPriceCheckpoint = jest.fn();

    controller = new PerpetualController(
      perpetuals as any,
      lazer as any,
      { refreshMockRedstonePrice } as any,
      { recordPriceCheckpoint } as any,
    );
  });

  it('returns 404 for an unknown id before any Lazer wait or transaction', async () => {
    perpetuals.get.mockReturnValue(undefined);

    await expect(controller.doCheckpoint('unknown-id')).rejects.toBeInstanceOf(
      NotFoundException,
    );

    expect(lazer.waitForUpdate).not.toHaveBeenCalled();
    expect(refreshMockRedstonePrice).not.toHaveBeenCalled();
    expect(recordPriceCheckpoint).not.toHaveBeenCalled();
  });

  it('returns 409 for a terminated perpetual before any Lazer wait or transaction', async () => {
    perpetuals.get.mockReturnValue({ id: 'p1', status: 'terminated' });

    await expect(controller.doCheckpoint('p1')).rejects.toBeInstanceOf(
      ConflictException,
    );

    expect(lazer.waitForUpdate).not.toHaveBeenCalled();
    expect(refreshMockRedstonePrice).not.toHaveBeenCalled();
    expect(recordPriceCheckpoint).not.toHaveBeenCalled();
  });
});
