import { SlidingWindowLimiter } from './sliding-window-limiter';

describe('SlidingWindowLimiter', () => {
  it('limits per key and lets hits back in as the window moves', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      const l = new SlidingWindowLimiter(2, 100);
      expect([l.tryConsume('a'), l.tryConsume('a'), l.tryConsume('a')]).toEqual([true, true, false]);
      expect(l.tryConsume('b')).toBe(true);
      now.mockReturnValue(1100);
      expect(l.tryConsume('a')).toBe(true);
    } finally {
      now.mockRestore();
    }
  });

  it('keeps a bounded number of keys, dropping the least recently active', () => {
    const l = new SlidingWindowLimiter(1, 60_000, 3);
    for (const k of ['a', 'b', 'c', 'd']) l.tryConsume(k);
    expect(l.size).toBe(3);
    expect(l.isExhausted('a')).toBe(false);
    expect(l.isExhausted('d')).toBe(true);
    for (let i = 0; i < 1000; i++) l.tryConsume(`flood${i}`);
    expect(l.size).toBe(3);
  });
});
