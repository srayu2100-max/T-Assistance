import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { statfs, readdir } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import type { SystemInfo } from "@t-assistance/protocol";

const clip = (s: string, n = 200): string => (s.length > n ? s.slice(0, n) : s);

function run(file: string, args: string[], timeoutMs = 5000): Promise<string | undefined> {
  return new Promise((resolve) => {
    if (!existsSync(file)) return resolve(undefined);
    execFile(file, args, { encoding: "utf8", timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024 }, (err, stdout) =>
      resolve(err ? undefined : stdout),
    );
  });
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8").trim() || null;
  } catch {
    return null;
  }
}

interface Ctx {
  platform: NodeJS.Platform;
  systemRoot: string;
  warnings: string[];
}

async function osName(c: Ctx): Promise<{ name: string | null; build: string | null }> {
  if (c.platform === "linux") {
    const text = readText("/etc/os-release");
    const m = text ? /^PRETTY_NAME="?([^"\n]+)"?/m.exec(text) : null;
    return { name: m?.[1] ?? null, build: null };
  }
  if (c.platform === "darwin") {
    const name = (await run("/usr/bin/sw_vers", ["-productName"]))?.trim();
    const ver = (await run("/usr/bin/sw_vers", ["-productVersion"]))?.trim();
    const build = (await run("/usr/bin/sw_vers", ["-buildVersion"]))?.trim();
    return { name: name ? `${name} ${ver ?? ""}`.trim() : null, build: build ?? null };
  }
  if (c.platform === "win32") return { name: os.version(), build: os.release() };
  return { name: null, build: null };
}

async function hardware(c: Ctx): Promise<{ manufacturer: string | null; model: string | null; serialNumber: string | null }> {
  if (c.platform === "linux") {
    const base = "/sys/class/dmi/id/";
    const manufacturer = readText(base + "sys_vendor");
    const model = readText(base + "product_name");
    const serialNumber = readText(base + "product_serial"); // usually root-only: null for a normal user
    if (!manufacturer && !model) c.warnings.push("Hardware details are not available on this computer");
    return { manufacturer, model, serialNumber };
  }
  if (c.platform === "darwin") {
    const model = (await run("/usr/sbin/sysctl", ["-n", "hw.model"]))?.trim() ?? null;
    if (!model) c.warnings.push("Hardware model could not be read");
    return { manufacturer: "Apple", model, serialNumber: null };
  }
  if (c.platform === "win32") {
    const ps = join(c.systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const out = await run(ps, [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$s=Get-CimInstance Win32_ComputerSystem;$b=Get-CimInstance Win32_BIOS;($s.Manufacturer,$s.Model,$b.SerialNumber) -join '|'",
    ]);
    const parts = out?.trim().split("|");
    if (!parts || parts.length < 3) {
      c.warnings.push("Hardware details could not be read");
      return { manufacturer: null, model: null, serialNumber: null };
    }
    return { manufacturer: parts[0] || null, model: parts[1] || null, serialNumber: parts[2] || null };
  }
  return { manufacturer: null, model: null, serialNumber: null };
}

const REAL_FS = new Set(["ext2", "ext3", "ext4", "xfs", "btrfs", "zfs", "vfat", "exfat", "ntfs", "ntfs3", "fuseblk", "f2fs", "jfs", "reiserfs", "overlay", "apfs", "hfs"]);

async function disks(c: Ctx): Promise<SystemInfo["disks"]> {
  const candidates: Array<{ mount: string; fsType: string | null }> = [];
  if (c.platform === "linux") {
    const text = readText("/proc/mounts") ?? "";
    for (const line of text.split("\n")) {
      const [, mount, type] = line.split(" ");
      if (mount && type && REAL_FS.has(type) && !mount.startsWith("/snap/")) {
        candidates.push({ mount: mount.replace(/\\040/g, " "), fsType: type });
      }
    }
    if (candidates.length === 0) candidates.push({ mount: "/", fsType: null });
  } else if (c.platform === "darwin") {
    candidates.push({ mount: "/", fsType: null });
    try {
      for (const v of await readdir("/Volumes")) candidates.push({ mount: join("/Volumes", v), fsType: null });
    } catch {
      /* none */
    }
  } else if (c.platform === "win32") {
    for (let code = 65; code <= 90; code++) candidates.push({ mount: `${String.fromCharCode(code)}:\\`, fsType: null });
  } else {
    candidates.push({ mount: "/", fsType: null });
  }
  const out: SystemInfo["disks"] = [];
  const seen = new Set<string>();
  for (const cand of candidates) {
    if (out.length >= 32 || seen.has(cand.mount)) continue;
    seen.add(cand.mount);
    try {
      const s = await statfs(cand.mount);
      const totalBytes = Math.floor(Number(s.blocks) * Number(s.bsize));
      const freeBytes = Math.floor(Number(s.bavail) * Number(s.bsize));
      if (totalBytes > 0) out.push({ mount: clip(cand.mount, 500), fsType: cand.fsType, totalBytes, freeBytes });
    } catch {
      /* not mounted / no access */
    }
  }
  if (out.length === 0) c.warnings.push("No disk information could be read");
  return out;
}

function network(): SystemInfo["network"] {
  const out: SystemInfo["network"] = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (!list || out.length >= 32) continue;
    const mac = list.find((a) => a.mac && a.mac !== "00:00:00:00:00:00")?.mac ?? null;
    out.push({
      name: clip(name),
      mac,
      addresses: list.slice(0, 16).map((a) => ({
        family: a.family === "IPv6" ? ("IPv6" as const) : ("IPv4" as const),
        address: clip(a.address),
        cidr: a.cidr ? clip(a.cidr) : null,
        internal: a.internal,
      })),
    });
  }
  return out;
}

