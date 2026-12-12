import type { Capability, EndpointInfo, JoinRequest, JsonWebKeyLike, VerifiedTechnician } from "@t-assistance/protocol";

/** A browser can show a screen and chat; it cannot run commands or touch files (design 5.2). */
export const WEB_CAPABILITIES: readonly Capability[] = ["view", "chat"];

export function webCapabilities(requested: readonly Capability[]): Capability[] {
  return requested.filter((c) => WEB_CAPABILITIES.includes(c));
}

/** Prompt text from the consent matrix (design 5.3). `name` is the verified display name. */
export function promptText(cap: Capability, name: string): string {
  switch (cap) {
    case "view":
      return `Show your screen to ${name}`;
    case "chat":
      return `Chat with ${name}`;
    default:
      return `${cap} is not available in the browser`;
  }
}

export function bannerText(names: readonly string[]): string {
  if (names.length === 0) return "Your screen is not being shared";
  return `Your screen is shared with ${names.join(", ")}`;
}

/** Strip spaces and dashes; exactly 9 digits or null. */
export function normalizeCode(input: string): string | null {
  const s = input.replace(/[\s-]/g, "");
  return /^\d{9}$/.test(s) ? s : null;
}

/** Body for POST /sessions/join. Only the public half of the device key is ever sent. */
export function buildJoinRequest(codeInput: string, deviceKey: JsonWebKeyLike): JoinRequest | null {
  const code = normalizeCode(codeInput);
  if (!code) return null;
  const endpoint: EndpointInfo = { kind: "web", platform: "web" };
  return { code, endpoint, deviceKey: { kty: deviceKey.kty, crv: deviceKey.crv, x: deviceKey.x, y: deviceKey.y } };
}

export interface ParticipantView {
  id: string;
  technician: VerifiedTechnician;
  granted: Capability[];
}

/**
 * What the employee has allowed, per participant. The screen is shared with a participant only
 * while `view` is in their granted set AND a capture is active; chat likewise. Pure.
 */
export class ConsentModel {
  private readonly people = new Map<string, ParticipantView>();
  screenActive = false;

  approve(id: string, technician: VerifiedTechnician, granted: readonly Capability[]): void {
    this.people.set(id, { id, technician, granted: webCapabilities(granted) });
  }
  remove(id: string): void {
    this.people.delete(id);
  }
  grantedTo(id: string): Capability[] {
    return [...(this.people.get(id)?.granted ?? [])];
  }
  mayView(id: string): boolean {
    return this.screenActive && (this.people.get(id)?.granted.includes("view") ?? false);
  }
  mayChat(id: string): boolean {
    return this.people.get(id)?.granted.includes("chat") ?? false;
  }
  revoke(id: string, cap: Capability): Capability[] {
    const p = this.people.get(id);
    if (!p) return [];
    p.granted = p.granted.filter((c) => c !== cap);
    return [...p.granted];
  }
  /** Stop sharing: nobody may view any more; chat is untouched. Returns the participants that changed. */
  revokeViewForAll(): string[] {
    const changed: string[] = [];
    for (const p of this.people.values()) {
      if (p.granted.includes("view")) {
        p.granted = p.granted.filter((c) => c !== "view");
        changed.push(p.id);
      }
    }
    this.screenActive = false;
    return changed;
  }
  /** Display names of everyone who can currently see the screen (what the banner lists). */
  viewers(): string[] {
    return [...this.people.values()].filter((p) => this.mayView(p.id)).map((p) => p.technician.displayName);
  }
  needsCapture(): boolean {
    return [...this.people.values()].some((p) => p.granted.includes("view"));
  }
  hasAny(): boolean {
    return this.people.size > 0;
  }
}
