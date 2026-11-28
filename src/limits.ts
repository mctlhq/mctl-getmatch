// Fixed-window rate limits, in memory (one replica).

export class RateLimiter {
  private hits = new Map<string, { start: number; count: number }>();
  private readonly limit: number;
  private readonly windowMs: number;
  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }
  /** Counts a hit; returns false when the key is over its limit. */
  take(key: string, now = Date.now()): boolean {
    const h = this.hits.get(key);
    if (!h || now - h.start >= this.windowMs) {
      if (this.hits.size > 20_000) this.sweep(now);
      this.hits.set(key, { start: now, count: 1 });
      return true;
    }
    if (h.count >= this.limit) return false;
    h.count += 1;
    return true;
  }
  private sweep(now: number): void {
    for (const [k, h] of this.hits) if (now - h.start >= this.windowMs) this.hits.delete(k);
  }
}