async function loggedIn(c: Ctx): Promise<string[] | null> {
  if (c.platform === "linux" || c.platform === "darwin") {
    const out = (await run("/usr/bin/who", [])) ?? (await run("/bin/who", []));
    if (out === undefined) {
      c.warnings.push("Signed-in users could not be listed");
      return null;
    }
    const names = new Set(out.split("\n").map((l) => l.split(/\s+/)[0] ?? "").filter(Boolean));
    return [...names].slice(0, 100).map((n) => clip(n));
  }
  c.warnings.push("Signed-in users are not collected on this platform");
  return null;
}

export interface SysinfoOptions {
  agentVersion: string;
  platform?: NodeJS.Platform;
  systemRoot?: string;
}

/** Collect system information with Node built-ins and a few fixed system tools. No stack traces leave this function. */
export async function collectSystemInfo(opts: SysinfoOptions): Promise<SystemInfo> {
  const c: Ctx = { platform: opts.platform ?? process.platform, systemRoot: opts.systemRoot ?? process.env.SystemRoot ?? "C:\\Windows", warnings: [] };
  const cpus = os.cpus();
  const load = os.loadavg();
  let user = { username: "unknown", homedir: os.homedir() };
  try {
    const u = os.userInfo();
    user = { username: u.username, homedir: u.homedir };
  } catch {
    c.warnings.push("Current user could not be determined");
  }
  const [name, hw, ds, who] = await Promise.all([osName(c), hardware(c), disks(c), loggedIn(c)]);
  return {
    collectedAt: new Date().toISOString(),
    os: {
      platform: os.platform(),
      release: clip(os.release()),
      version: clip(os.version(), 500),
      arch: os.arch(),
      name: name.name ? clip(name.name, 500) : null,
      build: name.build ? clip(name.build) : null,
    },
    host: {
      hostname: clip(os.hostname()),
      manufacturer: hw.manufacturer ? clip(hw.manufacturer) : null,
      model: hw.model ? clip(hw.model) : null,
      serialNumber: hw.serialNumber ? clip(hw.serialNumber) : null,
    },
    cpu: {
      model: clip(cpus[0]?.model ?? "unknown", 500),
      logicalCores: cpus.length || os.availableParallelism(),
      speedMHz: Math.max(0, Math.round(cpus[0]?.speed ?? 0)),
      loadAvg: c.platform === "win32" ? null : [load[0] ?? 0, load[1] ?? 0, load[2] ?? 0],
    },
    memory: { totalBytes: Math.floor(os.totalmem()), freeBytes: Math.floor(os.freemem()) },
    disks: ds,
    network: network(),
    uptimeSeconds: os.uptime(),
    currentUser: { username: clip(user.username), homedir: clip(user.homedir, 4096) },
    loggedInUsers: who,
    agent: { version: clip(opts.agentVersion, 64), nodeVersion: clip(process.version, 64) },
    warnings: c.warnings.slice(0, 50).map((w) => clip(w, 500)),
  };
}
