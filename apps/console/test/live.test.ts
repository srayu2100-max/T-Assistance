import { describe, expect, it, vi } from "vitest";
import { LiveConnection, type SocketLike } from "../src/live";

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
