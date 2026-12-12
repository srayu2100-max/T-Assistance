import { useEffect, useState } from "react";
import { AUDIT_EVENT_TYPES, type AuditRecord } from "@t-assistance/protocol";
import { api, type VerifyResult } from "../api";
import { formatTime } from "../lib/format";

function actorText(r: AuditRecord): string {
  const a = r.event.actor;
  switch (a.kind) {
    case "technician":
      return `${a.displayName} (${a.userId})`;
    case "auditor":
      return `auditor ${a.userId}`;
    case "endpoint":
      return `endpoint ${a.hostname ?? a.endpointId}`;
    case "anonymous":
      return `anonymous ${a.ip}`;
    default:
      return "system";
  }
}

export function Audit() {
  const [filters, setFilters] = useState({ sessionId: "", userId: "", type: "", from: "", to: "" });
  const [rows, setRows] = useState<AuditRecord[]>([]);
  const [next, setNext] = useState<number | undefined>();
  const [verify, setVerify] = useState<VerifyResult | null>(null);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);

  const load = async (more: boolean) => {
    setError("");
    const params: Record<string, string> = { limit: "100" };
    for (const [k, v] of Object.entries(filters)) {
      const value = v.trim();
      if (!value) continue;
      if (k === "from" || k === "to") {
        // The date pickers give local time without a zone; the service compares ISO timestamps.
        const t = new Date(value);
        if (!Number.isNaN(t.getTime())) params[k] = t.toISOString();
      } else params[k] = value;
    }
    if (more && next !== undefined) params.afterSeq = String(next);
    try {
      const page = await api.audit(params);
      setRows((r) => (more ? [...r, ...page.records] : page.records));
      setNext(page.nextAfterSeq);
      setLoaded(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not read the audit log");
    }
  };

  // The newest page is shown at once; the filters narrow it down.
  useEffect(() => {
    void load(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div>
      <h1>Audit log</h1>
      {error && <div className="banner err">{error}</div>}
      <div className="card">
        <div className="row">
          <input placeholder="Session ID" aria-label="Session ID" value={filters.sessionId} onChange={(e) => setFilters((f) => ({ ...f, sessionId: e.target.value }))} />
          <input placeholder="User ID, for example dev:bob" aria-label="User ID" value={filters.userId} onChange={(e) => setFilters((f) => ({ ...f, userId: e.target.value }))} />
          <select aria-label="Event type" value={filters.type} onChange={(e) => setFilters((f) => ({ ...f, type: e.target.value }))}>
            <option value="">All event types</option>
            {AUDIT_EVENT_TYPES.map((t) => (
              <option key={t} value={t}>{t}</option>
            ))}
          </select>
          <label>From <input type="datetime-local" aria-label="From" value={filters.from} onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value }))} /></label>
          <label>To <input type="datetime-local" aria-label="To" value={filters.to} onChange={(e) => setFilters((f) => ({ ...f, to: e.target.value }))} /></label>
          <button type="button" className="primary" onClick={() => void load(false)}>Search</button>
          <button type="button" onClick={() => api.verifyAudit().then(setVerify, (e: Error) => setError(e.message))}>Verify chain</button>
        </div>
        {verify && (
          <div className={`banner ${verify.ok ? "ok" : "err"}`} style={{ marginTop: 8 }}>
            {verify.ok ? `Chain intact: ${verify.records} records verified.` : `Chain broken at record ${verify.firstBadSeq ?? "?"}.`}
          </div>
        )}
        <p className="muted">Reading the log is itself recorded.</p>
      </div>
      <div className="card" style={{ overflowX: "auto" }}>
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Time</th>
              <th>Event</th>
              <th>Actor</th>
              <th>Outcome</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.seq}>
                <td>{r.seq}</td>
                <td>{formatTime(r.event.at)}</td>
                <td>{r.event.type}</td>
                <td>{actorText(r)}</td>
                <td>{r.event.outcome ?? ""}</td>
                <td>
                  <code>{JSON.stringify({ session: r.event.sessionId, ...r.event.detail })}</code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {loaded && rows.length === 0 && <p className="muted">0 records match.</p>}
        {loaded && rows.length > 0 && <p className="muted">{rows.length} records shown{next !== undefined ? ", more available" : ""}.</p>}
        {next !== undefined && (
          <button type="button" onClick={() => void load(true)}>Load more</button>
        )}
      </div>
    </div>
  );
}
