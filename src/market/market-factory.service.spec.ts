import { ConfigService } from '@nestjs/config';
import { MarketFactoryService } from './market-factory.service';
import { MarketEvents } from './market-events';
import type { WatchedMarket } from './market.types';

function makeMarket(overrides: Partial<WatchedMarket> = {}): WatchedMarket {
  return {
    feedId: 1,
    contractId: 'CABC',
    symbol: 'BTC',
    strikePriceCents: '100',
    treasury: 'GVAULT',
    ...overrides,
  } as WatchedMarket;
}

describe('MarketFactoryService.redeemFromMarket', () => {
  let repo: any;
  let markets: any;
  let stellar: any;
  let config: any;
  let events: MarketEvents;
  let activity: any;
  let service: MarketFactoryService;

  beforeEach(() => {
    repo = { recordFactoryRun: jest.fn(), hasOpenMarket: jest.fn().mockReturnValue(true) };
    markets = { watch: jest.fn(), create: jest.fn() };
    stellar = {
      redeemFromMarket: jest.fn().mockResolvedValue({ txHash: 'tx1' }),
      getMarketTreasury: jest.fn().mockResolvedValue('GVAULT'),
    };
    config = {
      get: jest.fn((key: string) => {
        if (key === 'vaultContract') return 'GVAULT';
        if (key === 'feedCatalog') return [];
        if (key === 'marketFactoryIntervalSecs') return 60;
        return undefined;
      }),
    };
    events = new MarketEvents();
    activity = {
      recordVaultFlow: jest.fn(),
      getFlag: jest.fn().mockReturnValue(null),
      setFlag: jest.fn(),
    };
    service = new MarketFactoryService(repo, markets, stellar, config, events, activity);
  });

  afterEach(() => {
    service.onModuleDestroy();
  });

  it('returns early when VAULT_CONTRACT is not configured', async () => {
    config.get.mockImplementation((key: string) =>
      key === 'vaultContract' ? undefined : key === 'feedCatalog' ? [] : 60,
    );
    await (service as any).redeemFromMarket(makeMarket());
    expect(stellar.redeemFromMarket).not.toHaveBeenCalled();
    expect(activity.recordVaultFlow).not.toHaveBeenCalled();
  });

  it('skips when the market treasury is not the vault (manual markets)', async () => {
    stellar.getMarketTreasury.mockResolvedValue('GOTHER');
    await (service as any).redeemFromMarket(makeMarket({ treasury: 'GOTHER' }));
    expect(stellar.redeemFromMarket).not.toHaveBeenCalled();
    expect(activity.recordVaultFlow).not.toHaveBeenCalled();
  });

  it('writes a vault_flows row with direction=in and status=ok on success', async () => {
    await (service as any).redeemFromMarket(makeMarket());
    expect(stellar.redeemFromMarket).toHaveBeenCalledWith('CABC');
    expect(activity.recordVaultFlow).toHaveBeenCalledWith(
      expect.objectContaining({ direction: 'in', status: 'ok' }),
    );
  });

  it('writes status=failed with the error when redemption fails', async () => {
    stellar.redeemFromMarket.mockRejectedValue(new Error('boom'));
    await (service as any).redeemFromMarket(makeMarket());
    expect(activity.recordVaultFlow).toHaveBeenCalledWith(
      expect.objectContaining({ direction: 'in', status: 'failed', error: 'boom' }),
    );
  });

  it('swallows a failure of the vault_flows logging itself', async () => {
    activity.recordVaultFlow.mockImplementation(() => {
      throw new Error('db down');
    });
    await expect((service as any).redeemFromMarket(makeMarket())).resolves.toBeUndefined();
  });

  it('is triggered by the finalized event listener alongside rollFeed', async () => {
    const redeemSpy = jest.spyOn(service as any, 'redeemFromMarket').mockResolvedValue(undefined);
    const rollSpy = jest.spyOn(service as any, 'rollFeed').mockResolvedValue({ status: 'skipped' });
    config.get.mockImplementation((key: string) => {
      if (key === 'feedCatalog') return [{ feedId: 1, hermesFeedId: 'h1', symbol: 'BTC' }];
      if (key === 'marketFactoryIntervalSecs') return 60;
      return undefined;
    });
    service.onModuleInit();
    events.emit('finalized', makeMarket());
    expect(redeemSpy).toHaveBeenCalled();
    expect(rollSpy).toHaveBeenCalled();
  });
});
