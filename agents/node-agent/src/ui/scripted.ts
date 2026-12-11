import type {
  BannerState,
  EmployeeUi,
  ParticipantDecision,
  ParticipantPrompt,
  UiNotice,
  UserCommand,
} from "./types.js";
import type { ShellKind } from "@t-assistance/protocol";

export interface ScriptedAnswers {
  participant?: (p: ParticipantPrompt) => ParticipantDecision | Promise<ParticipantDecision>;
  sas?: (name: string, sas: string) => boolean | Promise<boolean>;
  file?: (req: { participantName: string; path: string; size: number }) => boolean | Promise<boolean>;
  command?: (req: { participantName: string; shell: ShellKind; command: string }) => boolean | Promise<boolean>;
}

/** A UI for tests: records everything shown and answers from callbacks. */
export class ScriptedUi implements EmployeeUi {
  readonly prompts: ParticipantPrompt[] = [];
  readonly sasShown: Array<{ name: string; sas: string }> = [];
  readonly fileRequests: Array<{ participantName: string; path: string; size: number }> = [];
  readonly commandRequests: Array<{ participantName: string; shell: ShellKind; command: string }> = [];
  readonly notices: UiNotice[] = [];
  readonly banners: BannerState[] = [];
  started = false;
  closed = false;
  private handler?: (cmd: UserCommand) => void;

  constructor(public answers: ScriptedAnswers = {}) {}

  showStart(): void {
    this.started = true;
  }
  code = "000000000";
  async askCode(): Promise<string> {
    return this.code;
  }
  async askParticipant(p: ParticipantPrompt): Promise<ParticipantDecision> {
    this.prompts.push(p);
    return this.answers.participant ? this.answers.participant(p) : { granted: p.requested.filter((c) => c !== "view"), askEachCommand: false };
  }
  async confirmSas(name: string, sas: string): Promise<boolean> {
    this.sasShown.push({ name, sas });
    return this.answers.sas ? this.answers.sas(name, sas) : true;
  }
  async approveFile(req: { participantName: string; path: string; size: number }): Promise<boolean> {
    this.fileRequests.push(req);
    return this.answers.file ? this.answers.file(req) : true;
  }
  async approveCommand(req: { participantName: string; shell: ShellKind; command: string }): Promise<boolean> {
    this.commandRequests.push(req);
    return this.answers.command ? this.answers.command(req) : true;
  }
  notify(n: UiNotice): void {
    this.notices.push(n);
  }
  showBanner(b: BannerState): void {
    this.banners.push(b);
  }
  onCommand(h: (cmd: UserCommand) => void): void {
    this.handler = h;
  }
  close(): void {
    this.closed = true;
  }

  /** Simulate the employee typing a command. */
  type(cmd: UserCommand): void {
    this.handler?.(cmd);
  }
  noticeText(): string {
    return this.notices.map((n) => ("text" in n ? n.text : "")).join("\n");
  }
}
