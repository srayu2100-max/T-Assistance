// The employee-facing side of a service-mode session. It implements the same EmployeeUi the terminal does, but the dialogs are the helper's windows (consent
// and security code) and the "consent" is the computer's own policy (design 5.4): `ask` shows the dialog and waits 60 s, `notify` shows the banner first and
// never asks, `nobody` has nobody to ask. Nothing here widens a grant: what is offered is always the requested list ∩ the effective caps.
import { LIMITS, sanitizeForDisplay, type Capability, type VerifiedTechnician } from "@t-assistance/protocol";
import type { HelperMessage } from "../helper.js";
import type { LocalLog } from "../locallog.js";
import type { ScreenService, StandingBanner } from "../ops/screen.js";
import type { BannerState, EmployeeUi, ParticipantDecision, ParticipantPrompt, UiNotice, UserCommand } from "../ui/types.js";

export interface SessionContext {
  mode: "ask" | "notify" | "nobody";
  /** server policy ∩ local cap: no grant ever goes beyond it. */
  caps: Capability[];
  reason: string | null;
  company: string | null;
  /** A "Get help" session: the person asked for it, the unattended rules do not apply. */
  attended?: boolean;
}

export interface ServiceUiOptions {
  log: LocalLog;
  /** How long the person has to answer the consent dialog. Tests use less. */
  askTimeoutMs?: number;
  sasTimeoutMs?: number;
  /** Is someone signed in at the console (locked or idle too)? Decides whether a banner is owed: the banner never depends on activity (review M2). */
  signedIn: () => boolean;
}

const SUMMARY: Array<[Capability, string]> = [
  ["control", "using your mouse and keyboard"],
  ["view", "seeing your screen"],
  ["shell", "running commands"],
  ["files_pull", "getting files"],
  ["files_push", "sending files"],
  ["sysinfo", "reading system information"],
  ["elevated", "working as administrator"],
];

export class ServiceUi implements EmployeeUi {
  private screen?: ScreenService;
  private handler?: (c: UserCommand) => void;
  private fileAsks = 0;
  ctx: SessionContext = { mode: "nobody", caps: [], reason: null, company: null };

  constructor(private readonly o: ServiceUiOptions) {}

  attachScreen(s: ScreenService): void {
    this.screen = s;
  }

  showStart(): void {}
  askCode(): Promise<string> {
    return Promise.reject(new Error("a service has no join code"));
  }
  close(): void {}
  onCommand(h: (c: UserCommand) => void): void {
    this.handler = h;
  }
  /** Not used by a service (nobody types commands into it), kept so the interface is whole. */
  emit(c: UserCommand): void {
    this.handler?.(c);
  }

  notify(n: UiNotice): void {
    try {
      this.o.log.append({ type: "notice", detail: { kind: n.kind, text: String((n as { text?: unknown }).text ?? "").slice(0, 200) } });
    } catch {
      /* a full or missing log folder must not take a session down */
    }
  }

  /**
   * Under `ask` the person agreed to the set of capabilities, but a file leaving the computer is asked about by name (review L3): the first question of a pull
   * (the path as requested, no size yet) is answered by the second one, which shows the real path and size. `notify` and `nobody` have no one to ask: the
   * policy is the consent.
   */
  async approveFile(req: { participantName: string; path: string; size?: number }): Promise<boolean> {
    if (this.ctx.mode !== "ask" || req.size === undefined) return true;
    const timeoutMs = this.o.askTimeoutMs ?? LIMITS.unattendedAskTimeoutS * 1000;
    const id = `f${++this.fileAsks}-${Date.now().toString(36)}`;
    const r = await this.dialog(
      { t: "file.ask", id, technician: sanitizeForDisplay(req.participantName, 80), path: sanitizeForDisplay(req.path, 1000), size: req.size, timeoutS: Math.ceil(timeoutMs / 1000) },
      (m) => m.t === "file.result" && m.id === id,
      timeoutMs + 2000,
    );
    return r !== null && r.t === "file.result" && r.allowed === true;
  }
  approveCommand(): Promise<boolean> {
    return Promise.resolve(true);
  }

  private standingFor(names: string[], effective: Capability[]): StandingBanner {
    const what = SUMMARY.filter(([c]) => effective.includes(c)).map(([, t]) => t);
    const lines = [`IT Support is connected${names.length ? `: ${names.join(", ")}` : ""}.`];
    if (this.ctx.mode === "notify") lines.push("Connected without asking, by company policy for this computer.");
    if (what.length) lines.push(`Right now they can do: ${what.join(", ")}.`);
    return { lines: lines.map((l) => sanitizeForDisplay(l, 200)), buttons: [{ name: "end", label: "End session" }, { name: "chat", label: "Chat with IT" }] };
  }

