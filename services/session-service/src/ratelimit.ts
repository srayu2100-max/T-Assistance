import { LIMITS } from "@t-assistance/protocol";

export type Clock = () => number;
export const systemClock: Clock = () => Date.now();

/**
 * Fixed-window counter keyed by string. Used for failure counting (join codes):
 * `record(key)` adds one, `check(key)` says whether the key is over the limit.
 * Bounded: when the table is full and nothing can be swept, new keys are
 * reported as limited (fail closed).
 */
export class FixedWindowLimiter {
  private readonly entries = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: Clock = systemClock,
    private readonly maxEntries: number = LIMITS.maxMapEntries,
  ) {}

  private live(key: string): { count: number; resetAt: number } | undefined {
    const e = this.entries.get(key);
    if (e && e.resetAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return e;
  }

  /** Over the limit right now? */
  check(key: string): { limited: boolean; retryAfterMs: number } {
    const e = this.live(key);
    if (!e) {
      if (this.entries.size >= this.maxEntries) {
        this.sweep();
        if (this.entries.size >= this.maxEntries) return { limited: true, retryAfterMs: this.windowMs };
      }
      return { limited: false, retryAfterMs: 0 };
    }
    return e.count >= this.limit
      ? { limited: true, retryAfterMs: Math.max(0, e.resetAt - this.now()) }
      : { limited: false, retryAfterMs: 0 };
  }

  /** Count one event; returns the new count. */
  record(key: string): number {
    let e = this.live(key);
    if (!e) {
      if (this.entries.size >= this.maxEntries) this.sweep();
      if (this.entries.size >= this.maxEntries) return this.limit;
      e = { count: 0, resetAt: this.now() + this.windowMs };
      this.entries.set(key, e);
    }
    e.count++;
    return e.count;
  }

  /** Take one unit if allowed (check + record). */
  take(key: string): boolean {
    if (this.check(key).limited) return false;
    this.record(key);
    return true;
  }

  reset(key: string): void {
    this.entries.delete(key);
  }

  sweep(): void {
    const t = this.now();
    for (const [k, e] of this.entries) if (e.resetAt <= t) this.entries.delete(k);
  }

  get size(): number {
    return this.entries.size;
  }
}

/** Token bucket keyed by string: refills `ratePerSec` tokens per second up to `burst`. */
export class TokenBucketLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly ratePerSec: number,
    private readonly burst: number,
    private readonly now: Clock = systemClock,
    private readonly maxEntries: number = LIMITS.maxMapEntries,
  ) {}

  take(key: string, n = 1): boolean {
    const t = this.now();
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxEntries) {
        this.sweep();
        if (this.buckets.size >= this.maxEntries) return false;
      }
      b = { tokens: this.burst, at: t };
      this.buckets.set(key, b);
    } else {
      b.tokens = Math.min(this.burst, b.tokens + ((t - b.at) / 1000) * this.ratePerSec);
      b.at = t;
    }
    if (b.tokens < n) return false;
    b.tokens -= n;
    return true;
  }

  delete(key: string): void {
    this.buckets.delete(key);
  }

  /** Drop buckets that have refilled completely. */
  sweep(): void {
    const t = this.now();
    for (const [k, b] of this.buckets) {
      if (b.tokens + ((t - b.at) / 1000) * this.ratePerSec >= this.burst) this.buckets.delete(k);
    }
  }

  get size(): number {
    return this.buckets.size;
  }
}
