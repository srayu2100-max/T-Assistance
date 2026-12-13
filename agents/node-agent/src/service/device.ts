// The computer's own requests to the talio-tassist function (design D4, 3.5, 4.1): every call after enrolment carries X-TA-Asset, X-TA-Counter and
// X-TA-Proof = ECDSA(device key) over "tassist-device-v1\n" + action + "\n" + assetId + "\n" + ctr + "\n" + sha256(body). The counter only grows, also
// across restarts (a reserve is written ahead of use), because the server's window refuses a repeat.
import { createHash } from "node:crypto";
import {
  DEVICE_HEADERS,
  LIMITS,
  TaDeviceMailSchema,
  TaDeviceStateSchema,
  TaEnrolResponseSchema,
  TaDeviceSessionAcceptResponseSchema,
  bytesToBase64Url,
  deviceEnrolMessage,
  deviceProofMessage,
  type DEVICE_REFUSE_REASONS,
  type TaDeviceHeartbeat,
  type TaDeviceMail,
  type TaDeviceState,
  type TaEnrolRequest,
} from "@t-assistance/protocol";
import type { DeviceKey } from "./devkey.js";

type Fetch = typeof fetch;
const sha256Hex = (s: string): string => createHash("sha256").update(s).digest("hex");

export class DeviceRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "DeviceRequestError";
  }
}
/** The server no longer knows this computer's key (removed, disabled or a forged state): the service stops and forgets. */
export class DeviceRevokedError extends Error {
  constructor() {
    super("the support server no longer accepts this computer");
    this.name = "DeviceRevokedError";
  }
}

export interface DeviceClientOptions {
  serverUrl: string;
  assetId: string;
  key: DeviceKey;
  /** Counters up to and including this one may already have been used. */
  ctrReserved: number;
  persistCtr(reserved: number): void;
  fetch?: Fetch;
  timeoutMs?: number;
}

const RESERVE = 50;

export class DeviceClient {
  private ctr: number;
  private reserved: number;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly fetchFn: Fetch;

  constructor(private readonly o: DeviceClientOptions) {
    this.ctr = o.ctrReserved;
    this.reserved = o.ctrReserved;
    this.fetchFn = o.fetch ?? fetch;
  }

  private nextCtr(): number {
    const n = ++this.ctr;
    if (n > this.reserved) {
      this.reserved = n + RESERVE;
      this.o.persistCtr(this.reserved);
    }
    return n;
  }

  /** One call at a time, in order. A 401 is asked once more with a fresh counter; the second one means the computer was revoked. */
  call<T = unknown>(action: string, body: unknown, timeoutMs = this.o.timeoutMs ?? 20_000): Promise<T> {
    const run = this.queue.then(() => this.callOnce<T>(action, body, timeoutMs));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async callOnce<T>(action: string, body: unknown, timeoutMs: number): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const text = JSON.stringify(body);
      const ctr = this.nextCtr();
      const msg = deviceProofMessage(action, this.o.assetId, ctr, sha256Hex(text));
      const sig = await this.o.key.sign(new TextEncoder().encode(msg));
      let res: Response;
      try {
        res = await this.fetchFn(`${this.o.serverUrl}/${action}`, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
          body: text,
          headers: { "content-type": "application/json", [DEVICE_HEADERS.asset]: this.o.assetId, [DEVICE_HEADERS.counter]: String(ctr), [DEVICE_HEADERS.proof]: bytesToBase64Url(sig) },
        });
      } catch (e) {
        throw new DeviceRequestError(0, `could not reach the support server: ${(e as Error).message}`);
      }
      if (res.status === 401) {
        if (attempt >= 1) throw new DeviceRevokedError();
        continue;
      }
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.status < 200 || res.status > 299) {
        throw new DeviceRequestError(res.status, typeof json.message === "string" ? json.message : `status ${res.status}`, typeof json.retryAfterSeconds === "number" ? json.retryAfterSeconds : undefined);
      }
      return json as T;
    }
  }

  private parse<S extends { safeParse(v: unknown): { success: boolean; data?: unknown } }>(schema: S, v: unknown): NonNullable<ReturnType<S["safeParse"]>["data"]> {
    const p = schema.safeParse(v);
    if (!p.success) throw new DeviceRequestError(502, "the support server sent an answer this agent does not understand");
    return p.data as never;
  }

  async state(): Promise<TaDeviceState> {
    return this.parse(TaDeviceStateSchema, await this.call("device.state", {}));
  }
  async heartbeat(h: TaDeviceHeartbeat): Promise<TaDeviceState> {
    return this.parse(TaDeviceStateSchema, await this.call("device.heartbeat", h));
  }
  async poll(after: number): Promise<TaDeviceMail> {
    return this.parse(TaDeviceMailSchema, await this.call("device.poll", { after }));
  }
  async help(problem: string, user: string | null): Promise<{ itemId: string }> {
    const text = problem.trim().slice(0, LIMITS.helpRequestChars);
    return (await this.call<{ itemId: string }>("device.help", { problem: text, user })) as { itemId: string };
  }
  async sessionAccept(sessionId: string): Promise<{ sessionId: string; protocol: number; pollUrl: string; endpointToken: string }> {
    return this.parse(TaDeviceSessionAcceptResponseSchema, await this.call("device.session-accept", { sessionId }));
  }
  async sessionRefuse(sessionId: string, reason: (typeof DEVICE_REFUSE_REASONS)[number]): Promise<void> {
    await this.call("device.session-refuse", { sessionId, reason });
  }
}

/** The enrolment call (public, no device proof yet): the new key signs the tenant and the token's hash, so a leaked token cannot enrol somebody else's key. */
export async function enrolDevice(o: {
  serverUrl: string;
  tenant: string;
  token: string;
  key: DeviceKey;
  facts: TaEnrolRequest["facts"];
  fetch?: Fetch;
}): Promise<{ assetId: string }> {
  const jwk = await o.key.publicKey();
  const proof = bytesToBase64Url(await o.key.sign(new TextEncoder().encode(deviceEnrolMessage(o.tenant, sha256Hex(o.token)))));
  const body: TaEnrolRequest = { token: o.token, tenant: o.tenant, protocol: 3, deviceKey: jwk, proof, facts: o.facts };
  let res: Response;
  try {
    res = await (o.fetch ?? fetch)(`${o.serverUrl}/device.enrol`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000), headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch (e) {
    throw new DeviceRequestError(0, `could not reach the support server: ${(e as Error).message}`);
  }
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.status < 200 || res.status > 299) throw new DeviceRequestError(res.status, typeof json.message === "string" ? json.message : `status ${res.status}`, typeof json.retryAfterSeconds === "number" ? json.retryAfterSeconds : undefined);
  const p = TaEnrolResponseSchema.safeParse(json);
  if (!p.success) throw new DeviceRequestError(502, "the support server sent an answer this agent does not understand");
  return { assetId: p.data.assetId };
}
