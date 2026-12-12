import { useEffect, useState } from "react";
import type { AuthMe, Capability, DirectoryResponse, Invitation, Participant, Session } from "@t-assistance/protocol";
import { api } from "../api";
import { capabilityLabel, missingCapabilities, selectableCapabilities } from "../lib/capabilities";

const STATE_TEXT: Record<Participant["state"], string> = {
  pending_employee: "Waiting for the employee",
  active: "Active",
  left: "Left",
  removed: "Removed",
  rejected: "Declined by the employee",
};

export function Participants({ session, me, mine, onError }: { session: Session; me: AuthMe; mine: Participant; onError(msg: string): void }) {
  const owner = mine.isOwner && mine.state === "active";
  const agent = session.endpoint?.kind !== "web";
  const myCeiling = selectableCapabilities(mine.ceiling).filter((c) => !agent || c !== "view");
  const [query, setQuery] = useState("");
  const [dir, setDir] = useState<DirectoryResponse>({ users: [], teams: [] });
  const [target, setTarget] = useState<{ kind: "user"; userId: string; label: string } | { kind: "team"; team: string } | null>(null);
  // What the invitee is asked for starts as what the employee allowed me (within my ceiling), so a colleague
  // can work alongside me without remembering to tick boxes; every box stays visible and can be changed.
  const defaultCaps = myCeiling.filter((c) => mine.consent.includes(c));
  const [picked, setPicked] = useState<Capability[] | null>(null);
  const caps: Capability[] = picked ?? (defaultCaps.length > 0 ? defaultCaps : ["chat"]);
  const setCaps = (f: (c: Capability[]) => Capability[]) => setPicked(f(caps));
  const [names, setNames] = useState<Record<string, string>>({});
  const [sent, setSent] = useState<Invitation[]>([]);
  const [more, setMore] = useState<Capability[]>([]);
  void me;

  useEffect(() => {
    if (!owner || query.trim().length < 2) {
      setDir({ users: [], teams: [] });
      return;
    }
    const t = setTimeout(() => void api.directory(query.trim()).then(setDir, () => undefined), 250);
    return () => clearTimeout(t);
  }, [query, owner]);

  const run = (p: Promise<unknown>) => p.catch((e: Error) => onError(e.message));
  const visible = session.participants.filter((p) => p.state === "active" || p.state === "pending_employee");
  const wantMore = missingCapabilities(myCeiling, mine.consent);

  return (
    <div className="card">
      <h2>Participants</h2>
      <table>
        <tbody>
          {visible.map((p) => (
            <tr key={p.id}>
              <td>
                <strong>{p.technician.displayName}</strong> {p.isOwner && <span className="chip">owner</span>} {p.id === mine.id && <span className="chip">you</span>}
                <div className="muted">{STATE_TEXT[p.state]}{p.state === "active" && (p.sasConfirmed ? ", code confirmed" : ", code not confirmed")}</div>
                <div>
                  {p.consent.map((c) => (
                    <span className="chip" key={c}>{capabilityLabel(c)}</span>
                  ))}
                </div>
              </td>
              <td>
                {owner && p.id !== mine.id && (
                  <div className="row">
                    {p.state === "active" && (
                      <button type="button" onClick={() => run(api.transfer(session.id, p.id))} title="Make this person the owner">Make owner</button>
                    )}
                    <button type="button" className="danger" onClick={() => run(api.removeParticipant(session.id, p.id))}>Remove</button>
                  </div>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {mine.state === "active" && wantMore.length > 0 && (
        <details style={{ marginTop: 12 }}>
          <summary>Ask the employee for more access</summary>
          <div className="row">
            {wantMore.map((c) => (
              <label key={c}>
                <input type="checkbox" checked={more.includes(c)} onChange={(e) => setMore((m) => (e.target.checked ? [...m, c] : m.filter((x) => x !== c)))} /> {capabilityLabel(c)}
              </label>
            ))}
            <button
              type="button"
              disabled={more.length === 0}
              onClick={() => {
                void run(api.requestConsent(session.id, more));
                setMore([]);
              }}
            >
              Ask
            </button>
          </div>
        </details>
      )}

      {owner && (
        <details style={{ marginTop: 12 }}>
          <summary>Invite a colleague</summary>
          <div className="row">
            <input placeholder="Search by name or team" aria-label="Search colleagues" value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <ul>
            {dir.users.map((u) => (
              <li key={u.id}>
                <button type="button" onClick={() => setTarget({ kind: "user", userId: u.id, label: u.displayName })}>{u.displayName}</button>
              </li>
            ))}
            {dir.teams.map((t) => (
              <li key={t}>
                <button type="button" onClick={() => setTarget({ kind: "team", team: t })}>Team: {t}</button>
              </li>
            ))}
          </ul>
          {target && <p>Inviting: {target.kind === "user" ? target.label : `team ${target.team}`}</p>}
          <div className="row">
            {myCeiling.map((c) => (
              <label key={c}>
                <input type="checkbox" checked={caps.includes(c)} onChange={(e) => setCaps((m) => (e.target.checked ? [...m, c] : m.filter((x) => x !== c)))} /> {capabilityLabel(c)}
              </label>
            ))}
          </div>
          <p className="muted">Starts with what you were allowed. The invitee's own role limits what they get. The employee must approve them.</p>
          <button
            type="button"
            className="primary"
            disabled={!target}
            onClick={() => {
              if (!target) return;
              const t = target.kind === "user" ? { kind: "user" as const, userId: target.userId } : { kind: "team" as const, team: target.team };
              void run(
                api.invite(session.id, t, caps).then((r) => {
                  setNames((n) => ({ ...n, [r.invitation.id]: target.kind === "user" ? target.label : `Team ${target.team}` }));
                  setSent((s) => [...s, r.invitation]);
                }),
              );
            }}
          >
            Send invitation
          </button>
          {sent.length > 0 && (
            <ul>
              {sent.map((i) => (
                <li key={i.id}>
                  {names[i.id] ?? (i.target.kind === "team" ? `Team ${i.target.team}` : i.target.userId)} - {i.status}{" "}
                  <button type="button" onClick={() => run(api.revokeInvitation(session.id, i.id).then(() => setSent((s) => s.filter((x) => x.id !== i.id))))}>Revoke</button>
                </li>
              ))}
            </ul>
          )}
        </details>
      )}
    </div>
  );
}
