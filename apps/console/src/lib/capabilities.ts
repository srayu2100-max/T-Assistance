import { ALL_CAPABILITIES, sasGatedFor, type Capability } from "@t-assistance/protocol";

export const CAPABILITY_LABELS: Record<Capability, { label: string; help: string }> = {
  view: { label: "View screen", help: "See the employee's screen (browser sharing only)." },
  control: { label: "Remote control", help: "Use the employee's mouse and keyboard (protocol 3 agents only)." },
  chat: { label: "Chat", help: "Exchange text messages with the employee." },
  sysinfo: { label: "System information", help: "Read hardware, OS, disk, network and user information." },
  shell: { label: "Command shell", help: "Run commands as the employee. Every command is logged." },
  files_push: { label: "Send files", help: "Send files to the employee's Downloads/T-Assistance folder." },
  files_pull: { label: "Request files", help: "Ask for files; the employee approves each one." },
  files_manage: { label: "Manage files", help: "Rename, create folders and delete to the Recycle Bin or Trash (protocol 3 agents only)." },
  registry_write: { label: "Change the registry", help: "Write to the Windows registry (protocol 3 agents only)." },
  elevated: { label: "Run as administrator", help: "Run as SYSTEM or root; unattended sessions only (protocol 3 agents only)." },
};

export function capabilityLabel(c: Capability): string {
  return CAPABILITY_LABELS[c]?.label ?? c;
}

/** The checkboxes offered for a new session: only what the signed-in user's role allows (the server enforces it again). */
export function selectableCapabilities(ceiling: readonly Capability[]): Capability[] {
  return ALL_CAPABILITIES.filter((c) => ceiling.includes(c));
}

/** What a Node agent can provide: no screen view. */
export function agentCapabilities(ceiling: readonly Capability[]): Capability[] {
  return selectableCapabilities(ceiling).filter((c) => c !== "view");
}

export type ToolState = { enabled: true } | { enabled: false; reason: string };

/**
 * Whether a tool can be used right now. `effective` is what the agent reports (it already
 * folds in the employee's consent, the server ceiling and the SAS); `consented` is what the
 * server recorded. The UI only explains; the agent and server enforce.
 */
export function toolState(cap: Capability, effective: readonly Capability[], consented: readonly Capability[], sasConfirmed: boolean): ToolState {
  if (effective.includes(cap)) return { enabled: true };
  if (!consented.includes(cap)) return { enabled: false, reason: `The employee has not allowed "${capabilityLabel(cap)}". You can ask for it from the participants panel.` };
  if (sasGatedFor("agent", 2).includes(cap) && !sasConfirmed) return { enabled: false, reason: "Waiting for the employee to confirm the security code." };
  return { enabled: false, reason: "Not available right now." };
}

export function missingCapabilities(wanted: readonly Capability[], consented: readonly Capability[]): Capability[] {
  return wanted.filter((c) => !consented.includes(c));
}