  /** The agent calls this whenever who is connected, or what they may do, changes. */
  showBanner(state: BannerState): void {
    const s = this.screen;
    if (!s) return;
    if (state.technicians.length === 0) {
      void s.setStandingBanner(null);
      return;
    }
    // Someone is signed in (even with the screen locked, or idle for hours): the banner is owed. Nobody is: there is nobody to tell, and the screen stays unavailable until a banner is confirmed anyway.
    if (!this.o.signedIn() && !s.hasStandingBanner) return;
    const names = state.technicians.map((t) => t.name);
    const effective = [...new Set(state.technicians.flatMap((t) => t.effective))];
    void s.setStandingBanner(this.standingFor(names, effective));
  }

  private async dialog(msg: { t: string; [k: string]: unknown }, match: (m: HelperMessage) => boolean, timeoutMs: number): Promise<HelperMessage | null> {
    if (!this.screen) return null;
    const r = await this.screen.helperRequest(msg, match, timeoutMs);
    return typeof r === "string" ? null : r;
  }

  async askParticipant(p: ParticipantPrompt): Promise<ParticipantDecision> {
    const allowed = p.requested.filter((c) => this.ctx.caps.includes(c));
    const declined = (refusal: ParticipantDecision["refusal"]): ParticipantDecision => ({ granted: null, askEachCommand: false, ...(refusal ? { refusal } : {}) });
    if (allowed.length === 0) return declined(this.ctx.caps.length ? "policy_denied" : "local_cap");
    const signedIn = this.o.signedIn();
    // Nobody is at the computer and the policy let a senior technician in: someone invited later must be senior too (the agent checks again, design 5.4).
    if (this.ctx.mode === "nobody" && !this.ctx.attended && !(p.roles ?? []).includes("senior_technician")) return declined("policy_denied");
    // The service moves `ctx.mode` with the presence, so `ask` also applies to someone who signed in during a session that began with nobody there.
    if (this.ctx.mode === "ask") {
      const timeoutMs = this.o.askTimeoutMs ?? LIMITS.unattendedAskTimeoutS * 1000;
      const tech = p.technician;
      const r = await this.dialog(
        {
          t: "consent.ask",
          technician: techForDialog(tech),
          caps: allowed,
          reason: this.ctx.reason ? sanitizeForDisplay(this.ctx.reason, 500) : null,
          sasDigitsLength: 6,
          timeoutS: Math.ceil(timeoutMs / 1000),
        },
        (m) => m.t === "consent.result",
        timeoutMs + 2000,
      );
      // No answer in time, no helper, or "no": refused. Never downgraded to notify (design 5.4).
      if (!r || r.t !== "consent.result" || !r.granted) return declined("declined_by_employee");
      const granted = allowed.filter((c) => (r.granted as string[]).includes(c));
      if (granted.length === 0) return declined("declined_by_employee");
      return { granted, askEachCommand: false };
    }
    if (this.ctx.mode === "notify" && signedIn) {
      // The banner comes first: nothing is granted while a person could be there and not know.
      const ok = this.screen ? await this.screen.setStandingBanner(this.standingFor([sanitizeForDisplay(p.technician.displayName, 80)], allowed)) : false;
      if (!ok) return declined("policy_denied");
      return { granted: allowed, askEachCommand: false };
    }
    return { granted: allowed, askEachCommand: false };
  }

  async enterSas(participantName: string): Promise<string | null> {
    const timeoutMs = this.o.sasTimeoutMs ?? 120_000;
    const r = await this.dialog({ t: "sas.ask", technician: sanitizeForDisplay(participantName, 80), digits: 6, timeoutS: Math.ceil(timeoutMs / 1000) }, (m) => m.t === "sas.typed" || (m.t === "error" && m.code === "cancelled"), timeoutMs + 2000);
    return r && r.t === "sas.typed" ? r.digits : null;
  }
}

function techForDialog(t: VerifiedTechnician) {
  return {
    displayName: sanitizeForDisplay(t.displayName, LIMITS.displayNameChars),
    ...(t.account ? { account: sanitizeForDisplay(t.account, 80) } : {}),
    ...(t.company ? { company: sanitizeForDisplay(t.company, 80) } : {}),
    ...(t.department ? { department: sanitizeForDisplay(t.department, 80) } : {}),
  };
}
