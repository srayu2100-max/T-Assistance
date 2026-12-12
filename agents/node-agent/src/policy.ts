import { SAS_GATED, type Capability, type ErrorCode } from "@t-assistance/protocol";

/** What an agent can do at all (screen view is the web endpoint's job). */
export const AGENT_CAPABILITIES: readonly Capability[] = ["chat", "sysinfo", "shell", "files_push", "files_pull"];

export interface ParticipantPolicyState {
  /** The employee's local decision. The only thing consent is ever derived from. */
  consent: Set<Capability>;
  /** Server-sent ceiling (from session snapshots). */
  ceiling: Set<Capability>;
  sasConfirmed: boolean;
  askEachCommand: boolean;
  active: boolean;
}

export type PolicyResult = { ok: true } | { ok: false; code: ErrorCode; message: string };

/**
 * Local enforcement (design 6.4 item 22). An operation may run only if ALL hold:
 *  - the signaling socket is connected,
 *  - the employee's local consent for that participant includes the capability,
 *  - the server-sent ceiling includes it,
 *  - the SAS is confirmed (for gated capabilities, when requireSas).
 * Server-claimed consent is never trusted. Pure: no I/O.
 */
export class AgentPolicy {
  private readonly state = new Map<string, ParticipantPolicyState>();
  signalingConnected = false;
  /** Capabilities this agent cannot provide right now (for example `shell` on Windows without a working helper). */
  private readonly unavailable = new Set<Capability>();

  constructor(private readonly requireSas = true) {}
  get sasRequired(): boolean {
    return this.requireSas;
  }

  private get(pid: string): ParticipantPolicyState {
    let s = this.state.get(pid);
    if (!s) {
      s = { consent: new Set(), ceiling: new Set(), sasConfirmed: false, askEachCommand: false, active: false };
      this.state.set(pid, s);
    }
    return s;
  }

  setUnavailable(caps: readonly Capability[]): void {
    this.unavailable.clear();
    for (const c of caps) this.unavailable.add(c);
  }
  isUnavailable(cap: Capability): boolean {
    return this.unavailable.has(cap);
  }

  has(pid: string): boolean {
    return this.state.has(pid);
  }
  participants(): string[] {
    return [...this.state.keys()];
  }

  /** The employee approved (or changed) this participant's capabilities. */
  setConsent(pid: string, caps: readonly Capability[], askEachCommand = false): void {
    const s = this.get(pid);
    s.consent = new Set(caps.filter((c) => AGENT_CAPABILITIES.includes(c)));
    s.askEachCommand = askEachCommand;
    s.active = caps.length > 0;
  }

  setCeiling(pid: string, caps: readonly Capability[]): void {
    this.get(pid).ceiling = new Set(caps);
  }

  setSas(pid: string, confirmed: boolean): void {
    this.get(pid).sasConfirmed = confirmed;
  }

  /** Local-first revocation. Returns what was actually removed. */
  revoke(pid: string, caps: readonly Capability[]): Capability[] {
    const s = this.state.get(pid);
    if (!s) return [];
    const removed: Capability[] = [];
    for (const c of caps) if (s.consent.delete(c)) removed.push(c);
    return removed;
  }

  remove(pid: string): void {
    this.state.delete(pid);
  }

  consentOf(pid: string): Capability[] {
    return [...(this.state.get(pid)?.consent ?? [])];
  }
  askEach(pid: string): boolean {
    return this.state.get(pid)?.askEachCommand ?? false;
  }
  sasOf(pid: string): boolean {
    return this.state.get(pid)?.sasConfirmed ?? false;
  }

  mayPerform(pid: string, cap: Exclude<Capability, "view">): PolicyResult {
    if (!this.signalingConnected) {
      return { ok: false, code: "not_authorized_by_server", message: "Not connected to the support server" };
    }
    if (this.unavailable.has(cap)) {
      return { ok: false, code: "helper_unavailable", message: `${cap} is not available on this computer right now` };
    }
    const s = this.state.get(pid);
    if (!s || !s.active || !s.consent.has(cap)) {
      return { ok: false, code: "not_granted", message: `The employee has not allowed ${cap} for this technician` };
    }
    if (!s.ceiling.has(cap)) {
      return { ok: false, code: "not_authorized_by_server", message: `The server does not allow ${cap} for this technician` };
    }
    if (this.requireSas && SAS_GATED.includes(cap) && !s.sasConfirmed) {
      return { ok: false, code: "sas_required", message: "The security code has not been confirmed yet" };
    }
    return { ok: true };
  }

  /** What the technician may currently do (for `caps` / `hello` events and the banner). */
  effective(pid: string): Capability[] {
    return AGENT_CAPABILITIES.filter((c) => this.mayPerformIgnoringConnection(pid, c as Exclude<Capability, "view">));
  }

  private mayPerformIgnoringConnection(pid: string, cap: Exclude<Capability, "view">): boolean {
    const was = this.signalingConnected;
    this.signalingConnected = true;
    const r = this.mayPerform(pid, cap);
    this.signalingConnected = was;
    return r.ok;
  }
}
