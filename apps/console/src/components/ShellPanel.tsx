import { useRef, useState } from "react";
import type { ShellKind } from "@t-assistance/protocol";
import { AgentError, type AgentClient, type ShellHandle } from "@t-assistance/rtc-client";
import { appendCapped, pushHistory } from "../lib/format";
import type { ToolState } from "../lib/capabilities";
import { Locked } from "./Locked";

interface Line {
  stream: "stdout" | "stderr";
  text: string;
}

export function ShellPanel({ client, state }: { client: AgentClient; state: ToolState }) {
  const shells = client.hello?.shells ?? [];
  const [shell, setShell] = useState<ShellKind>(shells.includes("bash") ? "bash" : (shells[0] ?? "sh"));
  const [command, setCommand] = useState("");
  const [timeoutMs, setTimeoutMs] = useState(60_000);
  const [lines, setLines] = useState<Line[]>([]);
  const [status, setStatus] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const running = useRef<ShellHandle | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async () => {
    if (!command.trim() || busy) return;
    setHistory((h) => pushHistory(h, command));
    setLines([]);
    setStatus("Waiting for the employee's computer...");
    setBusy(true);
    let total = "";
    const handle = client.exec(shell, command, {
      timeoutMs,
      onStarted: () => setStatus("Running..."),
      onOutput: (stream, data) => {
        total = appendCapped(total, data);
        setLines((l) => [...l.slice(-400), { stream, text: data }]);
      },
    });
    running.current = handle;
    try {
      const r = await handle.done;
      setStatus(r.timedOut ? `Timed out after ${r.durationMs} ms` : `Exit code ${r.exitCode ?? "none"}${r.signal ? ` (signal ${r.signal})` : ""}${r.truncated ? " - output truncated at 1 MiB" : ""} in ${r.durationMs} ms`);
    } catch (e) {
      setStatus(e instanceof AgentError ? `Not run: ${e.code} - ${e.message}` : "Failed");
    } finally {
      running.current = null;
      setBusy(false);
    }
  };

  return (
    <div>
      <Locked state={state} />
      <div className="banner warn">Commands run as the employee, on their computer. Every command is recorded in the audit log, including its text.</div>
      <div className="row">
        <select value={shell} onChange={(e) => setShell(e.target.value as ShellKind)} aria-label="Shell">
          {shells.map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>
        <select value={timeoutMs} onChange={(e) => setTimeoutMs(Number(e.target.value))} aria-label="Timeout">
          <option value={30_000}>30 s</option>
          <option value={60_000}>60 s</option>
          <option value={300_000}>5 min</option>
        </select>
      </div>
      <textarea
        className="cmd"
        rows={3}
        value={command}
        placeholder="Command"
        aria-label="Command"
        maxLength={8192}
        onChange={(e) => setCommand(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void run();
        }}
      />
      <div className="row">
        <button type="button" className="primary" disabled={!state.enabled || busy || !command.trim()} onClick={() => void run()}>
          Run (Ctrl+Enter)
        </button>
        <button type="button" disabled={!busy} onClick={() => running.current?.cancel()}>
          Cancel
        </button>
        <span className="muted">{status}</span>
      </div>
      <pre className="out" aria-label="Output">
        {lines.map((l, i) => (
          <span key={i} className={l.stream === "stderr" ? "err" : undefined}>
            {l.text}
          </span>
        ))}
      </pre>
      {history.length > 0 && (
        <details>
          <summary>History</summary>
          <ul>
            {history.map((h) => (
              <li key={h}>
                <button type="button" onClick={() => setCommand(h)} style={{ fontFamily: "monospace" }}>
                  {h.length > 80 ? h.slice(0, 80) + "..." : h}
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
