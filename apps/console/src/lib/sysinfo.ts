import type { SystemInfo } from "@t-assistance/protocol";
import { formatBytes, formatDuration } from "./format.js";

export interface InfoSection {
  title: string;
  rows: Array<[label: string, value: string]>;
}

const v = (x: string | null | undefined): string => (x === null || x === undefined || x === "" ? "-" : x);

/** Grouped, display-ready rows. Values are plain strings; React renders them as text. */
export function groupSysinfo(info: SystemInfo): InfoSection[] {
  const sections: InfoSection[] = [
    {
      title: "Operating system",
      rows: [
        ["Name", v(info.os.name ?? `${info.os.platform} ${info.os.release}`)],
        ["Platform", info.os.platform],
        ["Release", info.os.release],
        ["Version", info.os.version],
        ["Build", v(info.os.build)],
        ["Architecture", info.os.arch],
        ["Uptime", formatDuration(info.uptimeSeconds * 1000)],
      ],
    },
    {
      title: "Computer",
      rows: [
        ["Host name", info.host.hostname],
        ["Manufacturer", v(info.host.manufacturer)],
        ["Model", v(info.host.model)],
        ["Serial number", v(info.host.serialNumber)],
      ],
    },
    {
      title: "Processor and memory",
      rows: [
        ["CPU", info.cpu.model],
        ["Logical cores", String(info.cpu.logicalCores)],
        ["Speed", info.cpu.speedMHz > 0 ? `${info.cpu.speedMHz} MHz` : "-"],
        ["Load average", info.cpu.loadAvg ? info.cpu.loadAvg.map((x) => x.toFixed(2)).join(" / ") : "-"],
        ["Memory total", formatBytes(info.memory.totalBytes)],
        ["Memory free", formatBytes(info.memory.freeBytes)],
      ],
    },
    {
      title: "Disks",
      rows: info.disks.map((d): [string, string] => [d.mount, `${formatBytes(d.freeBytes)} free of ${formatBytes(d.totalBytes)}${d.fsType ? ` (${d.fsType})` : ""}`]),
    },
    {
      title: "Network",
      rows: info.network.flatMap((n): Array<[string, string]> => [
        [n.name, n.mac ?? "-"],
        ...n.addresses.filter((a) => !a.internal).map((a): [string, string] => ["", `${a.family} ${a.address}${a.cidr ? ` (${a.cidr})` : ""}`]),
      ]),
    },
    {
      title: "Users",
      rows: [
        ["Current user", info.currentUser.username],
        ["Home folder", info.currentUser.homedir],
        ["Signed in", info.loggedInUsers ? (info.loggedInUsers.length ? info.loggedInUsers.join(", ") : "-") : "not available"],
      ],
    },
    { title: "Agent", rows: [["Version", info.agent.version], ["Node.js", info.agent.nodeVersion], ["Collected", info.collectedAt]] },
  ];
  if (info.warnings.length > 0) sections.push({ title: "Could not collect", rows: info.warnings.map((w): [string, string] => ["", w]) });
  return sections.filter((s) => s.rows.length > 0);
}
