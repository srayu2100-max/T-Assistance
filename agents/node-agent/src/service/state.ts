// Where the service keeps its data, and what it remembers between runs. The file holds no secret (the private key lives behind `ta-helper devkey`);
// it is still written 0600 and atomically, because a half-written state would make the computer forget who it is.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
import { DevicePolicySchema, type DevicePolicy } from "@t-assistance/protocol";

export function serviceDataDir(platform: NodeJS.Platform = process.platform, env: Record<string, string | undefined> = process.env): string {
  if (platform === "win32") return win32.join(env.ProgramData ?? "C:\\ProgramData", "T-Assistance");
  if (platform === "darwin") return "/Library/Application Support/T-Assistance";
  return join(env.TASSIST_DATA_DIR ?? "/var/lib", "t-assistance");
}

/** `%ProgramData%\T-Assistance\logs` or `/Library/Logs/T-Assistance`, readable by administrators only (design 8). */
export function serviceLogDir(platform: NodeJS.Platform = process.platform, env: Record<string, string | undefined> = process.env): string {
  if (platform === "win32") return win32.join(serviceDataDir(platform, env), "logs");
  if (platform === "darwin") return "/Library/Logs/T-Assistance";
  return join(serviceDataDir(platform, env), "logs");
}

export interface DeviceState {
  v: 1;
  assetId: string;
  thumbprint: string;
  serverUrl: string;
  tenant: string;
  /** Counters up to here may have been used; the next run starts above it (the server's window only needs them to grow). */
  ctrReserved: number;
  /** The mailbox cursor: the last `device.poll` answer's `next`. */
  after: number;
  state: "pending" | "active";
  doorbell: string | null;
  connection: "always" | "standby";
  /** The last server policy seen (it is cut down by the local cap every time it is used). */
  policy: DevicePolicy | null;
  enrolledAt: string;
  /** Epoch ms of the first answer 401 in the current unbroken run of 401s; absent while the server accepts this computer (review M1). */
  unauthorizedSince?: number;
  /** Monotonic time (ms) spent in the current run of 401s, summed over rounds and restarts. The 30-day rule counts this, never the wall clock (review R4). */
  unauthorizedMs?: number;
}

export class StateStore {
  constructor(readonly file: string) {}

  load(): DeviceState | null {
    if (!existsSync(this.file)) return null;
    try {
      const v = JSON.parse(readFileSync(this.file, "utf8")) as Partial<DeviceState>;
      if (v.v !== 1 || typeof v.assetId !== "string" || typeof v.thumbprint !== "string" || typeof v.serverUrl !== "string" || typeof v.tenant !== "string") return null;
      if (!Number.isSafeInteger(v.ctrReserved) || !Number.isSafeInteger(v.after) || (v.state !== "pending" && v.state !== "active")) return null;
      const policy = v.policy ? DevicePolicySchema.safeParse(v.policy) : undefined;
      return {
        v: 1, assetId: v.assetId, thumbprint: v.thumbprint, serverUrl: v.serverUrl, tenant: v.tenant, ctrReserved: v.ctrReserved!, after: v.after!, state: v.state,
        doorbell: typeof v.doorbell === "string" ? v.doorbell : null, connection: v.connection === "standby" ? "standby" : "always", policy: policy?.success ? policy.data : null,
        enrolledAt: typeof v.enrolledAt === "string" ? v.enrolledAt : "",
        ...(Number.isSafeInteger(v.unauthorizedSince) && v.unauthorizedSince! > 0 ? { unauthorizedSince: v.unauthorizedSince! } : {}),
        ...(Number.isSafeInteger(v.unauthorizedMs) && v.unauthorizedMs! >= 0 ? { unauthorizedMs: v.unauthorizedMs! } : {}),
      };
    } catch {
      return null;
    }
  }

  save(s: DeviceState): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      /* Windows: the folder's ACL (SYSTEM and Administrators) is what protects it */
    }
    renameSync(tmp, this.file);
  }

  clear(): void {
    rmSync(this.file, { force: true });
    rmSync(`${this.file}.tmp`, { force: true });
  }
}
