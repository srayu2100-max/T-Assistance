import type { Session, SessionStatus } from "@t-assistance/protocol";

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "-";
  if (n < 1024) return `${n} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 2 : v < 100 ? 1 : 0)} ${units[i]}`;
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${s % 60} s`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** "123456789" -> "123 456 789" */
export function formatCode(code: string): string {
  const digits = code.replace(/\D/g, "");
  return digits.replace(/(\d{3})(?=\d)/g, "$1 ");
}

export function formatTime(iso: string | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "-" : d.toLocaleString();
}

const STATUS_TEXT: Record<SessionStatus, string> = {
  waiting_for_endpoint: "Waiting for the employee to enter the code",
  waiting_for_consent: "Waiting for the employee to approve",
  connected: "Connected",
  ended: "Ended",
  declined: "Declined by the employee",
  expired: "Expired",
};
export function statusLabel(s: SessionStatus): string {
  return STATUS_TEXT[s] ?? s;
}

export function isLive(s: Pick<Session, "status">): boolean {
  return s.status === "waiting_for_endpoint" || s.status === "waiting_for_consent" || s.status === "connected";
}

export function secondsLeft(iso: string, now: number): number {
  return Math.max(0, Math.round((Date.parse(iso) - now) / 1000));
}

/** Keep the newest text within `cap` characters (shell output must not grow without bound in the browser). */
export function appendCapped(prev: string, add: string, cap = 1024 * 1024): string {
  const next = prev + add;
  return next.length <= cap ? next : next.slice(next.length - cap);
}

/** Most recent first, no duplicates, bounded. */
export function pushHistory(history: readonly string[], command: string, max = 50): string[] {
  const c = command.trim();
  if (!c) return [...history];
  return [c, ...history.filter((h) => h !== c)].slice(0, max);
}
