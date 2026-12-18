// What the computer reports about itself at enrolment and in its heartbeat. All of it is self-reported and only ever shown to administrators; a failure to
// read one item is a null, never an error. Commands are fixed absolute paths with fixed arguments (nothing comes from the server).
import { execFile } from "node:child_process";
import { arch, hostname, networkInterfaces, release, type } from "node:os";
import { win32 } from "node:path";
import type { TaEnrolRequest } from "@t-assistance/protocol";

type Run = (file: string, args: string[]) => Promise<string>;
const defaultRun: Run = (file, args) =>
  new Promise((resolve) => execFile(file, args, { timeout: 8000, windowsHide: true, maxBuffer: 64 * 1024 }, (err, out) => resolve(err ? "" : String(out))));

/** `IOPlatformSerialNumber` from `ioreg -rd1 -c IOPlatformExpertDevice`. */
export function parseMacSerial(ioreg: string): string | null {
  const m = /"IOPlatformSerialNumber"\s*=\s*"([^"\n]{1,64})"/.exec(ioreg);
  return m ? m[1]! : null;
}
/** `MDM enrollment: Yes` from `profiles status -type enrollment`. */
export function parseMacMdm(profiles: string): boolean | null {
  const m = /MDM enrollment:\s*(Yes|No)/i.exec(profiles);
  return m ? m[1]!.toLowerCase() === "yes" : null;
}
/** The two lines `PartOfDomain` and `SerialNumber` that the Windows script below prints as `domain=True` / `serial=XYZ`. */
export function parseWinFacts(out: string): { domainJoined: boolean | null; serial: string | null; mdm: boolean | null } {
  const get = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(out)?.[1]?.trim();
  const d = get("domain"), s = get("serial"), m = get("mdm");
  return { domainJoined: d === "True" ? true : d === "False" ? false : null, serial: s && s !== "To Be Filled By O.E.M." ? s.slice(0, 64) : null, mdm: m === "True" ? true : m === "False" ? false : null };
}

export interface Facts {
  hostname: string;
  platform: "windows" | "macos";
  os: string;
  osBuild: string;
  serial: string | null;
  domainJoined: boolean | null;
  mdmManaged: boolean | null;
}

export async function collectFacts(o: { platform?: NodeJS.Platform; run?: Run; env?: NodeJS.ProcessEnv } = {}): Promise<Facts> {
  const platform = o.platform ?? process.platform;
  const run = o.run ?? defaultRun;
  if (platform === "darwin") {
    const [ver, ioreg, prof] = await Promise.all([run("/usr/bin/sw_vers", ["-productVersion"]), run("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]), run("/usr/bin/profiles", ["status", "-type", "enrollment"])]);
    return { hostname: hostname(), platform: "macos", os: `macOS ${ver.trim() || release()}`, osBuild: `${release()} ${arch()}`, serial: parseMacSerial(ioreg), domainJoined: null, mdmManaged: parseMacMdm(prof) };
  }
  const root = o.env?.SystemRoot ?? process.env.SystemRoot ?? "C:\\Windows";
  const script =
    "$c=Get-CimInstance Win32_ComputerSystem;$b=Get-CimInstance Win32_BIOS;" +
    "Write-Output ('domain='+$c.PartOfDomain);Write-Output ('serial='+$b.SerialNumber);" +
    "Write-Output ('mdm='+[bool](Test-Path 'HKLM:\\SOFTWARE\\Microsoft\\Enrollments\\*\\DMClient'))";
  const out = await run(win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script]);
  const w = parseWinFacts(out);
  return { hostname: hostname(), platform: "windows", os: `${type()} ${release()}`, osBuild: release(), serial: w.serial, domainJoined: w.domainJoined, mdmManaged: w.mdm };
}

export function localIps(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) if (!a.internal && (a.family === "IPv4" || a.family === "IPv6") && !a.address.startsWith("fe80")) out.push(a.address.slice(0, 64));
  return out.slice(0, 8);
}

export const enrolFacts = (f: Facts, agentVersion: string): TaEnrolRequest["facts"] => ({
  hostname: f.hostname.slice(0, 200), platform: f.platform, os: f.os.slice(0, 200), osBuild: f.osBuild.slice(0, 200), serial: f.serial, domainJoined: f.domainJoined, mdmManaged: f.mdmManaged, agentVersion,
});
