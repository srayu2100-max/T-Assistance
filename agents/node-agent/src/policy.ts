import { SAS_GATED, type Capability, type ErrorCode } from "@t-assistance/protocol";

/** What an agent can do at all. `view` and `control` (protocol 3) need the helper; see AgentSession.checkHelper. */
export const AGENT_CAPABILITIES: readonly Capability[] = ["chat", "sysinfo", "shell", "files_push", "files_pull", "view", "control"];

/** An unattended (service mode) session may also be given `elevated`: running as administrator (SYSTEM or root). Attended agents never offer it (design D4). */
export const UNATTENDED_CAPABILITIES: readonly Capability[] = [...AGENT_CAPABILITIES, "elevated"];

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
  /** Capabilities this agent cannot provide right now (for example `shell` on Windows without a working helper), by reason. */
  private readonly unavailableBy = new Map<string, Set<Capability>>();

  constructor(
    private readonly requireSas = true,
    /** What this agent can ever be given; service mode passes UNATTENDED_CAPABILITIES. */
    private readonly capabilities: readonly Capability[] = AGENT_CAPABILITIES,
  ) {}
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

  /** Replaces what one reason (`jobcheck`, `screen`, ...) makes unavailable; reasons do not undo each other. */
  setUnavailable(caps: readonly Capability[], reason = "jobcheck"): void {
    this.unavailableBy.set(reason, new Set(caps));
  }
  isUnavailable(cap: Capability): boolean {
    for (const s of this.unavailableBy.values()) if (s.has(cap)) return true;
    return false;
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
    s.consent = new Set(caps.filter((c) => this.capabilities.includes(c)));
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
    // `control` is useless without `view`, so it goes with it.
    const all = caps.includes("view") ? [...caps, "control" as const] : caps;
    for (const c of all) if (s.consent.delete(c)) removed.push(c);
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

  mayPerform(pid: string, cap: Capability): PolicyResult {
    if (cap === "control") {
      // Control is only ever effective together with view (design D10).
      const v = this.mayPerform(pid, "view");
      if (!v.ok) return v;
    }
    if (!this.signalingConnected) {
      return { ok: false, code: "not_authorized_by_server", message: "Not connected to the support server" };
    }
    if (this.isUnavailable(cap)) {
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
    return this.capabilities.filter((c) => this.mayPerformIgnoringConnection(pid, c));
  }

  private mayPerformIgnoringConnection(pid: string, cap: Capability): boolean {
    const was = this.signalingConnected;
    this.signalingConnected = true;
    const r = this.mayPerform(pid, cap);
    this.signalingConnected = was;
    return r.ok;
  }
}
