import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { ApiError, ErrorCode } from "@t-assistance/protocol";

export interface Logger {
  info(msg: string, extra?: Record<string, unknown>): void;
  warn(msg: string, extra?: Record<string, unknown>): void;
  error(msg: string, extra?: Record<string, unknown>): void;
}

export const consoleLogger: Logger = {
  info: (m, e) => console.log(JSON.stringify({ level: "info", msg: m, ...e })),
  warn: (m, e) => console.warn(JSON.stringify({ level: "warn", msg: m, ...e })),
  error: (m, e) => console.error(JSON.stringify({ level: "error", msg: m, ...e })),
};
export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

/** Thrown by handlers to produce an ApiError response. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

export function sendError(res: Response, status: number, code: ErrorCode, message: string, retryAfterSeconds?: number): void {
  const body: ApiError = { error: code, message, ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) };
  if (retryAfterSeconds !== undefined) res.setHeader("Retry-After", String(retryAfterSeconds));
  res.status(status).json(body);
}

/** Async handler wrapper: rejections become ApiError responses. */
export function wrap(fn: (req: Request, res: Response, next: NextFunction) => Promise<void> | void): RequestHandler {
  return (req, res, next) => {
    Promise.resolve()
      .then(() => fn(req, res, next))
      .catch(next);
  };
}

/** Tag a middleware so the route-guard test can see which routes are protected. */
export function tagGuard<T extends RequestHandler>(fn: T, guard: string): T {
  (fn as unknown as { __guard: string }).__guard = guard;
  return fn;
}
export function guardOf(fn: unknown): string | undefined {
  return (fn as { __guard?: string } | undefined)?.__guard;
}

export function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1" || addr.startsWith("127.");
}

export function clientIp(req: Request): string {
  return req.ip ?? req.socket.remoteAddress ?? "unknown";
}
