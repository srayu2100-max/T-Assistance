import { useEffect, useState, useSyncExternalStore } from "react";
import { formatSas, type AuthMe, type Capability, type Session } from "@t-assistance/protocol";
import { api } from "../api";
import { ChatPanel } from "../components/ChatPanel";
import { FilesPanel } from "../components/FilesPanel";
import { Participants } from "../components/Participants";
import { ShellPanel } from "../components/ShellPanel";
import { SysinfoPanel } from "../components/SysinfoPanel";
import { LiveConnection, initialLiveState, type LiveState } from "../live";
import { capabilityLabel, toolState } from "../lib/capabilities";
import { formatCode, formatTime, isLive, statusLabel } from "../lib/format";

const noSubscribe = () => () => undefined;
const initialSnapshot = () => initialLiveState;

type Tab = "shell" | "sysinfo" | "files" | "chat" | "screen";

export function LiveSession({ sessionId, me, code, onLeave }: { sessionId: string; me: AuthMe; code?: string; onLeave(): void }) {
  // The connection is created inside the effect: React StrictMode runs effects twice in development, and a
  // connection that was closed by the first cleanup must not be reused by the second run.
  const [live, setLive] = useState<LiveConnection | null>(null);
  // A session that is already over is only shown (no ticket, no signaling).
  const [past, setPast] = useState<Session | null>(null);
  useEffect(() => {
    let cancelled = false;
    let connection: LiveConnection | undefined;
    const connect = () => {
      if (cancelled) return;
      connection = new LiveConnection(sessionId);
      setLive(connection);
      void connection.start();
    };
    api.getSession(sessionId).then(
      ({ session }) => (isLive(session) ? connect() : !cancelled && setPast(session)),
      connect, // let the connection report why (sign-in expired, no access, gone)
    );
    return () => {
      cancelled = true;
      connection?.close();
    };
  }, [sessionId]);
  const st = useSyncExternalStore(live?.subscribe ?? noSubscribe, live?.getSnapshot ?? initialSnapshot);
  const [tab, setTab] = useState<Tab>("chat");
  const online = st.signaling === "open";
  const [error, setError] = useState("");

  const session = st.session;
  const mine = session?.participants.find((p) => p.id === st.participantId);
  const web = session?.endpoint?.kind === "web";
  const consented: Capability[] = mine?.consent ?? [];
  const ended = !!session && ["ended", "declined", "expired"].includes(session.status);
  const gone = st.problem === "removed" || st.problem === "left" || st.problem === "rejected";
  const tabs: Array<{ id: Tab; cap: Capability; label: string }> = web
    ? [
        { id: "screen", cap: "view", label: "Screen" },
        { id: "chat", cap: "chat", label: "Chat" },
      ]
    : [
        { id: "shell", cap: "shell", label: "Shell" },
        { id: "sysinfo", cap: "sysinfo", label: "System information" },
        { id: "files", cap: "files_push", label: "Files" },
        { id: "chat", cap: "chat", label: "Chat" },
      ];

  const sasText = st.sas ? formatSas(st.sas) : null;
  const sasConfirmed = !!mine?.sasConfirmed && st.agentSasConfirmed;

  if (past) return <EndedSession session={past} onLeave={onLeave} />;

  return (
    <div>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1>Live session</h1>
        <div className="row">
          {gone ? null : mine?.isOwner ? (
            <button type="button" className="danger" onClick={() => api.endSession(sessionId).then(onLeave, (e: Error) => setError(e.message))}>
              End session
            </button>
          ) : (
            <button type="button" onClick={() => api.leaveSession(sessionId).then(onLeave, (e: Error) => setError(e.message))}>
              Leave
            </button>
          )}
          <button type="button" onClick={onLeave}>Back to sessions</button>
        </div>
      </div>
      {(error || st.error) && <div className="banner err">{error || st.error}</div>}
      <ConnectionProblem st={st} onReconnect={() => live?.reconnectNow()} />
      {gone || (!online && session) ? null : (
        <div className={`banner ${session?.status === "connected" ? "ok" : "warn"}`}>
          {session ? statusLabel(session.status) : "Connecting..."}
          {session?.endpoint && ` - ${session.endpoint.hostname ?? "computer"} (${session.endpoint.kind === "agent" ? "agent" : "browser"})`}
        </div>
      )}

      {session?.status === "waiting_for_endpoint" && code && (
        <div className="card">
          <h2>Join code</h2>
          <div className="code">{formatCode(code)}</div>
          {online && <p className="muted">Waiting for the employee to start the agent and enter this code.</p>}
        </div>
      )}

      {gone ? null : <div className="grid">
        <div>
          {sasText && (
            <div className="card">
              <h2>Security code</h2>
              <div className="sas" aria-label="Security code">{sasText}</div>
              <p className="muted">
                {sasConfirmed
                  ? "The employee typed this code correctly. This connection is verified."
                  : "Read this code aloud (phone or in person). The employee types what they hear on their computer; it is never shown to them in writing. Shell, files and system information stay locked until they do. Never send this code by chat or email."}
              </p>
            </div>
          )}
          {st.recheck && !sasText && !ended && <div className="banner warn">The code did not match; starting a new check...</div>}
          {st.peer === "closed" && !ended && !st.recheck && (
            <div className="banner warn">
              The direct connection to the employee's computer closed.{" "}
              <button type="button" onClick={() => void live?.connectPeer()}>Reconnect</button>
            </div>
          )}
          {st.peer === "connecting" && <div className="banner warn">Connecting to the employee's computer...</div>}
          {online && mine && mine.state === "pending_employee" && <div className="banner warn">Waiting for the employee to approve you.</div>}

          <div className="card">
            <div className="row" role="tablist">
              {tabs.map((t) => {
                const s = toolState(t.cap, st.effective, consented, sasConfirmed || st.agentSasConfirmed);
                return (
                  <button key={t.id} type="button" role="tab" className={`tab ${tab === t.id ? "active" : ""}`} onClick={() => setTab(t.id)} title={s.enabled ? "" : s.reason}>
                    {t.label}
                    {!s.enabled && " (locked)"}
                  </button>
                );
              })}
            </div>
            <div style={{ marginTop: 12 }}>
              {!live?.client || st.peer !== "open" ? (
                <p className="muted">Tools become available once the employee has approved you and the connection is up.</p>
              ) : (
                <>
                  <Panel active={tab === "shell"}>
                    <ShellPanel client={live.client} state={toolState("shell", st.effective, consented, st.agentSasConfirmed)} />
                  </Panel>
                  <Panel active={tab === "sysinfo"}>
                    <SysinfoPanel client={live.client} state={toolState("sysinfo", st.effective, consented, st.agentSasConfirmed)} />
                  </Panel>
                  <Panel active={tab === "files"}>
                    <FilesPanel
                      client={live.client}
                      push={toolState("files_push", st.effective, consented, st.agentSasConfirmed)}
                      pull={toolState("files_pull", st.effective, consented, st.agentSasConfirmed)}
                      maxFileBytes={live.client.hello?.maxFileBytes ?? 0}
                    />
                  </Panel>
                  <Panel active={tab === "chat"}>
                    <ChatPanel client={live.client} state={toolState("chat", st.effective, consented, st.agentSasConfirmed)} />
                  </Panel>
                  <Panel active={tab === "screen"}>
                    <ScreenView stream={st.screen} />
                  </Panel>
                </>
              )}
            </div>
          </div>
        </div>

        <div>
          <div className="card">
            <h2>Employee's computer</h2>
            {session?.endpoint ? (
              <table>
                <tbody>
                  <tr><th>Host</th><td>{session.endpoint.hostname ?? "-"}</td></tr>
                  <tr><th>User</th><td>{session.endpoint.osUser ?? "-"}</td></tr>
                  <tr><th>Platform</th><td>{session.endpoint.platform}</td></tr>
                  <tr><th>Agent</th><td>{session.endpoint.agentVersion ?? "-"}</td></tr>
                  <tr><th>Allowed now</th><td>{st.effective.length ? st.effective.map(capabilityLabel).join(", ") : "nothing yet"}</td></tr>
                </tbody>
              </table>
            ) : (
              <p className="muted">Not connected yet.</p>
            )}
          </div>
          {session && mine && <Participants session={session} me={me} mine={mine} onError={setError} />}
        </div>
      </div>}
    </div>
  );
}

const PROBLEM_TEXT: Partial<Record<NonNullable<LiveState["problem"]>, string>> = {
  gone: "This session no longer exists.",
  forbidden: "You no longer have access to this session.",
  removed: "You were removed from this session.",
  left: "You left this session.",
  rejected: "The employee did not accept you in this session.",
};

/** Seconds until `at`, refreshed every second. */
function useCountdown(at: number | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (at === undefined) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [at]);
  return at === undefined ? 0 : Math.max(0, Math.ceil((at - now) / 1000));
}

