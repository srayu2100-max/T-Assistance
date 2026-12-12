import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InputGate } from "../src/ops/input.js";
import type { InputEvent } from "@t-assistance/protocol";

let t = 0;
const sent: InputEvent[] = [];
const mk = (o: Partial<ConstructorParameters<typeof InputGate>[0]> = {}) => new InputGate({ send: (e) => (sent.push(e), true), now: () => t, ...o });
beforeEach(() => {
  vi.useFakeTimers();
  t = 0;
  sent.length = 0;
});
afterEach(() => vi.useRealTimers());

describe("InputGate", () => {
  it("coalesces mouse moves, keeps the last position and the order against other events", () => {
    const g = mk();
    expect(g.push({ kind: "mouse_move", x: 1, y: 1 })).toBe("queued");
    g.push({ kind: "mouse_move", x: 2, y: 2 });
    expect(g.push({ kind: "key", code: "KeyA", down: true })).toBe("sent");
    expect(sent).toEqual([{ kind: "mouse_move", x: 2, y: 2 }, { kind: "key", code: "KeyA", down: true }]);
    g.push({ kind: "mouse_move", x: 5, y: 5 });
    g.push({ kind: "mouse_move", x: 6, y: 6 });
    vi.advanceTimersByTime(20);
    expect(sent.at(-1)).toEqual({ kind: "mouse_move", x: 6, y: 6 });
    expect(g.stats.coalesced).toBeGreaterThan(0);
  });

  it("allows the burst, refills at the set rate and counts what it drops", () => {
    const g = mk({ eventsPerSecond: 10, burst: 5 });
    const v = Array.from({ length: 8 }, () => g.push({ kind: "key", code: "KeyA", down: true }));
    expect(v.filter((x) => x === "sent")).toHaveLength(5);
    expect(v.filter((x) => x === "rate_limited")).toHaveLength(3);
    t += 1000;
    expect(g.push({ kind: "key", code: "KeyA", down: false })).toBe("sent");
    expect(g.stats.rateLimited).toBe(3);
  });

  it("drops invalid events and refuses special keys", () => {
    const g = mk();
    expect(g.push({ kind: "key", code: "MetaLeft", down: true })).toBe("invalid");
    expect(g.push("not an object")).toBe("invalid");
    expect(g.push({ kind: "mouse_move", x: -1, y: 0 })).toBe("invalid");
    expect(g.push({ kind: "special", name: "ctrl_alt_del" })).toBe("invalid");
    expect(sent).toHaveLength(0);
  });

  it("releaseAll lifts held keys and buttons once, in a defined way", () => {
    const g = mk();
    g.push({ kind: "key", code: "ShiftLeft", down: true });
    g.push({ kind: "mouse_button", button: 0, down: true, x: 3, y: 4 });
    sent.length = 0;
    g.releaseAll();
    expect(sent).toEqual([
      { kind: "key", code: "ShiftLeft", down: false },
      { kind: "mouse_button", button: 0, down: false, x: 3, y: 4 },
    ]);
    sent.length = 0;
    g.releaseAll();
    expect(sent).toHaveLength(0);
  });

  it("dispose discards a pending move", () => {
    const g = mk();
    g.push({ kind: "mouse_move", x: 9, y: 9 });
    g.dispose();
    vi.advanceTimersByTime(50);
    expect(sent).toHaveLength(0);
  });
});
