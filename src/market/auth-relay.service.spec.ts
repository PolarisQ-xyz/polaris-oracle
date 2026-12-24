import { ConfigService } from '@nestjs/config';
import { AuthRelayService } from './auth-relay.service';
import { AsyncLock } from '../common/account-lock';

describe('AuthRelayService', () => {
  it('serializes concurrent submit() calls so getAccount never overlaps sendTransaction', async () => {
    const lock = new AsyncLock();
    const events: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const server = {
      getAccount: jest.fn(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        events.push('getAccount');
        await new Promise((resolve) => setTimeout(resolve, 10));
        return {
          accountId: () => 'GABC',
          sequenceNumber: () => '1',
          incrementSequenceNumber: () => undefined,
        };
      }),
      simulateTransaction: jest.fn(async () => ({})),
      sendTransaction: jest.fn(async () => {
        events.push('sendTransaction');
        inFlight -= 1;
        return { hash: 'txhash' };
      }),
      getTransaction: jest.fn(async () => ({ successful: true })),
    };

    const stellar = {
      accountLock: lock,
      getPublicKey: () => 'GABC',
      getSecretKey: () => 'SABC',
    };

    const config = {
      get: (key: string) => {
        if (key === 'STELLAR_HORIZON_URL') return 'https://horizon-testnet.stellar.org';
        if (key === 'STELLAR_NETWORK_PASSPHRASE') return 'Test SDF Network ; September 2015';
        return undefined;
      },
    } as unknown as ConfigService;

    const service = new AuthRelayService(config, stellar as any);
    (service as any).server = server;

    await Promise.all([service.submit(), service.submit()]);

    expect(maxInFlight).toBe(1);
    expect(events).toEqual([
      'getAccount',
      'sendTransaction',
      'getAccount',
      'sendTransaction',
    ]);
  });
});
