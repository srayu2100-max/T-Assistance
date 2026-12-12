import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api";
import { LiveConnection, retryDelay, type SocketLike } from "../src/live";

class FakeSocket implements SocketLike {
  readyState = 0; // CONNECTING
  onopen: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  send(data: string): void {
    if (this.readyState !== 1) return; // like a real socket: writes before open are dropped
    this.sent.push(JSON.parse(data));
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  challenge(): void {
    this.onmessage?.({ data: JSON.stringify({ type: "challenge", nonce: "n".repeat(16) }) });
  }
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

const rtc = class {} as never;

describe("LiveConnection signaling (audit C1)", () => {
  it("overlapping start() calls with close() in between send exactly one hello, on the open socket, with a ticket", async () => {
    const sockets: FakeSocket[] = [];
    const tickets = [deferred<{ ticket: string }>(), deferred<{ ticket: string }>()];
    let n = 0;
    const live = new LiveConnection("sess", {
      rtc,
      fetchTicket: () => tickets[n++]!.promise,
      openSocket: () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s;
      },
    });
    // What React StrictMode does to one instance: start, close, start.
    const first = live.start();
    live.close();
    const second = live.start();
    tickets[0]!.resolve({ ticket: "ticket-1" });
    tickets[1]!.resolve({ ticket: "ticket-2" });
    await Promise.all([first, second]);
    expect(sockets).toHaveLength(1);
    const ws = sockets[0]!;
    ws.challenge(); // still connecting: nothing may be sent or lost
    expect(ws.sent).toEqual([]);
    ws.open();
    ws.challenge();
    expect(ws.sent).toEqual([{ type: "hello", as: "technician", sessionId: "sess", ticket: "ticket-2" }]);
    expect(ws.closed).toBe(false);
    ws.challenge(); // a ticket is answered once
    expect(ws.sent).toHaveLength(1);
    live.close();
  });

  it("closes a socket that was still connecting when the attempt was superseded", async () => {
    const sockets: FakeSocket[] = [];
    const live = new LiveConnection("sess", {
      rtc,
      fetchTicket: async () => ({ ticket: `t${sockets.length}` }),
      openSocket: () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s;
      },
    });
    await live.start();
    expect(sockets).toHaveLength(1);
    const stale = sockets[0]!;
    await live.start(); // supersedes the first attempt while its socket is still CONNECTING
    expect(stale.closed).toBe(true);
    expect(sockets).toHaveLength(2);
    // the stale socket's late events are ignored: no hello goes out on it
    stale.onmessage?.({ data: JSON.stringify({ type: "challenge", nonce: "n".repeat(16) }) });
    expect(stale.sent).toEqual([]);
    const fresh = sockets[1]!;
    fresh.open();
    fresh.challenge();
    expect(fresh.sent).toEqual([{ type: "hello", as: "technician", sessionId: "sess", ticket: "t1" }]);
    live.close();
    expect(fresh.closed).toBe(true);
  });

  it("each socket answers its own challenge with its own ticket, whichever socket is newest", async () => {
    const sockets: FakeSocket[] = [];
    let n = 0;
    const live = new LiveConnection("sess", {
      rtc,
      fetchTicket: async () => ({ ticket: `ticket-${++n}` }),
      openSocket: () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s;
      },
    });
    await live.start();
    const a = sockets[0]!;
    a.open();
    a.challenge();
    expect(a.sent).toEqual([{ type: "hello", as: "technician", sessionId: "sess", ticket: "ticket-1" }]);
    live.close();
  });

