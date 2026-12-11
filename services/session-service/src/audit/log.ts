import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import {
  LIMITS,
  sanitizeForLog,
  type AuditActor,
  type AuditDetailValue,
  type AuditEvent,
  type AuditRecord,
} from "@t-assistance/protocol";
import { canonicalJson } from "./canonical.js";

export const GENESIS_HASH = "0".repeat(64);

export interface AuditQuery {
  sessionId?: string;
  userId?: string;
  type?: string;
  from?: string;
  to?: string;
  limit?: number;
  afterSeq?: number;
}
export interface AuditPage {
  records: AuditRecord[];
  nextAfterSeq?: number;
}
export interface VerifyResult {
  ok: boolean;
  records: number;
  firstBadSeq?: number;
}

export interface AuditLog {
  /** Resolves only after the record is durable. Rejects if it could not be written. */
  append(event: AuditEvent): Promise<AuditRecord>;
  query(q: AuditQuery): Promise<AuditPage>;
  verify(): Promise<VerifyResult>;
}

export function hashEvent(prevHash: string, event: AuditEvent): string {
  return createHash("sha256")
    .update(prevHash + "\n" + canonicalJson(event))
    .digest("hex");
}

function cleanValue(v: AuditDetailValue): AuditDetailValue {
  if (typeof v === "string") return sanitizeForLog(v);
  if (Array.isArray(v)) return v.map((s) => sanitizeForLog(s));
  return v;
}

function cleanActor(a: AuditActor): AuditActor {
  switch (a.kind) {
    case "technician":
      return { ...a, userId: sanitizeForLog(a.userId), displayName: sanitizeForLog(a.displayName, LIMITS.displayNameChars) };
    case "endpoint":
      return { ...a, hostname: a.hostname === undefined ? undefined : sanitizeForLog(a.hostname) };
    case "auditor":
      return { ...a, userId: sanitizeForLog(a.userId) };
    case "anonymous":
      return { ...a, ip: sanitizeForLog(a.ip, 64) };
    default:
      return a;
  }
}

/** Every free-text field passes sanitizeForLog before it is stored (design 6.8 item 49). */
export function sanitizeEvent(event: AuditEvent): AuditEvent {
  const out: AuditEvent = {
    type: event.type,
    at: event.at,
    actor: cleanActor(event.actor),
    source: event.source,
  };
  if (event.sessionId !== undefined) out.sessionId = sanitizeForLog(event.sessionId);
  if (event.outcome !== undefined) out.outcome = event.outcome;
  if (event.detail) {
    out.detail = {};
    for (const [k, v] of Object.entries(event.detail)) out.detail[sanitizeForLog(k, 64)] = cleanValue(v);
  }
  return out;
}

export function matchesQuery(rec: AuditRecord, q: AuditQuery): boolean {
  const e = rec.event;
  if (q.afterSeq !== undefined && rec.seq <= q.afterSeq) return false;
  if (q.sessionId && e.sessionId !== q.sessionId) return false;
  if (q.type && e.type !== q.type) return false;
  if (q.from && e.at < q.from) return false;
  if (q.to && e.at > q.to) return false;
  if (q.userId) {
    const a = e.actor;
    const actorUser = a.kind === "technician" || a.kind === "auditor" ? a.userId : undefined;
    if (actorUser !== q.userId && e.detail?.userId !== q.userId) return false;
  }
  return true;
}

export function pageOf(records: AuditRecord[], q: AuditQuery): AuditPage {
  const limit = Math.min(Math.max(q.limit ?? 100, 1), LIMITS.maxAuditPageSize);
  const matching = records.filter((r) => matchesQuery(r, q));
  const page = matching.slice(0, limit);
  const last = page[page.length - 1];
  return matching.length > limit && last ? { records: page, nextAfterSeq: last.seq } : { records: page };
}

/** Verifies seq continuity, the prevHash chain and every hash. */
export function verifyRecords(records: Array<AuditRecord | undefined>): VerifyResult {
  let prev = GENESIS_HASH;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const seq = i + 1;
    if (
      !rec ||
      rec.seq !== seq ||
      rec.prevHash !== prev ||
      typeof rec.hash !== "string" ||
      rec.hash !== hashEvent(prev, rec.event)
    ) {
      return { ok: false, records: records.length, firstBadSeq: seq };
    }
    prev = rec.hash;
  }
  return { ok: true, records: records.length };
}

/** Parses a JSONL audit file; unparseable lines become `undefined` so verify reports their seq. */
export function parseAuditFile(text: string): Array<AuditRecord | undefined> {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.map((line) => {
    try {
      const v = JSON.parse(line) as AuditRecord;
      return v && typeof v === "object" ? v : undefined;
    } catch {
      return undefined;
    }
  });
}

