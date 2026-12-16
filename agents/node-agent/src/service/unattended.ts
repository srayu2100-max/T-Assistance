// The unattended rules of design 5.4, as pure functions (no I/O, so every row of the table is a unit test). The agent applies
//   effective policy = server policy ∩ local cap
// where the local cap is read from agent.config.json only. A compromised server can therefore never widen what this computer allows.
import { LIMITS, type Capability, type DevicePolicy } from "@t-assistance/protocol";
import type { UnattendedConfig } from "../config.js";
import { AGENT_CAPABILITIES } from "../policy.js";

export type RefuseReason = "policy_denied" | "nobody_present" | "outside_hours" | "declined_by_employee" | "local_cap";

export interface PresenceReading {
  /** present = someone is signed in at the console, it is unlocked, and there was input in the last 10 minutes. */
  state: "present" | "nobody" | "unknown";
  /** The signed-in user's name, when there is one. */
  user: string | null;
  locked: boolean;
  idleS: number | null;
}

/** The presence rule (design D4). `consoleUser` false = nobody at the console. */
export function isPresent(r: { consoleUser: boolean; locked: boolean; idleS: number | null }, idleMinutes: number = LIMITS.presenceIdleMinutes): boolean {
  return r.consoleUser && !r.locked && r.idleS !== null && r.idleS < idleMinutes * 60;
}

export const NOBODY: PresenceReading = { state: "nobody", user: null, locked: false, idleS: null };

export interface EffectivePolicy {
  whenPresent: "ask" | "notify";
  whenNobody: "senior" | "nobody";
  /** server caps ∩ local cap */
  caps: Capability[];
  hours: DevicePolicy["hours"];
  maxMinutes: number;
  requireReason: boolean;
  /** What the server alone allows, to tell a local refusal (`local_cap`) from a server one. */
  serverCaps: Capability[];
  localAllowsNobody: boolean;
}

/** No server policy yet (a computer that is not approved, or has not heard) allows nothing at all. */
export function effectivePolicy(server: DevicePolicy | null, local: Pick<UnattendedConfig, "maxCaps" | "allowWhenNobody">): EffectivePolicy {
  if (!server) return { whenPresent: "ask", whenNobody: "nobody", caps: [], hours: [], maxMinutes: 5, requireReason: true, serverCaps: [], localAllowsNobody: local.allowWhenNobody };
  return {
    whenPresent: server.whenPresent,
    whenNobody: local.allowWhenNobody ? server.whenNobody : "nobody",
    caps: server.caps.filter((c) => local.maxCaps.includes(c)),
    hours: server.hours,
    maxMinutes: server.maxMinutes,
    requireReason: server.requireReason,
    serverCaps: [...server.caps],
    localAllowsNobody: local.allowWhenNobody,
  };
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** Is `now` inside the weekly window? null = always; an empty list = never. Same rule as the server's `withinHours`. */
export function withinHours(hours: DevicePolicy["hours"], now: number, timeZone?: string): boolean {
  if (hours === null) return true;
  let day = -1, hhmm = "";
  try {
    const parts = new Intl.DateTimeFormat("en-GB", { ...(timeZone ? { timeZone } : {}), weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    day = DAYS.indexOf(get("weekday"));
    hhmm = get("hour") + ":" + get("minute");
  } catch {
    return false;
  }
  return hours.some((h) => h.day === day && hhmm >= h.from && hhmm <= h.to);
}

export type JumpDecision =
  | { accept: false; reason: RefuseReason }
  | {
      accept: true;
      /** ask: the person is asked (60 s, then refused); notify: banner and toast, the person can end it; nobody: nobody is there. */
      mode: "ask" | "notify" | "nobody";
      granted: Capability[];
      /** Under ask the typed security code is required on top of the device key. */
      typedCode: boolean;
      maxMinutes: number;
    };

export interface JumpInput {
  policy: EffectivePolicy;
  presence: PresenceReading["state"];
  /** `participant.technician.roles` from the jump message. */
  technicianRoles: readonly string[];
  requested: readonly Capability[];
  now: number;
  timeZone?: string;
}

/** Design 5.4, row by row. Nothing here ever widens: the grant is `requested ∩ effective caps`, and a refusal is final (no downgrade from ask to notify). */
export function decideJump(i: JumpInput): JumpDecision {
  const p = i.policy;
  if (!withinHours(p.hours, i.now, i.timeZone)) return { accept: false, reason: "outside_hours" };
  // Unknown presence is treated as "someone is there": the stricter side.
  const present = i.presence !== "nobody";
  // Unknown (someone is signed in but how long they have been idle cannot be told) gets the ask/notify rule AND the senior rule: the stricter of the two worlds.
  if (i.presence === "unknown" && !i.technicianRoles.includes("senior_technician")) return { accept: false, reason: "policy_denied" };
  if (!present) {
    if (p.whenNobody === "nobody") return { accept: false, reason: p.localAllowsNobody ? "nobody_present" : "local_cap" };
    if (!i.technicianRoles.includes("senior_technician")) return { accept: false, reason: "policy_denied" };
  }
  const granted = i.requested.filter((c, n, a) => a.indexOf(c) === n && p.caps.includes(c));
  if (granted.length === 0) return { accept: false, reason: i.requested.some((c) => p.serverCaps.includes(c)) ? "local_cap" : "policy_denied" };
  const mode = present ? p.whenPresent : "nobody";
  return { accept: true, mode, granted, typedCode: mode === "ask", maxMinutes: p.maxMinutes };
}

/**
 * A Jump that carries `queueItemId` is the answer to "Get help": the server made an ATTENDED session (talio queues.accept). The person who pressed the button is
 * at the computer and is always asked (consent dialog, then the typed security code); the group's unattended policy, its hours and `elevated` do not apply. What is
 * offered is still `requested ∩ the attended capabilities ∩ the local cap`, and with nobody signed in there is nobody to ask.
 */
export function decideHelp(i: { localCaps: readonly Capability[]; signedIn: boolean; requested: readonly Capability[]; maxMinutes: number }): JumpDecision {
  if (!i.signedIn) return { accept: false, reason: "nobody_present" };
  const granted = i.requested.filter((c, n, a) => a.indexOf(c) === n && (AGENT_CAPABILITIES as readonly Capability[]).includes(c) && i.localCaps.includes(c));
  if (granted.length === 0) return { accept: false, reason: "local_cap" };
  return { accept: true, mode: "ask", granted, typedCode: true, maxMinutes: i.maxMinutes };
}
