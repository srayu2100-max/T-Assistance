import { useRef, useState } from "react";
import { AgentError, type AgentClient } from "@t-assistance/rtc-client";
import { formatBytes } from "../lib/format";
import { progressPercent, safeDownloadName, type TransferRow } from "../lib/files";
import type { ToolState } from "../lib/capabilities";
import { Locked } from "./Locked";

interface Received {
  key: string;
  name: string;
  size: number;
  sha256: string;
  url: string;
}

export function FilesPanel({ client, push, pull, maxFileBytes }: { client: AgentClient; push: ToolState; pull: ToolState; maxFileBytes: number }) {
  const [rows, setRows] = useState<TransferRow[]>([]);
  const [received, setReceived] = useState<Received[]>([]);
  const [path, setPath] = useState("");
  const counter = useRef(0);

  const update = (key: string, patch: Partial<TransferRow>) => setRows((r) => r.map((x) => (x.key === key ? { ...x, ...patch } : x)));

  const send = async (file: File) => {
    const key = `s${++counter.current}`;
    if (maxFileBytes > 0 && file.size > maxFileBytes) {
      setRows((r) => [...r, { key, direction: "send", name: file.name, size: file.size, done: 0, state: "failed", note: `Larger than the ${formatBytes(maxFileBytes)} this computer accepts` }]);
      return;
    }
    setRows((r) => [...r, { key, direction: "send", name: file.name, size: file.size, done: 0, state: "running" }]);
    try {
      const data = new Uint8Array(await file.arrayBuffer());
      const res = await client.push(file.name, data, { onProgress: (done) => update(key, { done }) });
      update(key, { done: file.size, state: "done", note: `Saved as ${res.savedAs}`, sha256: res.sha256 });
    } catch (e) {
      update(key, { state: "failed", note: e instanceof AgentError ? `${e.code}: ${e.message}` : "Failed" });
    }
  };

  const request = async () => {
    const p = path.trim();
    if (!p) return;
    const key = `r${++counter.current}`;
    setRows((r) => [...r, { key, direction: "receive", name: p, size: 0, done: 0, state: "running", note: "Waiting for the employee to approve" }]);
    try {
      const res = await client.pull(p, {
        onProgress: (done, total) => update(key, { done, size: total, note: "Receiving" }),
      });
      const url = URL.createObjectURL(new Blob([res.data as BlobPart], { type: "application/octet-stream" }));
      setReceived((x) => [...x, { key, name: res.name, size: res.size, sha256: res.sha256, url }]);
      update(key, { done: res.size, size: res.size, state: "done", note: "Checksum verified", sha256: res.sha256, name: res.name });
    } catch (e) {
      update(key, { state: "failed", note: e instanceof AgentError ? (e.code === "declined_by_employee" ? "The employee declined" : `${e.code}: ${e.message}`) : "Failed" });
    }
  };

  return (
    <div>
      <h2>Send a file to the employee</h2>
      <Locked state={push} />
      <input type="file" aria-label="File to send" disabled={!push.enabled} onChange={(e) => {
        const f = e.target.files?.[0];
        e.target.value = "";
        if (f) void send(f);
      }} />
      <p className="muted">It is saved in Downloads/T-Assistance on their computer and never opened or run. Existing files are never replaced.</p>

      <h2 style={{ marginTop: 16 }}>Request a file from the employee</h2>
      <Locked state={pull} />
      <div className="row">
        <input style={{ flex: 1 }} value={path} placeholder="Full path, for example C:\Users\anna\Documents\log.txt" aria-label="Path" onChange={(e) => setPath(e.target.value)} />
        <button type="button" className="primary" disabled={!pull.enabled || !path.trim()} onClick={() => void request()}>
          Request
        </button>
      </div>
      <p className="muted">The employee sees the exact file and decides every time.</p>

      {rows.length > 0 && (
        <table style={{ marginTop: 12 }}>
          <thead>
            <tr><th>File</th><th>Direction</th><th>Progress</th><th>State</th></tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key}>
                <td>{r.name} {r.size > 0 && <span className="muted">({formatBytes(r.size)})</span>}</td>
                <td>{r.direction === "send" ? "To employee" : "From employee"}</td>
                <td>
                  <progress max={100} value={progressPercent(r.done, r.size)} /> {progressPercent(r.done, r.size)}%
                </td>
                <td>
                  {r.state === "failed" ? <span style={{ color: "var(--danger)" }}>{r.note}</span> : r.note}
                  {r.sha256 && <div className="muted" style={{ fontFamily: "monospace", wordBreak: "break-all" }}>SHA-256 {r.sha256}</div>}
                  {r.state === "done" && r.direction === "receive" && received.filter((x) => x.key === r.key).map((x) => (
                    <a key={x.key} href={x.url} download={safeDownloadName(x.name.split(/[\\/]/).pop() ?? x.name)}>Download</a>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
