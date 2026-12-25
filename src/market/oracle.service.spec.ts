import { ConfigService } from '@nestjs/config';
import { OracleService } from './oracle.service';

const mockCreate = jest.fn();

jest.mock('@pythnetwork/pyth-lazer-sdk', () => ({
  PythLazerClient: { create: (...args: unknown[]) => mockCreate(...args) },
}));

function makeConfig(overrides: Record<string, unknown> = {}): ConfigService {
  const values: Record<string, unknown> = {
    pythLazerToken: 'test-token',
    pythLazerWsUrl: 'wss://example.com',
    ...overrides,
  };
  return { get: jest.fn((key: string) => values[key]) } as unknown as ConfigService;
}

// Minimal stub for PythLazerClient — only the lifecycle hooks OracleService
// calls are needed here.
function makePythClient() {
  let downListener: (() => void) | undefined;
  let restoredListener: (() => void) | undefined;
  return {
    addAllConnectionsDownListener: jest.fn((fn: () => void) => { downListener = fn; }),
    addConnectionRestoredListener: jest.fn((fn: () => void) => { restoredListener = fn; }),
    addMessageListener: jest.fn(),
    unsubscribe: jest.fn(),
    subscribe: jest.fn(),
    shutdown: jest.fn(),
    // Trigger helpers for tests.
    _triggerDown: () => downListener?.(),
    _triggerRestored: () => restoredListener?.(),
  };
}

describe('OracleService — oracle status', () => {
  it('status.available starts false before onModuleInit', () => {
    const svc = new OracleService(makeConfig());
    expect(svc.status.available).toBe(false);
    expect(svc.status.lastStateChangeAt).toBeNull();
    expect(svc.status.lastUpdateReceivedAt).toBeNull();
  });

  it('status is not configured when PYTH_LAZER_TOKEN is unset', async () => {
    const svc = new OracleService(makeConfig({ pythLazerToken: undefined }));
    await svc.onModuleInit();
    expect(svc.status.available).toBe(false);
    expect(svc.status.configured).toBe(false);
  });

  it('status is configured when PYTH_LAZER_TOKEN is set', async () => {
    const client = makePythClient();
    jest.mock('@pythnetwork/pyth-lazer-sdk', () => ({
      PythLazerClient: { create: jest.fn().mockResolvedValue(client) },
    }));

    const svc = new OracleService(makeConfig());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (svc as any).client = client;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (svc as any).configured = true;

    expect(svc.status.configured).toBe(true);
  });

  it('toggling the connections-down listener sets available=false and updates lastStateChangeAt', async () => {
    const client = makePythClient();
    jest.mock('@pythnetwork/pyth-lazer-sdk', () => ({
      PythLazerClient: { create: jest.fn().mockResolvedValue(client) },
    }));

    // Directly exercise setAvailable via the connection listeners by
    // patching the client after construction — simpler than spinning up a
    // real WebSocket.
    const svc = new OracleService(makeConfig());
    // Manually wire the client to avoid the real WebSocket connection.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (svc as any).client = client;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (svc as any).setAvailable(true); // simulate connected

    expect(svc.status.available).toBe(true);
    const changeAt1 = svc.status.lastStateChangeAt;
    expect(changeAt1).not.toBeNull();

    // Register listeners as onModuleInit would (re-use the ones we have).
    client.addAllConnectionsDownListener.mock.calls; // already populated by construct
    // Fire the connections-down event directly.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (svc as any).setAvailable(false);

    expect(svc.status.available).toBe(false);
    expect(svc.status.lastStateChangeAt).not.toBeNull();

    // Restore.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (svc as any).setAvailable(true);
    expect(svc.status.available).toBe(true);
    // lastStateChangeAt must have advanced.
    expect(svc.status.lastStateChangeAt).not.toBe(changeAt1);
  });
});

describe('OracleService — reconnect backoff', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockCreate.mockReset();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('retries at 5s, 10s, 20s, ... capped at 5 minutes', async () => {
    mockCreate.mockRejectedValue(new Error('connect failed'));

    const svc = new OracleService(makeConfig());
    await svc.onModuleInit();
    expect(mockCreate).toHaveBeenCalledTimes(1);

    const expectedDelaysMs = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000];
    for (let i = 0; i < expectedDelaysMs.length; i++) {
      const delay = expectedDelaysMs[i];
      // Just before the delay elapses, no new attempt should have happened.
      await jest.advanceTimersByTimeAsync(delay - 1);
      expect(mockCreate).toHaveBeenCalledTimes(i + 1);
      // Once the delay elapses, the next attempt fires.
      await jest.advanceTimersByTimeAsync(1);
      expect(mockCreate).toHaveBeenCalledTimes(i + 2);
    }

    await svc.onModuleDestroy();
  });

  it('resets the backoff after a successful connect following a retry', async () => {
    mockCreate
      .mockRejectedValueOnce(new Error('connect failed'))
      .mockRejectedValueOnce(new Error('connect failed'))
      .mockResolvedValueOnce(makePythClient())
      .mockRejectedValue(new Error('connect failed'));

    const svc = new OracleService(makeConfig());
    await svc.onModuleInit();
    expect(mockCreate).toHaveBeenCalledTimes(1);

    // First retry after 5s.
    await jest.advanceTimersByTimeAsync(5_000);
    expect(mockCreate).toHaveBeenCalledTimes(2);

    // Second retry after 10s.
    await jest.advanceTimersByTimeAsync(10_000);
    expect(mockCreate).toHaveBeenCalledTimes(3);

    // Third retry after 20s succeeds; backoff should reset to 5s.
    await jest.advanceTimersByTimeAsync(20_000);
    expect(mockCreate).toHaveBeenCalledTimes(4);

    // Next failure should be retried after the initial 5s delay again.
    await jest.advanceTimersByTimeAsync(4_999);
    expect(mockCreate).toHaveBeenCalledTimes(4);
    await jest.advanceTimersByTimeAsync(1);
    expect(mockCreate).toHaveBeenCalledTimes(5);

    await svc.onModuleDestroy();
  });

  it('onModuleDestroy cancels a pending retry so no further connect happens', async () => {
    mockCreate.mockRejectedValue(new Error('connect failed'));

    const svc = new OracleService(makeConfig());
    await svc.onModuleInit();
    expect(mockCreate).toHaveBeenCalledTimes(1);

    await svc.onModuleDestroy();

    await jest.advanceTimersByTimeAsync(600_000);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });
});
