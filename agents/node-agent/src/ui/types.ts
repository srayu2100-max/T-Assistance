import type { Capability, ShellKind, VerifiedTechnician } from "@t-assistance/protocol";

export interface ParticipantPrompt {
  participantId: string;
  technician: VerifiedTechnician;
  requested: Capability[];
  /** True when the technician asks for more after the first approval. */
  upgrade: boolean;
  /** Capabilities already granted (upgrade only). */
  current: Capability[];
}
export interface ParticipantDecision {
  /** null = reject this technician. */
  granted: Capability[] | null;
  askEachCommand: boolean;
}

export interface BannerState {
  technicians: Array<{ participantId: string; name: string; effective: Capability[]; sasConfirmed: boolean }>;
  connected: boolean;
}

export type UiNotice =
  | { kind: "info"; text: string }
  | { kind: "warning"; text: string }
  | { kind: "chat"; from: string; text: string }
  | { kind: "op"; text: string };

export type UserCommand =
  | { kind: "end" }
  | { kind: "revoke"; capability: Capability; participant?: string }
  | { kind: "say"; text: string }
  | { kind: "status" };

/**
 * Everything the agent needs from the employee, behind an interface so a GUI
 * (Electron or the native agents) can replace the terminal without touching
 * policy code. All technician-supplied strings are already passed through
 * sanitizeForDisplay by the caller; implementations should still treat them as untrusted.
 */
export interface EmployeeUi {
  showStart(): void;
  /** Ask the employee for the join code IT gave them (never taken from argv or the environment). */
  askCode(): Promise<string>;
  askParticipant(prompt: ParticipantPrompt): Promise<ParticipantDecision>;
  /** Show the SAS and ask whether the technician reads out the same digits. */
  confirmSas(participantName: string, sasFormatted: string): Promise<boolean>;
  approveFile(req: { participantName: string; path: string; size: number }): Promise<boolean>;
  approveCommand(req: { participantName: string; shell: ShellKind; command: string }): Promise<boolean>;
  notify(notice: UiNotice): void;
  showBanner(state: BannerState): void;
  onCommand(handler: (cmd: UserCommand) => void): void;
  close(): void;
}
