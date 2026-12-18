import { PriceController } from './price.controller';
import { HERMES_FETCH_TIMEOUT_MS } from './pyth-price';

describe('PriceController', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('returns 503 when Hermes hangs past the timeout', async () => {
    jest.useFakeTimers();

    const neverResolvingFetch = jest.fn(
      () => new Promise<Response>(() => {}),
    );
    global.fetch = neverResolvingFetch as unknown as typeof fetch;

    const controller = new PriceController();
    const promise = controller.get('0xabc');

    // Advance past the Hermes timeout so the AbortController fires.
    jest.advanceTimersByTime(HERMES_FETCH_TIMEOUT_MS + 1);

    await expect(promise).rejects.toMatchObject({
      status: 503,
      message: 'Hermes timed out',
    });

    expect(neverResolvingFetch).toHaveBeenCalledTimes(1);
  });
});
