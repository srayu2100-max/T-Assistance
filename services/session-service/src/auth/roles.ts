import { ALL_CAPABILITIES, type Capability, type EndpointKind, type UserRole } from "@t-assistance/protocol";

/** Role ceilings (design 5.1). Pure. */
export const ROLE_CAPABILITIES: Record<UserRole, readonly Capability[]> = {
  technician: ["view", "chat"],
  senior_technician: ["view", "chat", "sysinfo", "shell", "files_push", "files_pull"],
  auditor: [],
};

/** What each kind of endpoint can physically do. */
export const ENDPOINT_CAPABILITIES: Record<EndpointKind, readonly Capability[]> = {
  web: ["view", "chat"],
  agent: ["chat", "sysinfo", "shell", "files_push", "files_pull"],
};

/** An agent that speaks protocol 3 can also show the screen and take input; older agents never see these. */
export function endpointCaps(ep: { kind: EndpointKind; protocol?: number } | undefined): readonly Capability[] {
  if (!ep) return [];
  if (ep.kind === "agent" && (ep.protocol ?? 2) >= 3) return [...ENDPOINT_CAPABILITIES.agent, "view", "control"];
  return ENDPOINT_CAPABILITIES[ep.kind];
}

export function intersect(...lists: ReadonlyArray<readonly Capability[]>): Capability[] {
  return ALL_CAPABILITIES.filter((c) => lists.every((l) => l.includes(c)));
}

export function roleCaps(roles: readonly UserRole[]): Capability[] {
  const set = new Set<Capability>();
  for (const r of roles) for (const c of ROLE_CAPABILITIES[r] ?? []) set.add(c);
  return ALL_CAPABILITIES.filter((c) => set.has(c));
}

export function isTech(roles: readonly UserRole[]): boolean {
  return roles.includes("technician") || roles.includes("senior_technician");
}
export function isAuditor(roles: readonly UserRole[]): boolean {
  return roles.includes("auditor");
}
/** Create session / invite / accept / directory: technicians only, never a pure auditor. */
export function canCreateSession(roles: readonly UserRole[]): boolean {
  return isTech(roles);
}
export function canInvite(roles: readonly UserRole[]): boolean {
  return isTech(roles);
}
export function canReadAudit(roles: readonly UserRole[]): boolean {
  return isAuditor(roles);
}
