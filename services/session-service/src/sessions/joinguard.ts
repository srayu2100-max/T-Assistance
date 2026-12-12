import { LIMITS } from "@t-assistance/protocol";
import { FixedWindowLimiter, systemClock, type Clock } from "../ratelimit.js";

export type JoinPrecheck =
  | { blocked: false }
  | { blocked: true; retryAfterSeconds: number; scope: "ip" | "global"; firstForWindow: boolean };

/**
 * Brute-force protection for POST /sessions/join (design 6.2 item 13):
 * 10 failures per IP per 15 minutes, and 200 failures globally per minute,
 * after which every join is refused for 60 seconds.
 */
export class JoinGuard {
  private readonly perIp: FixedWindowLimiter;
  private readonly global: FixedWindowLimiter;
  private lockoutUntil = 0;
  private readonly reported = new Set<string>();

  constructor(private readonly now: Clock = systemClock) {
    this.perIp = new FixedWindowLimiter(LIMITS.joinFailuresPerIp, LIMITS.joinFailureWindowSeconds * 1000, now);
    this.global = new FixedWindowLimiter(LIMITS.joinFailuresGlobalPerMinute, 60_000, now, 4);
  }

  precheck(ip: string): JoinPrecheck {
    const t = this.now();
    if (t < this.lockoutUntil) {
      return { blocked: true, retryAfterSeconds: Math.ceil((this.lockoutUntil - t) / 1000), scope: "global", firstForWindow: false };
    }
    const c = this.perIp.check(ip);
    if (c.limited) {
      const key = `${ip}`;
      const first = !this.reported.has(key);
      this.reported.add(key);
      if (this.reported.size > LIMITS.maxMapEntries) this.reported.clear();
      return { blocked: true, retryAfterSeconds: Math.max(1, Math.ceil(c.retryAfterMs / 1000)), scope: "ip", firstForWindow: first };
    }
    this.reported.delete(ip);
    return { blocked: false };
  }

  /** Count a failed join. Returns the global failure count when this failure tripped the breaker. */
  recordFailure(ip: string): { tripped: boolean; failures: number } {
    this.perIp.record(ip);
    const failures = this.global.record("global");
    if (failures >= LIMITS.joinFailuresGlobalPerMinute && this.now() >= this.lockoutUntil) {
      this.lockoutUntil = this.now() + LIMITS.joinGlobalLockoutSeconds * 1000;
      this.global.reset("global");
      return { tripped: true, failures };
    }
    return { tripped: false, failures };
  }
}
