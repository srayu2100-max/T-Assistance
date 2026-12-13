import { createInterface, type Interface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { sanitizeForDisplay, type Capability } from "@t-assistance/protocol";
import type { BannerState, EmployeeUi, ParticipantDecision, ParticipantPrompt, UiNotice, UserCommand } from "./types.js";

/** The capabilities this (protocol 2) agent can prompt for; the protocol 3 ones come with their own consent texts (design 5.3). */
type V2AgentCap = Extract<Capability, "chat" | "sysinfo" | "shell" | "files_push" | "files_pull" | "view" | "control">;
const CAP_TEXT: Record<V2AgentCap, (n: string) => string> = {
  chat: (n) => `Chat with ${n}`,
  sysinfo: (n) => `Let ${n} read this PC's system information (hardware, OS, disks, network, users)`,
  shell: (n) => `Let ${n} run commands AS YOU. They can run any program and read or change any of your files. Every command is written to the audit log, including its text. When access ends, what they started is stopped, but a program built to hide from that can survive until you restart the PC (on Windows: Task Scheduler, WMI, a service, or runas with other credentials)`,
  files_push: (n) => `Let ${n} send files to Downloads/T-Assistance`,
  files_pull: (n) => `Let ${n} ask for files from this PC (you approve each file)`,
  // Design 5.3: the banner shows while they can see it; Stop revokes at once.
  view: (n) => `Let ${n} see your screen. A banner shows while they can see it; click Stop at any time.`,
  control: (n) => `Let ${n} use your mouse and keyboard. They can do anything you can do on this computer.`,
};

/** U+23CE, built from its code point (this file is plain ASCII). */
const RETURN_MARK = String.fromCodePoint(0x23ce);

const CAPS: V2AgentCap[] = ["chat", "sysinfo", "shell", "files_push", "files_pull", "view", "control"];

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KiB", "MiB", "GiB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

export interface TerminalUiOptions {
  input?: Readable;
  output?: Writable;
  /** Banner reprint interval; 30 s by default. */
  bannerIntervalMs?: number;
}

/**
 * The employee's terminal. Everything printed from technician-supplied data
 * has passed through sanitizeForDisplay (this class applies it again).
 */
export class TerminalUi implements EmployeeUi {
  private readonly out: Writable;
  private readonly rl: Interface;
  private pending: ((line: string) => void) | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private handler?: (cmd: UserCommand) => void;
  private lastBanner?: BannerState;
  private timer?: NodeJS.Timeout;
  private closed = false;

  constructor(opts: TerminalUiOptions = {}) {
    this.out = opts.output ?? process.stdout;
    this.rl = createInterface({ input: opts.input ?? process.stdin, output: undefined, terminal: false });
    this.rl.on("line", (line) => {
      if (this.pending) {
        const p = this.pending;
        this.pending = undefined;
        p(line);
      } else {
        this.command(line);
      }
    });
    // Closing the window or pressing Ctrl+D ends the session.
    this.rl.on("close", () => {
      if (!this.closed) this.handler?.({ kind: "end" });
      if (this.pending) {
        const p = this.pending;
        this.pending = undefined;
        p("n");
      }
    });
    const interval = opts.bannerIntervalMs ?? 30_000;
    this.timer = setInterval(() => {
      if (this.lastBanner && !this.pending) this.printBanner(this.lastBanner);
    }, interval);
    this.timer.unref();
  }

  private write(text: string): void {
    this.out.write(text + "\n");
  }
  /** One line of untrusted text: a newline becomes a visible marker, so it can never start a fake agent line. */
  private s(text: string): string {
    return sanitizeForDisplay(text, 500).replace(/\n/g, ` ${RETURN_MARK} `);
  }
  /** Untrusted multi-line text (a command): every line carries the prefix, so no line can pass for agent output. */
  private block(text: string): string {
    return sanitizeForDisplay(text, 2000)
      .split("\n")
      .map((l) => `  | ${l}`)
      .join("\n");
  }

  private ask(question: string): Promise<string> {
    const run = () =>
      new Promise<string>((resolve) => {
        this.out.write(question + " ");
        this.pending = resolve;
      });
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p;
  }
  private async yesNo(question: string): Promise<boolean> {
    const a = (await this.ask(`${question} [y/N]`)).trim().toLowerCase();
    return a === "y" || a === "yes";
  }

  private command(line: string): void {
    const t = line.trim();
    if (!t) return;
    const [word, ...rest] = t.split(/\s+/);
    switch (word?.toLowerCase()) {
      case "end":
      case "quit":
      case "stop":
        this.handler?.({ kind: "end" });
        return;
      case "revoke": {
        const cap = rest[0] as Capability | undefined;
        if (!cap || !(CAPS as string[]).includes(cap)) {
          this.write(`Usage: revoke <${CAPS.join("|")}> [technician name]`);
          return;
        }
        this.handler?.({ kind: "revoke", capability: cap, participant: rest.slice(1).join(" ") || undefined });
        return;
      }
      case "say":
        if (rest.length > 0) this.handler?.({ kind: "say", text: rest.join(" ") });
        else this.write("Usage: say <message>");
        return;
      case "status":
        this.handler?.({ kind: "status" });
        return;
      default:
        this.write("Commands: end | revoke <capability> [name] | say <message> | status");
    }
  }

  showStart(): void {
    this.write("");
    this.write("T-Assistance agent");
    this.write("Only continue if you contacted IT or expected this call. IT will never ask you to install other remote tools.");
    this.write("Nothing happens on this computer until you approve it here. Type `end` at any time to stop.");
  }

  async askCode(): Promise<string> {
    return (await this.ask("Enter the code IT gave you:")).trim();
  }

  async askParticipant(p: ParticipantPrompt): Promise<ParticipantDecision> {
    const t = p.technician;
    const name = this.s(t.displayName);
    this.write("");
    this.write(p.upgrade ? `=== ${name} asks for more access ===` : `=== ${name} wants to help you ===`);
    if (t.account) this.write(`  Talio account: ${this.s(t.account)}`);
    if (t.company) this.write(`  Company:    ${this.s(t.company)}`);
    if (t.email) this.write(`  Email:      ${this.s(t.email)}`);
    if (t.department) this.write(`  Department: ${this.s(t.department)}`);
    if (t.teams.length > 0) this.write(`  Teams:      ${t.teams.map((x) => this.s(x)).join(", ")}`);
    this.write("  (Identity comes from the company sign-in, not from what the technician typed.)");
    const wanted = CAPS.filter((c) => p.requested.includes(c));
    if (wanted.length === 0) {
      this.write("  Nothing on this agent can be granted for this request.");
      return { granted: null, askEachCommand: false };
    }
    if (!(await this.yesNo(p.upgrade ? `Review ${name}'s request?` : `Let ${name} help you?`))) return { granted: null, askEachCommand: false };
    const granted: Capability[] = [...p.current];
    let askEach = false;
    for (const cap of wanted) {
      if (p.current.includes(cap)) continue;
      if (await this.yesNo(`  Allow: ${CAP_TEXT[cap](name)}?`)) {
        granted.push(cap);
        if (cap === "shell") askEach = await this.yesNo("    Ask me before each command?");
      }
    }
    return { granted: granted.length > 0 ? granted : null, askEachCommand: askEach };
  }

  async enterSas(name: string): Promise<string | null> {
    this.write("");
    this.write(`  Security check for ${this.s(name)}.`);
    this.write("  Ask the technician to read out the 6-digit code shown on THEIR screen (by phone or in person),");
    this.write("  then type exactly what you hear. Do not type a code that anyone sends you in writing.");
    const a = (await this.ask("  Security code:")).trim();
    return a === "" ? null : a;
  }

  async approveFile(req: { participantName: string; path: string; size?: number }): Promise<boolean> {
    this.write("");
    if (req.size === undefined) {
      // First question: nothing on this computer has been looked at yet.
      this.write(`${this.s(req.participantName)} asks for a file from your computer:`);
      this.write(`  ${this.s(req.path)}`);
      return this.yesNo("Let the agent look for it? (nothing is sent yet; you will be asked again with the details)");
    }
    this.write(`${this.s(req.participantName)} wants to take this file from your computer:`);
    this.write(`  ${this.s(req.path)}  (${formatBytes(req.size)})`);
    return this.yesNo("Send this one file?");
  }

  async approveCommand(req: { participantName: string; shell: string; command: string }): Promise<boolean> {
    this.write("");
    this.write(`${this.s(req.participantName)} wants to run this command (${this.s(req.shell)}) as you:`);
    this.write(this.block(req.command));
    return this.yesNo("Run it?");
  }

  notify(n: UiNotice): void {
    switch (n.kind) {
      case "chat":
        this.write(`[chat] ${this.s(n.from)}: ${this.s(n.text)}`);
        break;
      case "warning":
        this.write(`!! ${this.s(n.text)}`);
        break;
      default:
        this.write(`-- ${this.s(n.text)}`);
    }
  }

  private printBanner(b: BannerState): void {
    this.write("------------------------------------------------------------");
    this.write(b.connected ? "T-Assistance is active." : "T-Assistance: connection to the support server lost; waiting.");
    if (b.technicians.length === 0) this.write("  No technician has access right now.");
    for (const t of b.technicians) {
      this.write(`  ${this.s(t.name)}: ${t.effective.length > 0 ? t.effective.join(", ") : "nothing yet"}${t.sasConfirmed ? "" : " (security code not confirmed)"}`);
    }
    this.write("  Type `end` to stop, `revoke <capability> [name]` to take access away.");
    this.write("------------------------------------------------------------");
  }

  showBanner(state: BannerState): void {
    this.lastBanner = state;
    if (!this.pending) this.printBanner(state);
  }

  onCommand(handler: (cmd: UserCommand) => void): void {
    this.handler = handler;
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.rl.close();
  }
}
