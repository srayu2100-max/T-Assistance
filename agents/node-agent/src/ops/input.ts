import { LIMITS, normalizeInput, type InputEvent } from "@t-assistance/protocol";

/**
 * The agent's side of the `input` channel (design 3.2, checklist 31): schema check, rate limit, coalescing, and the
 * bookkeeping needed to release every key and button when control ends. Events are never logged, here or anywhere.
 */

export interface InputGateOptions {
  /** Forwards one validated event to the helper. Returns false when the helper cannot take it. */
  send(event: InputEvent): boolean;
  now?: () => number;
  /** Mouse moves are merged for this long (milliseconds) before they are forwarded; default 8. */
  coalesceMs?: number;
  eventsPerSecond?: number;
  burst?: number;
}

export type InputVerdict = "sent" | "queued" | "invalid" | "rate_limited" | "refused" | "helper";

export interface InputStats {
  received: number;
  forwarded: number;
  invalid: number;
  rateLimited: number;
  coalesced: number;
}

export class InputGate {
  private readonly now: () => number;
  private readonly coalesceMs: number;
  private readonly rate: number;
  private readonly burst: number;
  private tokens: number;
  private lastRefill: number;
  private pendingMove?: { kind: "mouse_move"; x: number; y: number };
  private timer?: NodeJS.Timeout;
  private readonly keys = new Set<string>();
  private readonly buttons = new Map<number, { x: number; y: number }>();
  private last = { x: 0, y: 0 };
  readonly stats: InputStats = { received: 0, forwarded: 0, invalid: 0, rateLimited: 0, coalesced: 0 };

  constructor(private readonly o: InputGateOptions) {
    this.now = o.now ?? (() => Date.now());
    this.coalesceMs = o.coalesceMs ?? 8;
    this.rate = o.eventsPerSecond ?? LIMITS.inputEventsPerSecond;
    this.burst = o.burst ?? LIMITS.inputBurst;
    this.tokens = this.burst;
    this.lastRefill = this.now();
  }

  private take(): boolean {
    const t = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((t - this.lastRefill) / 1000) * this.rate);
    this.lastRefill = t;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  /** One raw message from the `input` channel (text JSON). */
  push(raw: unknown): InputVerdict {
    this.stats.received++;
    if (!this.take()) {
      this.stats.rateLimited++;
      return "rate_limited";
    }
    const n = normalizeInput(raw);
    if (!n.ok) {
      this.stats.invalid++;
      return "invalid";
    }
    const ev = n.value;
    // Ctrl+Alt+Del is for an unattended computer with a SYSTEM service only (design D10); never attended.
    if (ev.kind === "special") return "refused";
    if (ev.kind === "mouse_move") {
      this.last = { x: ev.x, y: ev.y };
      if (this.pendingMove) this.stats.coalesced++;
      this.pendingMove = { kind: "mouse_move", x: ev.x, y: ev.y };
      this.timer ??= setTimeout(() => this.flush(), this.coalesceMs);
      this.timer.unref?.();
      return "queued";
    }
    // Anything else keeps the order: the latest move goes first.
    this.flush();
    if (ev.kind === "key") {
      if (ev.down) this.keys.add(ev.code);
      else this.keys.delete(ev.code);
    } else if (ev.kind === "mouse_button") {
      this.last = { x: ev.x, y: ev.y };
      if (ev.down) this.buttons.set(ev.button, { x: ev.x, y: ev.y });
      else this.buttons.delete(ev.button);
    }
    return this.forward(ev) ? "sent" : "helper";
  }

  private forward(ev: InputEvent): boolean {
    const ok = this.o.send(ev);
    if (ok) this.stats.forwarded++;
    return ok;
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const m = this.pendingMove;
    this.pendingMove = undefined;
    if (m) this.forward(m);
  }

  /** Control ended: lift every key and button that is still down, then forget everything. */
  releaseAll(): void {
    this.flush();
    for (const code of this.keys) this.forward({ kind: "key", code, down: false });
    for (const [button, pos] of this.buttons) this.forward({ kind: "mouse_button", button: button as 0 | 1 | 2, down: false, x: pos.x, y: pos.y });
    this.keys.clear();
    this.buttons.clear();
  }

  /** Stops timers; nothing more is forwarded afterwards. */
  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pendingMove = undefined;
    this.keys.clear();
    this.buttons.clear();
  }

  get held(): { keys: string[]; buttons: number[] } {
    return { keys: [...this.keys], buttons: [...this.buttons.keys()] };
  }
}
