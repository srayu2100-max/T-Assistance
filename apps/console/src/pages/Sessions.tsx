import type { Session } from "@t-assistance/protocol";

interface Props {
  onOpen(sessionId: string): void;
}

/** STUB: session list and "new session" flow. */
export function Sessions({ onOpen }: Props) {
  // TODO: POST /sessions to get a code, poll or subscribe for status changes,
  // list active, waiting and recent sessions.
  const sessions: Session[] = [];

  return (
    <main>
      <h1>Sessions</h1>
      <button type="button" disabled title="Not implemented yet">
        New session
      </button>
      {sessions.length === 0 ? (
        <p>No sessions yet. Creating sessions is not implemented in this scaffold.</p>
      ) : (
        <ul>
          {sessions.map((s) => (
            <li key={s.id}>
              <button type="button" onClick={() => onOpen(s.id)}>
                {s.code} · {s.status}
              </button>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
