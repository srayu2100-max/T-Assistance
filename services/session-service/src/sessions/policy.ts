import {
  sasGatedFor,
  type Capability,
  type EndpointKind,
  type Participant,
  type UserRole,
} from "@t-assistance/protocol";
import { endpointCaps, intersect, roleCaps } from "../auth/roles.js";

/**
 * ceiling(owner) = roleCaps(owner)
 * ceiling(guest) = roleCaps(guest) ∩ roleCaps(currentOwner) ∩ invitation.caps
 * (inviteCaps undefined = no invitation restriction, e.g. a former owner)
 */
export function ceilingFor(
  roles: readonly UserRole[],
  isOwner: boolean,
  ownerRoles: readonly UserRole[],
  inviteCaps?: readonly Capability[],
): Capability[] {
  if (isOwner) return roleCaps(roles);
  return intersect(roleCaps(roles), roleCaps(ownerRoles), inviteCaps ?? roleCaps(roles));
}

/** effective = ceiling ∩ consent ∩ endpointCaps, minus SAS-gated capabilities unless the SAS is confirmed. */
export function effectiveCaps(
  p: Pick<Participant, "ceiling" | "consent" | "sasConfirmed">,
  endpoint: EndpointKind | { kind: EndpointKind; protocol?: number },
): Capability[] {
  // A protocol 3 agent can also show the screen and take input; a bare kind means protocol 2.
  const ep = typeof endpoint === "string" ? { kind: endpoint } : endpoint;
  const base = intersect(p.ceiling, p.consent, endpointCaps(ep));
  return p.sasConfirmed ? base : base.filter((c) => !sasGatedFor(ep.kind, (ep as { protocol?: number }).protocol ?? 2).includes(c));
}

export interface CeilingInput {
  participantId: string;
  roles: readonly UserRole[];
  inviteCaps?: readonly Capability[];
}

/** Recompute every ceiling against a (possibly new) owner. */
export function recomputeCeilings(
  inputs: readonly CeilingInput[],
  ownerParticipantId: string,
): Map<string, Capability[]> {
  const owner = inputs.find((i) => i.participantId === ownerParticipantId);
  const ownerRoles = owner?.roles ?? [];
  const out = new Map<string, Capability[]>();
  for (const i of inputs) {
    out.set(i.participantId, ceilingFor(i.roles, i.participantId === ownerParticipantId, ownerRoles, i.inviteCaps));
  }
  return out;
}

/** Consent never rises on its own: it can only be clipped to the ceiling. */
export function clipConsent(consent: readonly Capability[], ceiling: readonly Capability[]): Capability[] {
  return intersect(consent, ceiling);
}
