import { sendingServer } from './sending-server';

const TX = {} as never;

describe('sendingServer', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  /** Answers in order; an Error is thrown. */
  function make(...answers: (Error | { status: string })[]) {
    const reply = jest.fn(async () => {
      const next = answers.shift()!;
      if (next instanceof Error) throw next;
      return next;
    });
    return { reply, server: sendingServer({ sendTransaction: reply, getTransaction: reply, other: () => 'inherited' } as never) };
  }
  async function send(server: ReturnType<typeof sendingServer>) {
    const outcome = server.sendTransaction(TX).then((r) => r.status, (e: Error) => e.message);
    await jest.advanceTimersByTimeAsync(10_000);
    return outcome;
  }

  it('a dropped poll means "not found yet", not an error', async () => {
    const { server } = make(new Error('socket hang up'), { status: 'SUCCESS' });
    await expect(server.getTransaction('H')).resolves.toMatchObject({ status: 'NOT_FOUND' });
    await expect(server.getTransaction('H')).resolves.toMatchObject({ status: 'SUCCESS' });
  });

  it('sends again after a dropped connection; a duplicate means the first copy arrived', async () => {
    const { server, reply } = make(new Error('dropped'), { status: 'DUPLICATE' });
    await expect(send(server)).resolves.toBe('PENDING');
    expect(reply).toHaveBeenCalledTimes(2);
  });

  it('passes a first refusal on, without repeating it', async () => {
    const { server, reply } = make({ status: 'ERROR' });
    await expect(send(server)).resolves.toBe('ERROR');
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it('never calls it refused when an earlier copy may have run', async () => {
    const { server } = make(new Error('dropped'), { status: 'ERROR' });
    await expect(send(server)).resolves.toBe('dropped');
  });

  it('gives up after three tries', async () => {
    const { server, reply } = make(new Error('1'), new Error('2'), new Error('3'));
    await expect(send(server)).resolves.toBe('3');
    expect(reply).toHaveBeenCalledTimes(3);
  });

  it('leaves everything else to the real server', () => {
    expect((make().server as unknown as { other: () => string }).other()).toBe('inherited');
  });
});
