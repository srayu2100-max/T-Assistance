// The "Get help" tray (design D6): a desk helper inside the signed-in person's session shows a tray icon and a small window (problem text up to 500
// characters). When the person sends it, the service files a help request for this computer (`device.help`); it appears in the technicians' queue.
// The helper runs only while someone is signed in; the service starts it when it sees a console user and again after it ends.
import { LIMITS, sanitizeForLog } from "@t-assistance/protocol";
import { HelperClient, type HelperMessage, type SpawnFn } from "../helper.js";
import type { LocalLog } from "../locallog.js";

export interface TrayOptions {
  helperPath: string;
  command: () => { file: string; args: string[] } | null;
  log: LocalLog;
  onHelp(problem: string): Promise<unknown>;
  spawn?: SpawnFn;
  env?: NodeJS.ProcessEnv;
}

export class TrayHost {
  private helper?: HelperClient;
  private starting = false;
  constructor(private readonly o: TrayOptions) {}

  get running(): boolean {
    return this.helper?.state === "ready";
  }

  /** Starts the helper if somebody is signed in and it is not running. Cheap to call often. */
  async ensure(signedIn: boolean): Promise<void> {
    if (!signedIn) {
      await this.stop();
      return;
    }
    if (this.starting || this.helper?.state === "ready" || this.helper?.state === "starting") return;
    this.starting = true;
    try {
      if (this.helper) await this.helper.stop().catch(() => undefined);
      const helper = new HelperClient({
        helperPath: this.o.helperPath,
        spawn: this.o.spawn,
        env: this.o.env,
        command: this.o.command,
        onMessage: (m) => this.onMessage(m),
      });
      this.helper = helper;
      await helper.start();
      helper.send({ t: "tray.enable" });
    } catch (e) {
      this.o.log.append({ type: "tray_start_failed", outcome: "failure", detail: { reason: sanitizeForLog(String(e), 200) } });
      await this.helper?.stop().catch(() => undefined);
      this.helper = undefined;
    } finally {
      this.starting = false;
    }
  }

  async stop(): Promise<void> {
    const h = this.helper;
    this.helper = undefined;
    await h?.stop().catch(() => undefined);
  }

  private onMessage(m: HelperMessage): void {
    if (m.t !== "help.request") return;
    const problem = m.problem.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, LIMITS.helpRequestChars);
    if (!problem) return;
    // The text may hold personal data: only its length goes into the local log (the server audits the same way).
    this.o.log.append({ type: "help_requested", outcome: "success", detail: { length: problem.length } });
    void this.o.onHelp(problem).catch((e) => this.o.log.append({ type: "help_request_failed", outcome: "failure", detail: { reason: sanitizeForLog(String(e), 200) } }));
  }
}