function ConnectionProblem({ st, onReconnect }: { st: LiveState; onReconnect(): void }) {
  const seconds = useCountdown(st.retryAt);
  if (st.problem === "signin") {
    return (
      <div className="banner err">
        Your sign-in expired. <a href="/">Sign in again</a>
      </div>
    );
  }
  if (st.problem === "unreachable") {
    return (
      <div className="banner warn">
        Cannot reach the support server, retrying in {seconds} s.{" "}
        <button type="button" onClick={onReconnect}>Reconnect now</button>
      </div>
    );
  }
  const text = st.problem ? PROBLEM_TEXT[st.problem] : undefined;
  if (text) return <div className="banner err">{text}</div>;
  if (st.signaling === "lost") {
    return (
      <div className="banner warn">
        Connection to the server lost.{" "}
        <button type="button" onClick={onReconnect}>Reconnect now</button>
      </div>
    );
  }
  return null;
}

function Panel({ active, children }: { active: boolean; children: React.ReactNode }) {
  return <div style={{ display: active ? "block" : "none" }}>{children}</div>;
}

function ScreenView({ stream }: { stream: MediaStream | undefined }) {
  return stream ? (
    <video
      className="screen"
      autoPlay
      playsInline
      muted
      ref={(el) => {
        if (el && el.srcObject !== stream) el.srcObject = stream;
      }}
    />
  ) : (
    <p className="muted">The employee has not started sharing their screen.</p>
  );
}

