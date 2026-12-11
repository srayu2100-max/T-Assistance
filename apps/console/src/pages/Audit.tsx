import { useState } from "react";
import type { AuditRecord } from "@t-assistance/protocol";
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

  const load = async (more: boolean) => {
    setError("");
    const params: Record<string, string> = { limit: "100" };
    for (const [k, v] of Object.entries(filters)) if (v.trim()) params[k] = v.trim();
    if (more && next !== undefined) params.afterSeq = String(next);
    try {
      const page = await api.audit(params);
      setRows((r) => (more ? [...r, ...page.records] : page.records));
      setNext(page.nextAfterSeq);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not read the audit log");
    }
  };

  return (
    <div>
      <h1>Audit log</h1>
      {error && <div className="banner err">{error}</div>}
      <div className="card">
        <div className="row">
          {(["sessionId", "userId", "type", "from", "to"] as const).map((k) => (
            <input key={k} placeholder={k} aria-label={k} value={filters[k]} onChange={(e) => setFilters((f) => ({ ...f, [k]: e.target.value }))} />
          ))}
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
        {next !== undefined && (
          <button type="button" onClick={() => void load(true)}>Load more</button>
        )}
      </div>
    </div>
  );
}
