import { useState } from "react";
import { LiveSession } from "./pages/LiveSession";
import { Sessions } from "./pages/Sessions";

type View = { name: "sessions" } | { name: "live"; sessionId: string };

/**
 * Console shell. Screens follow the "Remote Support App UI" design canvas:
 * Sessions (start by code or device, active and recent lists) and Live session.
 * TODO: real router, OIDC sign-in, Devices / History / Audit log pages.
 */
export function App() {
  const [view, setView] = useState<View>({ name: "sessions" });

  return (
    <div style={{ fontFamily: "Inter, system-ui, sans-serif", padding: 24 }}>
      <header style={{ display: "flex", gap: 16, alignItems: "center", marginBottom: 24 }}>
        <strong>Remote Support</strong>
        <button type="button" onClick={() => setView({ name: "sessions" })}>
          Sessions
        </button>
      </header>
      {view.name === "sessions" ? (
        <Sessions onOpen={(sessionId) => setView({ name: "live", sessionId })} />
      ) : (
        <LiveSession sessionId={view.sessionId} onEnd={() => setView({ name: "sessions" })} />
      )}
    </div>
  );
}