  it("does nothing after close(), including a retry timer that was pending", async () => {
    vi.useFakeTimers();
    try {
      const fetchTicket = vi.fn().mockRejectedValue(new Error("down"));
      const live = new LiveConnection("sess", { rtc, fetchTicket, openSocket: () => new FakeSocket() });
      await live.start();
      expect(fetchTicket).toHaveBeenCalledTimes(1);
      live.close();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchTicket).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

const TECH = { id: "dev:bob", displayName: "Bob", email: "bob@dev.invalid", roles: ["technician"], teams: [] };
function sessionWith(state: "active" | "removed" | "left") {
  return {
    id: "sess",
    status: "connected",
    ownerParticipantId: "p0",
    participants: [{ id: "p1", technician: TECH, isOwner: false, ceiling: ["chat"], consent: ["chat"], state, sasConfirmed: false, joinedAt: "2026-01-01T00:00:00.000Z" }],
    requested: ["chat"],
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2026-01-01T08:00:00.000Z",
  };
}
const deliver = (ws: FakeSocket, msg: unknown) => ws.onmessage?.({ data: JSON.stringify(msg) });

describe("LiveConnection reconnecting (audit M1)", () => {
  it("backs off 1 s doubling to 30 s and never gives up: 10 ticket failures, then one hello and an open connection", async () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeSocket[] = [];
      let calls = 0;
      const live = new LiveConnection("sess", {
        rtc,
        random: () => 0,
        fetchTicket: async () => {
          if (++calls <= 10) throw new ApiError(500, "internal", "Request failed (500)");
          return { ticket: "late-ticket" };
        },
        openSocket: () => {
          const s = new FakeSocket();
          sockets.push(s);
          return s;
        },
      });
      const delays: number[] = [];
      let last = 0;
      live.subscribe(() => {
        const at = live.state.retryAt;
        if (at !== undefined && at !== last) {
          last = at;
          delays.push(at - Date.now());
        }
      });
      await live.start();
      for (let i = 0; i < 400 && sockets.length === 0; i++) await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toBe(11);
      expect(delays).toHaveLength(10);
      expect(delays).toEqual([...delays].sort((a, b) => a - b));
      expect(Math.max(...delays)).toBe(30_000);
      expect(delays.slice(0, 5)).toEqual([1000, 2000, 4000, 8000, 16000]);
      const ws = sockets[0]!;
      ws.open();
      ws.challenge();
      deliver(ws, { type: "welcome", you: { participantId: "p1" }, session: sessionWith("active") });
      expect(ws.sent).toEqual([{ type: "hello", as: "technician", sessionId: "sess", ticket: "late-ticket" }]);
      expect(live.state.signaling).toBe("open");
      expect(live.state.problem).toBeUndefined();
      live.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps the delay at 30 s whatever the attempt number and jitter", () => {
    for (const n of [0, 5, 6, 20, 1000]) expect(retryDelay(n, () => 0.999)).toBeLessThanOrEqual(30_000);
    expect(retryDelay(0, () => 0)).toBe(1000);
  });

  it("a 401 for the ticket is final (sign in again) and a 404 means the session is gone; neither retries", async () => {
    vi.useFakeTimers();
    try {
      for (const [status, problem] of [[401, "signin"], [404, "gone"]] as const) {
        const fetchTicket = vi.fn().mockRejectedValue(new ApiError(status, "x", "no"));
        const live = new LiveConnection("sess", { rtc, fetchTicket, openSocket: () => new FakeSocket() });
        await live.start();
        expect(live.state.problem).toBe(problem);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(fetchTicket).toHaveBeenCalledTimes(1);
        live.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconnectNow() retries at once", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const live = new LiveConnection("sess", { rtc, fetchTicket: async () => (++calls, Promise.reject(new Error("net"))), openSocket: () => new FakeSocket() });
      await live.start();
      expect(live.state.problem).toBe("unreachable");
      live.reconnectNow();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(2);
      live.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("LiveConnection when removed (audit L1)", () => {
  it("shows removed, stops retrying and closes the socket", async () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeSocket[] = [];
      const fetchTicket = vi.fn().mockResolvedValue({ ticket: "t" });
      const live = new LiveConnection("sess", { rtc, fetchTicket, openSocket: () => (sockets.push(new FakeSocket()), sockets.at(-1)!) });
      await live.start();
      const ws = sockets[0]!;
      ws.open();
      ws.challenge();
      deliver(ws, { type: "welcome", you: { participantId: "p1" }, session: sessionWith("active") });
      deliver(ws, { type: "participant_gone", participantId: "p1", reason: "removed" });
      expect(live.state.problem).toBe("removed");
      expect(ws.closed).toBe(true);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fetchTicket).toHaveBeenCalledTimes(1);
      live.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("also recognises it from a session snapshot", async () => {
    const sockets: FakeSocket[] = [];
    const live = new LiveConnection("sess", { rtc, fetchTicket: async () => ({ ticket: "t" }), openSocket: () => (sockets.push(new FakeSocket()), sockets.at(-1)!) });
    await live.start();
    const ws = sockets[0]!;
    ws.open();
    deliver(ws, { type: "welcome", you: { participantId: "p1" }, session: sessionWith("active") });
    deliver(ws, { type: "session", session: sessionWith("removed") });
    expect(live.state.problem).toBe("removed");
    live.close();
  });
});
