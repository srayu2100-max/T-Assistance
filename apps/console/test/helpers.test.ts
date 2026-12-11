import { describe, expect, it } from "vitest";
import type { SystemInfo } from "@t-assistance/protocol";
import { agentCapabilities, capabilityLabel, missingCapabilities, selectableCapabilities, toolState } from "../src/lib/capabilities";
import { appendCapped, formatBytes, formatCode, formatDuration, isLive, pushHistory, secondsLeft, statusLabel } from "../src/lib/format";
import { progressPercent, safeDownloadName } from "../src/lib/files";
import { groupSysinfo } from "../src/lib/sysinfo";
import { signalUrlFor } from "../src/lib/ws";

describe("capabilities", () => {
  it("labels every capability", () => {
    for (const c of ["view", "chat", "sysinfo", "shell", "files_push", "files_pull"] as const) expect(capabilityLabel(c).length).toBeGreaterThan(2);
    expect(capabilityLabel("files_pull")).toBe("Request files");
  });
  it("offers only what the role ceiling allows, in a stable order", () => {
    expect(selectableCapabilities(["chat", "view"])).toEqual(["view", "chat"]);
    expect(selectableCapabilities([])).toEqual([]);
    expect(agentCapabilities(["view", "chat", "shell"])).toEqual(["chat", "shell"]);
  });
  it("explains why a tool is locked", () => {
    expect(toolState("shell", ["shell"], ["shell"], true)).toEqual({ enabled: true });
    const noConsent = toolState("shell", [], ["chat"], true);
    expect(noConsent.enabled).toBe(false);
    expect(!noConsent.enabled && noConsent.reason).toMatch(/not allowed/);
    const sas = toolState("shell", [], ["shell"], false);
    expect(!sas.enabled && sas.reason).toMatch(/security code/);
    const chat = toolState("chat", [], ["chat"], false);
    expect(!chat.enabled && chat.reason).toBe("Not available right now.");
  });
  it("lists capabilities still to ask for", () => {
    expect(missingCapabilities(["chat", "shell"], ["chat"])).toEqual(["shell"]);
  });
});

describe("format", () => {
  it("formats bytes", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1024)).toBe("1.00 KiB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.00 MiB");
    expect(formatBytes(150 * 1024 * 1024)).toBe("150 MiB");
    expect(formatBytes(-1)).toBe("-");
    expect(formatBytes(Number.NaN)).toBe("-");
  });
  it("formats durations and codes", () => {
    expect(formatDuration(1500)).toBe("2 s");
    expect(formatDuration(125_000)).toBe("2 min 5 s");
    expect(formatDuration(3_700_000)).toBe("1 h 1 min");
    expect(formatCode("123456789")).toBe("123 456 789");
    expect(formatCode("123-456-789")).toBe("123 456 789");
  });
  it("describes sessions", () => {
    expect(statusLabel("connected")).toBe("Connected");
    expect(isLive({ status: "waiting_for_endpoint" })).toBe(true);
    expect(isLive({ status: "ended" })).toBe(false);
    expect(secondsLeft("2026-01-01T00:10:00Z", Date.parse("2026-01-01T00:09:00Z"))).toBe(60);
    expect(secondsLeft("2026-01-01T00:10:00Z", Date.parse("2026-01-01T00:11:00Z"))).toBe(0);
  });
  it("caps output and history", () => {
    expect(appendCapped("abc", "def", 4)).toBe("cdef");
    expect(appendCapped("a", "b")).toBe("ab");
    expect(pushHistory(["a", "b"], "b")).toEqual(["b", "a"]);
    expect(pushHistory(["a"], "  ")).toEqual(["a"]);
    expect(pushHistory(Array.from({ length: 50 }, (_, i) => String(i)), "x")).toHaveLength(50);
  });
});

describe("files", () => {
  it("makes download names safe", () => {
    expect(safeDownloadName("../../etc/passwd")).toBe("__.._etc_passwd");
    expect(safeDownloadName("a" + String.fromCharCode(0x202e) + "txt.exe")).toBe("a_txt.exe");
    expect(safeDownloadName("..")).toBe("_");
    expect(safeDownloadName("   ")).toBe("download");
    expect(safeDownloadName("C:" + String.fromCharCode(92) + "x?.txt")).toBe("C__x_.txt");
    expect(safeDownloadName("a".repeat(500))).toHaveLength(150);
  });
  it("computes progress", () => {
    expect(progressPercent(0, 0)).toBe(0);
    expect(progressPercent(50, 200)).toBe(25);
    expect(progressPercent(300, 200)).toBe(100);
    expect(progressPercent(5, 0)).toBe(100);
  });
});

const info: SystemInfo = {
  collectedAt: "2026-01-01T00:00:00.000Z",
  os: { platform: "linux", release: "6.1", version: "#1", arch: "x64", name: "Debian 12", build: null },
  host: { hostname: "pc-1", manufacturer: null, model: "X1", serialNumber: null },
  cpu: { model: "CPU", logicalCores: 8, speedMHz: 0, loadAvg: [0.1, 0.2, 0.3] },
  memory: { totalBytes: 8 * 1024 ** 3, freeBytes: 1024 ** 3 },
  disks: [{ mount: "/", fsType: "ext4", totalBytes: 100 * 1024 ** 3, freeBytes: 40 * 1024 ** 3 }],
  network: [{ name: "eth0", mac: "aa:bb", addresses: [{ family: "IPv4", address: "10.0.0.5", cidr: "10.0.0.5/24", internal: false }, { family: "IPv4", address: "127.0.0.1", cidr: null, internal: true }] }],
  uptimeSeconds: 3600,
  currentUser: { username: "anna", homedir: "/home/anna" },
  loggedInUsers: null,
  agent: { version: "0.1.0", nodeVersion: "v22" },
  warnings: ["Signed-in users are not collected on this platform"],
};

describe("sysinfo grouping", () => {
  it("groups into labelled sections of plain strings", () => {
    const g = groupSysinfo(info);
    expect(g.map((s) => s.title)).toEqual(["Operating system", "Computer", "Processor and memory", "Disks", "Network", "Users", "Agent", "Could not collect"]);
    const os = g[0]!.rows;
    expect(os).toContainEqual(["Name", "Debian 12"]);
    expect(os).toContainEqual(["Build", "-"]);
    expect(g[2]!.rows).toContainEqual(["Memory total", "8.00 GiB"]);
    expect(g[2]!.rows).toContainEqual(["Speed", "-"]);
    expect(g[3]!.rows[0]).toEqual(["/", "40.0 GiB free of 100 GiB (ext4)"]);
    // loopback addresses are left out
    expect(g[4]!.rows.map((r) => r[1]).join(" ")).not.toContain("127.0.0.1");
    expect(g[5]!.rows).toContainEqual(["Signed in", "not available"]);
  });
  it("leaves out empty sections and keeps hostile text as inert strings", () => {
    const g = groupSysinfo({ ...info, disks: [], network: [], warnings: [], host: { ...info.host, hostname: "<img src=x onerror=alert(1)>" } });
    expect(g.map((s) => s.title)).not.toContain("Disks");
    expect(g.find((s) => s.title === "Computer")!.rows[0]![1]).toBe("<img src=x onerror=alert(1)>");
  });
});

describe("websocket url", () => {
  it("follows the page protocol", () => {
    expect(signalUrlFor({ protocol: "https:", host: "a.example.com" })).toBe("wss://a.example.com/signal");
    expect(signalUrlFor({ protocol: "http:", host: "localhost:5173" })).toBe("ws://localhost:5173/signal");
  });
});
