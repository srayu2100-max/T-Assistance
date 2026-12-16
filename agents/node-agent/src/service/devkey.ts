// The device key (design D4): a P-256 key that never leaves this computer. In production it lives behind `ta-helper devkey` (Windows: DPAPI machine
// scope in a file only SYSTEM and Administrators can read; macOS: a 0600 root file under /Library/Application Support/T-Assistance/), so the Node
// process only ever sees the public half and asks the helper to sign. The in-memory key exists for tests and for nothing else.
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { webcrypto } from "node:crypto";
import { DeviceKeySchema, bytesToBase64Url } from "@t-assistance/protocol";
import { assertAbsoluteHelperPath, type SpawnFn } from "../helper.js";
import { childEnv } from "../ops/shell.js";

export type DeviceJwk = { kty: "EC"; crv: "P-256"; x: string; y: string };

export interface DeviceKey {
  /** Creates the key when there is none (idempotent) and returns its public half. */
  publicKey(): Promise<DeviceJwk>;
  /** ECDSA P-256 SHA-256 over `data`, IEEE P1363 (64 bytes). */
  sign(data: Uint8Array): Promise<Uint8Array>;
  /** Removes the key (the computer was removed on the server: a new enrolment makes a new key). */
  destroy(): Promise<void>;
  /** The key's folder and file are still private (Windows: owner and access list). Throws when they are not; makes nothing. Absent in tests. */
  check?(): Promise<void>;
}

export class DeviceKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeviceKeyError";
  }
}

const MAX_SIGN_BYTES = 4096;

/** `ta-helper devkey init | sign | delete`: one short process per call; the data goes in on stdin, one JSON line comes back. */
export class HelperDeviceKey implements DeviceKey {
  private cached?: DeviceJwk;
  constructor(
    private readonly helperPath: string,
    private readonly o: { spawn?: SpawnFn; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
  ) {
    assertAbsoluteHelperPath(helperPath);
  }

  private run(sub: "init" | "sign" | "delete" | "check", stdin?: Uint8Array): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const spawnFn = this.o.spawn ?? (nodeSpawn as SpawnFn);
      let child: ChildProcess;
      try {
        const opts: SpawnOptions = { stdio: ["pipe", "pipe", "ignore"], env: childEnv(this.o.env ?? process.env), windowsHide: true, shell: false };
        child = spawnFn(this.helperPath, ["devkey", sub], opts);
      } catch (e) {
        return reject(new DeviceKeyError(`could not start the helper: ${String(e)}`));
      }
      let out = "";
      let done = false;
      const finish = (f: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        f();
      };
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* gone */
        }
        finish(() => reject(new DeviceKeyError("the helper's key command timed out")));
      }, this.o.timeoutMs ?? 15_000);
      timer.unref();
      child.stdout?.on("data", (d: Buffer) => {
        if (out.length < 4096) out += d.toString("utf8");
      });
      child.stdin?.on("error", () => undefined);
      child.on("error", (e) => finish(() => reject(new DeviceKeyError(`the helper's key command failed: ${e.message}`))));
      child.on("close", (code) =>
        finish(() => {
          if (code !== 0) {
            let why = "";
            try {
              const v = JSON.parse(out.trim().split("\n").pop() ?? "") as { error?: unknown };
              if (typeof v.error === "string") why = `: ${v.error.replace(/[^\x20-\x7e]/g, " ").slice(0, 200)}`;
            } catch {
              /* no reason given */
            }
            return reject(new DeviceKeyError(`the helper's key command failed (exit ${code})${why}`));
          }
          try {
            const v = JSON.parse(out.trim().split("\n").pop() ?? "") as unknown;
            if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("not an object");
            resolve(v as Record<string, unknown>);
          } catch {
            reject(new DeviceKeyError("the helper's key command answered something unreadable"));
          }
        }),
      );
      try {
        if (stdin) child.stdin?.write(Buffer.from(stdin));
        child.stdin?.end();
      } catch {
        /* the close handler reports it */
      }
    });
  }

  async publicKey(): Promise<DeviceJwk> {
    if (this.cached) return this.cached;
    const r = await this.run("init");
    const k = DeviceKeySchema.safeParse(r.jwk);
    if (!k.success || k.data.kty !== "EC" || k.data.crv !== "P-256") throw new DeviceKeyError("the helper returned a key that is not an EC P-256 public key");
    this.cached = { kty: "EC", crv: "P-256", x: k.data.x!, y: k.data.y! };
    return this.cached;
  }

  async sign(data: Uint8Array): Promise<Uint8Array> {
    if (data.length === 0 || data.length > MAX_SIGN_BYTES) throw new DeviceKeyError("nothing to sign, or too much");
    const r = await this.run("sign", data);
    if (typeof r.sig !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(r.sig)) throw new DeviceKeyError("the helper returned a signature of the wrong shape");
    return new Uint8Array(Buffer.from(r.sig, "base64url"));
  }

  async check(): Promise<void> {
    await this.run("check");
  }

  async destroy(): Promise<void> {
    this.cached = undefined;
    await this.run("delete");
  }
}

/** A key held in this process: tests only. */
export class MemDeviceKey implements DeviceKey {
  private pair?: CryptoKeyPair;
  private jwk?: DeviceJwk;
  private async ensure(): Promise<CryptoKeyPair> {
    if (!this.pair) {
      this.pair = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair;
      const j = (await webcrypto.subtle.exportKey("jwk", this.pair.publicKey)) as { x: string; y: string };
      this.jwk = { kty: "EC", crv: "P-256", x: j.x, y: j.y };
    }
    return this.pair;
  }
  async publicKey(): Promise<DeviceJwk> {
    await this.ensure();
    return this.jwk!;
  }
  async sign(data: Uint8Array): Promise<Uint8Array> {
    const p = await this.ensure();
    return new Uint8Array(await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, p.privateKey, data));
  }
  async destroy(): Promise<void> {
    this.pair = undefined;
    this.jwk = undefined;
  }
  get exists(): boolean {
    return this.pair !== undefined;
  }
}

export const sigToBase64Url = (sig: Uint8Array): string => bytesToBase64Url(sig);
