import { describe, expect, it } from "vitest";
import { FixedWindowLimiter, TokenBucketLimiter } from "../src/ratelimit.js";

describe("FixedWindowLimiter", () => {
  it("limits after N records within the window and recovers after it", () => {
    let t = 0;
    const l = new FixedWindowLimiter(3, 1000, () => t);
    expect(l.check("a").limited).toBe(false);
    l.record("a");
    l.record("a");
    expect(l.check("a").limited).toBe(false);
    l.record("a");
    const c = l.check("a");
    expect(c.limited).toBe(true);
    expect(c.retryAfterMs).toBe(1000);
    t = 400;
    expect(l.check("a").retryAfterMs).toBe(600);
    expect(l.check("b").limited).toBe(false);
    t = 1000;
    expect(l.check("a").limited).toBe(false);
  });
  it("is bounded and fails closed for new keys when full", () => {
    const l = new FixedWindowLimiter(1, 1000, () => 0, 2);
    l.record("a");
    l.record("b");
    expect(l.check("c").limited).toBe(true);
    expect(l.size).toBe(2);
  });
  it("sweeps expired entries", () => {
    let t = 0;
    const l = new FixedWindowLimiter(1, 10, () => t);
    l.record("a");
    t = 20;
    l.sweep();
    expect(l.size).toBe(0);
  });
});

describe("TokenBucketLimiter", () => {
  it("allows a burst, then refills at the rate", () => {
    let t = 0;
    const l = new TokenBucketLimiter(10, 3, () => t);
    expect([l.take("k"), l.take("k"), l.take("k"), l.take("k")]).toEqual([true, true, true, false]);
    t = 100; // one token
    expect(l.take("k")).toBe(true);
    expect(l.take("k")).toBe(false);
    t = 10_000;
    expect([l.take("k"), l.take("k"), l.take("k"), l.take("k")]).toEqual([true, true, true, false]);
  });
  it("keys are independent and the table is bounded", () => {
    const l = new TokenBucketLimiter(1, 1, () => 0, 2);
    expect(l.take("a")).toBe(true);
    expect(l.take("b")).toBe(true);
    expect(l.take("c")).toBe(false);
    expect(l.take("a")).toBe(false);
  });
});
