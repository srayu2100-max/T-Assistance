import { useCallback, useEffect, useState } from "react";
import type { AuthMe, Capability, Session } from "@t-assistance/protocol";
import { api } from "../api";
import { CAPABILITY_LABELS, selectableCapabilities } from "../lib/capabilities";
import { formatCode, formatTime, isLive, secondsLeft, statusLabel } from "../lib/format";

export function Sessions({ me, onOpen }: { me: AuthMe; onOpen(sessionId: string, code?: string): void }) {
  const [active, setActive] = useState<Session[]>([]);
  const [recent, setRecent] = useState<Session[]>([]);
  const [error, setError] = useState("");
  const options = selectableCapabilities(me.capabilityCeiling);
  const [picked, setPicked] = useState<Capability[]>(["chat"]);
  const [created, setCreated] = useState<{ session: Session; code: string } | null>(null);
  const [now, setNow] = useState(Date.now());

  const load = useCallback(async () => {
    try {
      const [a, r] = await Promise.all([api.sessions("active"), api.sessions("recent")]);
      setActive(a.sessions);
      setRecent(r.sessions);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load sessions");
    }
  }, []);

  useEffect(() => {
    void load();
    const t = setInterval(() => {
      setNow(Date.now());
      void load();
    }, 5000);
    return () => clearInterval(t);
  }, [load]);

  const create = async () => {
    setError("");
    try {
      // "view" is only possible for browser endpoints; the Node agent cannot share a screen.
      const r = await api.createSession(picked);
      setCreated(r);
      void load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create the session");
    }
  };

  return (
    <div>
      <h1>Sessions</h1>
      {error && <div className="banner err">{error}</div>}
      <div className="card">
        <h2>New session</h2>
        <p className="muted">Choose what you may need. The employee decides what to allow, and can change it at any time.</p>
        <div className="row" role="group" aria-label="Capabilities">
          {options.map((c) => (
            <label key={c} title={CAPABILITY_LABELS[c].help}>
              <input
                type="checkbox"
                checked={picked.includes(c)}
                onChange={(e) => setPicked((p) => (e.target.checked ? [...p, c] : p.filter((x) => x !== c)))}
              />{" "}
              {CAPABILITY_LABELS[c].label}
            </label>
          ))}
        </div>
        <div className="row" style={{ marginTop: 12 }}>
          <button type="button" className="primary" disabled={picked.length === 0} onClick={() => void create()}>
            Create session and code
          </button>
        </div>
      </div>

      {created && (
        <div className="card">
          <h2>Give this code to the employee</h2>
          <div className="code" aria-label="Join code">{formatCode(created.code)}</div>
          <p className="muted">
            It works once and expires in {Math.floor(secondsLeft(created.session.expiresAt, now) / 60)} min {secondsLeft(created.session.expiresAt, now) % 60} s. Ask the employee to start the T-Assistance agent and type it in.
          </p>
          <button type="button" className="primary" onClick={() => onOpen(created.session.id, created.code)}>
            Open session
          </button>
        </div>
      )}

      <div className="card">
        <h2>Active</h2>
        <SessionTable rows={active} onOpen={onOpen} empty="No active sessions." />
      </div>
      <div className="card">
        <h2>Recent</h2>
        <SessionTable rows={recent} onOpen={onOpen} empty="Nothing yet." />
      </div>
    </div>
  );
}

function SessionTable({ rows, onOpen, empty }: { rows: Session[]; onOpen(id: string): void; empty: string }) {
  if (rows.length === 0) return <p className="muted">{empty}</p>;
  return (
    <table>
      <thead>
        <tr>
          <th>Started</th>
          <th>Status</th>
          <th>Computer</th>
          <th>Participants</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {rows.map((s) => (
          <tr key={s.id}>
            <td>{formatTime(s.createdAt)}</td>
            <td>{statusLabel(s.status)}</td>
            <td>{s.endpoint ? `${s.endpoint.hostname ?? "unknown"} (${s.endpoint.osUser ?? "?"})` : "-"}</td>
            <td>{s.participants.filter((p) => p.state === "active" || p.state === "pending_employee").map((p) => p.technician.displayName).join(", ")}</td>
            <td>
              <button type="button" onClick={() => onOpen(s.id)}>{isLive(s) ? "Open" : "View"}</button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
