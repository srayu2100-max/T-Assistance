import { LIMITS, type Technician } from "@t-assistance/protocol";
import { isTech } from "./auth/roles.js";

/** In-memory directory of users seen at sign-in (for invites). Bounded; oldest evicted. */
export class Directory {
  private readonly users = new Map<string, Technician>();

  constructor(private readonly maxEntries: number = LIMITS.maxMapEntries) {}

  upsert(user: Technician): void {
    this.users.delete(user.id);
    this.users.set(user.id, { ...user, teams: [...user.teams], roles: [...user.roles] });
    while (this.users.size > this.maxEntries) {
      const oldest = this.users.keys().next().value;
      if (oldest === undefined) break;
      this.users.delete(oldest);
    }
  }

  get(id: string): Technician | undefined {
    return this.users.get(id);
  }

  /** Users with a technician role matching q (min 2 chars), plus matching team names. */
  search(q: string): { users: Array<{ id: string; displayName: string; email?: string; teams: string[] }>; teams: string[] } {
    const needle = q.trim().toLowerCase();
    if (needle.length < 2) return { users: [], teams: [] };
    const users: Array<{ id: string; displayName: string; email?: string; teams: string[] }> = [];
    const teams = new Set<string>();
    for (const u of this.users.values()) {
      if (!isTech(u.roles)) continue;
      for (const t of u.teams) if (t.toLowerCase().includes(needle)) teams.add(t);
      if (
        u.displayName.toLowerCase().includes(needle) ||
        (u.email?.toLowerCase().includes(needle) ?? false)
      ) {
        if (users.length < LIMITS.maxDirectoryResults) {
          users.push({ id: u.id, displayName: u.displayName, ...(u.email ? { email: u.email } : {}), teams: [...u.teams] });
        }
      }
    }
    return { users, teams: [...teams].slice(0, LIMITS.maxDirectoryResults) };
  }
}
