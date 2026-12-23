import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bull';

import { MarketModule } from './market.module';
import { TradeActivityRecorder } from './trade-activity-recorder.service';
import { WalletController } from './wallet.controller';
import { EmailAuthController } from './email-auth.controller';
import { StellarService } from '../stellar/stellar.service';
import { OracleService } from '../oracle/oracle.service';
import { EmailService } from '../email/email.service';
import { Wallet } from './entities/wallet.entity';
import { Trade } from './entities/trade.entity';
import { TradeActivity } from './entities/trade-activity.entity';
import { User } from '../users/entities/user.entity';

/**
 * DI smoke test for MarketModule.
 *
 * Compiles the module with Test.createTestingModule and overrides all I/O
 * providers (repositories, queues, external services) so that DI wiring
 * errors — such as a provider listed in `providers` without a matching
 * import — fail here instead of only surfacing at application boot.
 */
describe('MarketModule (DI smoke test)', () => {
  let moduleRef: TestingModule;

  const mockRepository = {
    find: jest.fn(),
    findOne: jest.fn(),
    findOneBy: jest.fn(),
    save: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    createQueryBuilder: jest.fn(),
  };

  const mockQueue = {
    add: jest.fn(),
    process: jest.fn(),
    on: jest.fn(),
    close: jest.fn(),
  };

  const mockStellarService = {
    getAccount: jest.fn(),
    submitTransaction: jest.fn(),
    getNetwork: jest.fn(),
  };

  const mockOracleService = {
    getPrice: jest.fn(),
    getLatestPrice: jest.fn(),
  };

  const mockEmailService = {
    sendEmail: jest.fn(),
    sendVerificationEmail: jest.fn(),
    sendPasswordResetEmail: jest.fn(),
  };

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [MarketModule],
    })
      .overrideProvider(getRepositoryToken(Wallet))
      .useValue(mockRepository)
      .overrideProvider(getRepositoryToken(Trade))
      .useValue(mockRepository)
      .overrideProvider(getRepositoryToken(TradeActivity))
      .useValue(mockRepository)
      .overrideProvider(getRepositoryToken(User))
      .useValue(mockRepository)
      .overrideProvider(getQueueToken('market'))
      .useValue(mockQueue)
      .overrideProvider(getQueueToken('trades'))
      .useValue(mockQueue)
      .overrideProvider(StellarService)
      .useValue(mockStellarService)
      .overrideProvider(OracleService)
      .useValue(mockOracleService)
      .overrideProvider(EmailService)
      .useValue(mockEmailService)
      .compile();
  });

  afterAll(async () => {
    if (moduleRef) {
      await moduleRef.close();
    }
  });

  it('compiles the module with all providers resolved', () => {
    expect(moduleRef).toBeDefined();
  });

  it('resolves TradeActivityRecorder', () => {
    const recorder = moduleRef.get(TradeActivityRecorder);
    expect(recorder).toBeDefined();
  });

  it('resolves WalletController', () => {
    const controller = moduleRef.get(WalletController);
    expect(controller).toBeDefined();
  });

  it('resolves EmailAuthController', () => {
    const controller = moduleRef.get(EmailAuthController);
    expect(controller).toBeDefined();
  });
});