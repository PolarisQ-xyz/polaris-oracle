/**
 * In-memory sliding window: at most `max` hits per key in any `windowMs`.
 * Memory is bounded by `maxKeys` × `max` timestamps: past `maxKeys` the
 * least recently active key is dropped. Resets on restart, which is fine
 * for a single always-on machine.
 */
export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly maxKeys = 10_000,
  ) {}

  /** True (and records the hit) if `key` is under the limit. */
  tryConsume(key: string): boolean {
    if (this.isExhausted(key)) return false;
    const recent = this.recent(key);
    recent.push(Date.now());
    // Re-inserting moves the key to the end, so the map stays ordered by last hit.
    this.hits.delete(key);
    this.hits.set(key, recent);
    if (this.hits.size > this.maxKeys) this.hits.delete(this.hits.keys().next().value!);
    return true;
  }

  isExhausted(key: string): boolean {
    return this.recent(key).length >= this.max;
  }

  get size(): number {
    return this.hits.size;
  }

  private recent(key: string): number[] {
    const now = Date.now();
    return (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
  }
}
