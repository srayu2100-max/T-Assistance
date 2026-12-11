import { useState } from "react";
import type { SystemInfo } from "@t-assistance/protocol";
import { AgentError, type AgentClient } from "@t-assistance/rtc-client";
import { groupSysinfo } from "../lib/sysinfo";
import type { ToolState } from "../lib/capabilities";
import { Locked } from "./Locked";

export function SysinfoPanel({ client, state }: { client: AgentClient; state: ToolState }) {
  const [info, setInfo] = useState<SystemInfo | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    setBusy(true);
    setError("");
    try {
      setInfo(await client.sysinfo());
    } catch (e) {
      setError(e instanceof AgentError ? (e.code === "rate_limited" ? "Please wait a few seconds before refreshing again." : `${e.code}: ${e.message}`) : "Failed");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <Locked state={state} />
      <button type="button" className="primary" disabled={!state.enabled || busy} onClick={() => void refresh()}>
        {info ? "Refresh" : "Read system information"}
      </button>
      {error && <div className="banner err" style={{ marginTop: 8 }}>{error}</div>}
      {info &&
        groupSysinfo(info).map((s) => (
          <div key={s.title} style={{ marginTop: 12 }}>
            <h2>{s.title}</h2>
            <table>
              <tbody>
                {s.rows.map(([k, v], i) => (
                  <tr key={i}>
                    <th style={{ width: 180 }}>{k}</th>
                    <td>{v}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
    </div>
  );
}