export function verifyFile(path: string): VerifyResult {
  if (!existsSync(path)) return { ok: true, records: 0 };
  return verifyRecords(parseAuditFile(readFileSync(path, "utf8")));
}

/** In-memory log for tests: same chain, plus hooks to observe ordering and inject failures. */
export class MemoryAuditLog implements AuditLog {
  readonly records: AuditRecord[] = [];
  /** Monotonic counter value at which each record became durable. */
  readonly durableAt: number[] = [];
  static clock = 0;
  failNext = 0;
  /** Artificial delay for appends, to make ordering observable. */
  delayMs = 0;
  private queue: Promise<unknown> = Promise.resolve();

  append(event: AuditEvent): Promise<AuditRecord> {
    const run = async (): Promise<AuditRecord> => {
      if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
      if (this.failNext > 0) {
        this.failNext--;
        throw new Error("audit append failed (injected)");
      }
      const clean = sanitizeEvent(event);
      const prevHash = this.records.at(-1)?.hash ?? GENESIS_HASH;
      const rec: AuditRecord = { seq: this.records.length + 1, prevHash, hash: hashEvent(prevHash, clean), event: clean };
      this.records.push(rec);
      this.durableAt.push(++MemoryAuditLog.clock);
      return rec;
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p;
  }

  async query(q: AuditQuery): Promise<AuditPage> {
    return pageOf(this.records, q);
  }
  async verify(): Promise<VerifyResult> {
    return verifyRecords(this.records);
  }
  types(): string[] {
    return this.records.map((r) => r.event.type);
  }
}

export interface FileAuditLogOptions {
  /** Also write each record to stdout for log shipping. */
  echoToStdout?: boolean;
}

/**
 * Append-only JSONL audit log with a SHA-256 hash chain
 * (hash = sha256(prevHash + "\n" + canonicalJSON(event)), genesis prevHash = 64 zeros).
 * Appends are serialised through a promise queue and made durable with fdatasync.
 */
export class FileAuditLog implements AuditLog {
  private seq = 0;
  private lastHash = GENESIS_HASH;
  private queue: Promise<unknown> = Promise.resolve();
  private handle: FileHandle | undefined;
  private needsResync = false;

  constructor(
    private readonly path: string,
    private readonly options: FileAuditLogOptions = {},
  ) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.loadTail();
  }

  /** Continue the chain from the last record on disk; refuse to start on a corrupt tail. */
  private loadTail(): void {
    this.seq = 0;
    this.lastHash = GENESIS_HASH;
    if (!existsSync(this.path)) return;
    const recs = parseAuditFile(readFileSync(this.path, "utf8"));
    const last = recs[recs.length - 1];
    if (recs.length === 0) return;
    if (!last || typeof last.seq !== "number" || typeof last.hash !== "string") {
      throw new Error(`audit log ${this.path} has an unreadable last record; refusing to append`);
    }
    this.seq = last.seq;
    this.lastHash = last.hash;
  }

  append(event: AuditEvent): Promise<AuditRecord> {
    const p = this.queue.then(() => this.doAppend(event));
    this.queue = p.catch(() => undefined);
    return p;
  }

  private async doAppend(event: AuditEvent): Promise<AuditRecord> {
    try {
      if (this.needsResync) {
        await this.closeHandle();
        this.loadTail();
        this.needsResync = false;
      }
      if (!this.handle) this.handle = await open(this.path, "a", 0o600);
      const clean = sanitizeEvent(event);
      const rec: AuditRecord = {
        seq: this.seq + 1,
        prevHash: this.lastHash,
        hash: hashEvent(this.lastHash, clean),
        event: clean,
      };
      const line = JSON.stringify(rec) + "\n";
      await this.handle.write(line);
      await this.handle.datasync();
      this.seq = rec.seq;
      this.lastHash = rec.hash;
      if (this.options.echoToStdout) process.stdout.write(line);
      return rec;
    } catch (err) {
      this.needsResync = true;
      throw err;
    }
  }

  private async closeHandle(): Promise<void> {
    const h = this.handle;
    this.handle = undefined;
    try {
      await h?.close();
    } catch {
      /* ignore */
    }
  }

  private async readAll(): Promise<AuditRecord[]> {
    await this.queue;
    if (!existsSync(this.path)) return [];
    return parseAuditFile(readFileSync(this.path, "utf8")).filter((r): r is AuditRecord => r !== undefined);
  }

  async query(q: AuditQuery): Promise<AuditPage> {
    return pageOf(await this.readAll(), q);
  }

  async verify(): Promise<VerifyResult> {
    await this.queue;
    return verifyFile(this.path);
  }

  async close(): Promise<void> {
    await this.queue;
    await this.closeHandle();
  }
}