const END_TEXT: Record<string, string> = {
  owner: "ended by the owner",
  endpoint: "the employee's computer ended it or disconnected",
  timeout: "timed out",
  expired: "the code expired",
  error: "ended after an error",
  server_shutdown: "the server stopped",
};

function EndedSession({ session, onLeave }: { session: Session; onLeave(): void }) {
  const reason = session.endReason ? END_TEXT[session.endReason] : session.status === "declined" ? "the employee declined" : undefined;
  return (
    <div>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1>Session</h1>
        <button type="button" onClick={onLeave}>Back to sessions</button>
      </div>
      <div className="banner warn">
        This session ended{session.endedAt ? ` at ${formatTime(session.endedAt)}` : ""}
        {reason ? ` (${reason})` : ""}.
      </div>
      <div className="card">
        <h2>Employee's computer</h2>
        {session.endpoint ? (
          <p>
            {session.endpoint.hostname ?? "-"} ({session.endpoint.platform}, {session.endpoint.kind === "agent" ? "agent" : "browser"})
          </p>
        ) : (
          <p className="muted">The employee never joined.</p>
        )}
        <h2>Participants</h2>
        <ul>
          {session.participants.map((p) => (
            <li key={p.id}>
              {p.technician.displayName}
              {p.isOwner ? " (owner)" : ""} - {p.state}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
