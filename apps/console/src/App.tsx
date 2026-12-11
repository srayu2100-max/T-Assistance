import { useCallback, useEffect, useState } from "react";
import type { AuthConfig, AuthMe } from "@t-assistance/protocol";
import { api } from "./api";
import { Audit } from "./pages/Audit";
import { Invitations } from "./pages/Invitations";
import { LiveSession } from "./pages/LiveSession";
import { Sessions } from "./pages/Sessions";
import { SignIn } from "./pages/SignIn";

type View = { name: "sessions" } | { name: "invitations" } | { name: "audit" } | { name: "live"; sessionId: string };

/**
 * Console shell. Screens follow the "Remote Support App UI" canvas used by the scaffold:
 * Sessions (start a session, active and recent lists), Live session (tools and participants),
 * plus Invitations and, for auditors, the Audit log.
 */
export function App() {
  const [config, setConfig] = useState<AuthConfig | null>(null);
  const [me, setMe] = useState<AuthMe | null | "loading">("loading");
  const [view, setView] = useState<View>({ name: "sessions" });
  const [codes, setCodes] = useState<Record<string, string>>({});

  const refresh = useCallback(async () => {
    try {
      setMe(await api.me());
    } catch {
      setMe(null);
    }
  }, []);

  useEffect(() => {
    void api.config().then(setConfig).catch(() => setConfig(null));
    void refresh();
  }, [refresh]);

  if (me === "loading") return <main>Loading...</main>;
  if (!me) return <SignIn config={config} onSignedIn={() => void refresh()} />;

  const roles = me.user.roles;
  const isTech = roles.includes("technician") || roles.includes("senior_technician");
  const isAuditor = roles.includes("auditor");
  const logout = async () => {
    await api.logout().catch(() => undefined);
    setMe(null);
    setView({ name: "sessions" });
  };

  return (
    <div>
      {config?.mode === "dev" && <div className="banner dev" style={{ margin: 0, borderRadius: 0 }}>DEVELOPMENT MODE: sign-in is not real. Never use this in production.</div>}
      <header className="top">
        <strong>T-Assistance</strong>
        <nav>
          {isTech && <button type="button" onClick={() => setView({ name: "sessions" })}>Sessions</button>}
          {isTech && <button type="button" onClick={() => setView({ name: "invitations" })}>Invitations</button>}
          {isAuditor && <button type="button" onClick={() => setView({ name: "audit" })}>Audit log</button>}
        </nav>
        <span className="who">
          {me.user.displayName} ({roles.join(", ")})
        </span>
        <button type="button" onClick={() => void logout()}>
          Sign out
        </button>
      </header>
      <main>
        {view.name === "sessions" && isTech && (
          <Sessions
            me={me}
            onOpen={(sessionId, code) => {
              if (code) setCodes((c) => ({ ...c, [sessionId]: code }));
              setView({ name: "live", sessionId });
            }}
          />
        )}
        {view.name === "invitations" && isTech && <Invitations onOpen={(sessionId) => setView({ name: "live", sessionId })} />}
        {view.name === "audit" && isAuditor && <Audit />}
        {view.name === "live" && <LiveSession key={view.sessionId} sessionId={view.sessionId} me={me} code={codes[view.sessionId]} onLeave={() => setView({ name: "sessions" })} />}
        {!isTech && isAuditor && view.name !== "audit" && <p>Auditors can read the audit log.</p>}
      </main>
    </div>
  );
}
