import type { Technician } from "@t-assistance/protocol";
import { describe, expect, it } from "vitest";
import { TokenStore, hashToken } from "../src/auth/tokens.js";

const user: Technician = { id: "dev:alice", displayName: "Alice", teams: [], roles: ["technician"] };
const jwk = { kty: "EC", crv: "P-256", x: "x", y: "y" };

function internals(s: TokenStore) {
  const a = s as unknown as Record<string, Map<string, unknown>>;
  return [a.consoleTokens!, a.tickets!, a.endpointTokens!];
}

describe("TokenStore", () => {
  it("issues 32-byte base64url tokens and verifies them", () => {
    const s = new TokenStore();
    const { token } = s.issueConsoleToken(user)!;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s.verifyConsoleToken(token)?.user.id).toBe("dev:alice");
    expect(s.verifyConsoleToken(token + "x")).toBeUndefined();
  });

  it("stores only hashes, never the token", () => {
    const s = new TokenStore();
    const c = s.issueConsoleToken(user)!.token;
    const t = s.issueWsTicket("u", "s1")!.ticket;
    const e = s.issueEndpointToken("s1", jwk, 1000)!.token;
    for (const map of internals(s)) {
      for (const [k, v] of map) {
        for (const raw of [c, t, e]) {
          expect(k).not.toBe(raw);
          expect(JSON.stringify(v)).not.toContain(raw);
        }
        expect(k).toMatch(/^[0-9a-f]{64}$/);
      }
    }
    expect([...internals(s)[0]!.keys()]).toContain(hashToken(c));
  });

  it("expires console tokens: absolute and idle", () => {
    let t = 0;
    const s = new TokenStore({ now: () => t, absoluteMs: 1000, idleMs: 300 });
    const a = s.issueConsoleToken(user)!.token;
    t = 200;
    expect(s.verifyConsoleToken(a)).toBeDefined();
    t = 400; // idle since 200 -> 200 < 300 ok
    expect(s.verifyConsoleToken(a)).toBeDefined();
    t = 800; // idle 400 > 300
    expect(s.verifyConsoleToken(a)).toBeUndefined();
    const b = s.issueConsoleToken(user)!.token;
    for (t = 900; t < 1800; t += 200) expect(s.verifyConsoleToken(b)).toBeDefined();
    t = 2000; // absolute
    expect(s.verifyConsoleToken(b)).toBeUndefined();
  });

  it("revokes console tokens", () => {
    const s = new TokenStore();
    const { token } = s.issueConsoleToken(user)!;
    expect(s.revokeConsoleToken(token)).toBe(true);
    expect(s.verifyConsoleToken(token)).toBeUndefined();
  });

  it("tickets are single use, expire, and bound to the session", () => {
    let t = 0;
    const s = new TokenStore({ now: () => t, ticketMs: 30_000 });
    const a = s.issueWsTicket("u1", "s1")!.ticket;
    expect(s.consumeWsTicket(a, "s1")).toEqual({ userId: "u1" });
    expect(s.consumeWsTicket(a, "s1")).toBeUndefined();
    const b = s.issueWsTicket("u1", "s1")!.ticket;
    expect(s.consumeWsTicket(b, "other")).toBeUndefined();
    expect(s.consumeWsTicket(b, "s1")).toBeUndefined(); // burned by the failed attempt
    const c = s.issueWsTicket("u1", "s1")!.ticket;
    t = 30_001;
    expect(s.consumeWsTicket(c, "s1")).toBeUndefined();
  });

  it("endpoint tokens are bound to the session, expire, and are revoked with the session", () => {
    let t = 0;
    const s = new TokenStore({ now: () => t });
    const { token } = s.issueEndpointToken("s1", jwk, 5000)!;
    expect(s.verifyEndpointToken(token, "s1")?.deviceKey).toEqual(jwk);
    expect(s.verifyEndpointToken(token, "s2")).toBeUndefined();
    expect(s.lookupEndpointToken(token)?.sessionId).toBe("s1");
    s.revokeSession("s1");
    expect(s.verifyEndpointToken(token, "s1")).toBeUndefined();
    const again = s.issueEndpointToken("s1", jwk, 5000)!.token;
    t = 6000;
    expect(s.verifyEndpointToken(again, "s1")).toBeUndefined();
  });

  it("sweeps expired entries and bounds its size", () => {
    let t = 0;
    const s = new TokenStore({ now: () => t, maxEntries: 2, ticketMs: 10 });
    s.issueWsTicket("u", "s")!;
    s.issueWsTicket("u", "s")!;
    expect(s.issueWsTicket("u", "s")).toBeUndefined();
    t = 100;
    expect(s.issueWsTicket("u", "s")).toBeDefined(); // sweep made room
    s.sweep();
    expect(s.sizes.tickets).toBe(1);
  });
});
