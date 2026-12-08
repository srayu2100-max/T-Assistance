import type { AuditEvent } from "@t-assistance/protocol";

export interface AuditLog {
  append(event: AuditEvent): Promise<void>;
}

/**
 * STUB. Writes audit events to stdout.
 * TODO: append-only PostgreSQL table plus forwarding to the SIEM, so the
 * record survives even if this service is compromised.
 */
export class ConsoleAuditLog implements AuditLog {
  async append(event: AuditEvent): Promise<void> {
    console.log(JSON.stringify({ audit: event }));
  }
}
