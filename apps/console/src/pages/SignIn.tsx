import { useState } from "react";
import type { AuthConfig } from "@t-assistance/protocol";
import { api } from "../api";

export function SignIn({ config, onSignedIn }: { config: AuthConfig | null; onSignedIn(): void }) {
  const [user, setUser] = useState("");
  const [error, setError] = useState("");
  const failed = new URLSearchParams(window.location.search).get("login_error");

  if (!config) return <main>Cannot reach the support server.</main>;
  return (
    <div>
      {config.mode === "dev" && (
        <div className="banner dev" style={{ margin: 0, borderRadius: 0 }}>
          DEVELOPMENT MODE: pick any test user. This sign-in does not exist in production.
        </div>
      )}
      <main style={{ maxWidth: 480 }}>
        <h1>T-Assistance technician console</h1>
        {failed && <div className="banner err">Sign-in failed. Try again or contact IT.</div>}
        {error && <div className="banner err">{error}</div>}
        <div className="card">
          {config.mode === "oidc" ? (
            <a href="/auth/login">
              <button type="button" className="primary">Sign in with your company account</button>
            </a>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setError("");
                api.devLogin(user).then(onSignedIn, (err: Error) => setError(err.message));
              }}
            >
              <h2>Test users</h2>
              <div className="row">
                <select value={user} onChange={(e) => setUser(e.target.value)} aria-label="Test user">
                  <option value="">Choose a user...</option>
                  {(config.devUsers ?? []).map((u) => (
                    <option key={u.id} value={u.id.replace(/^dev:/, "")}>
                      {u.displayName}
                    </option>
                  ))}
                </select>
                <button type="submit" className="primary" disabled={!user}>
                  Sign in
                </button>
              </div>
            </form>
          )}
        </div>
      </main>
    </div>
  );
}
