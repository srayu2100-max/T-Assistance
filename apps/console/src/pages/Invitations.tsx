import { useCallback, useEffect, useState } from "react";
import type { Invitation } from "@t-assistance/protocol";
import { api } from "../api";
import { capabilityLabel } from "../lib/capabilities";
import { formatTime } from "../lib/format";

export function Invitations({ onOpen }: { onOpen(sessionId: string): void }) {
  const [rows, setRows] = useState<Invitation[]>([]);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try {
      setRows((await api.invitations()).invitations);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load invitations");
    }
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [load]);

  return (
    <div>
      <h1>Invitations</h1>
      {error && <div className="banner err">{error}</div>}
      {rows.length === 0 && <p className="muted">No pending invitations.</p>}
      {rows.map((i) => (
        <div className="card" key={i.id}>
          <div>
            <strong>{i.invitedBy.displayName}</strong> invites {i.target.kind === "team" ? `team "${i.target.team}"` : "you"} to a session.
          </div>
          <div className="muted">Offered: {i.caps.map(capabilityLabel).join(", ") || "nothing"}. Expires {formatTime(i.expiresAt)}. The employee must also approve you.</div>
          <div className="row" style={{ marginTop: 8 }}>
            <button
              type="button"
              className="primary"
              onClick={() => api.acceptInvitation(i.id).then((r) => onOpen(r.session.id), (e: Error) => setError(e.message))}
            >
              Accept
            </button>
            <button type="button" onClick={() => api.declineInvitation(i.id).then(load, (e: Error) => setError(e.message))}>
              Decline
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
